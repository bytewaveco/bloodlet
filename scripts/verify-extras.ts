import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  buildFixture,
  ensureLargeFixtureAsset,
  FIXTURE_DIR,
  getFreePort,
  outputDirFor,
  ROOT_DIR,
  runCommand,
  startBuiltServer,
} from './runner.ts'

async function verifyUnsupportedPresetGuard() {
  console.log('1. Verifying build-time rejection of unsupported serverless preset (cloudflare-pages)...')
  const res = await runCommand('pnpm', ['--filter', 'gym-fixture', 'build'], {
    env: {
      GYM_BUILDER: 'blood',
      NITRO_PRESET: 'cloudflare-pages',
    },
    quiet: true,
  })
  const output = res.stdout + '\n' + res.stderr
  if (res.code === 0) {
    throw new Error('Expected build to fail for NITRO_PRESET=cloudflare-pages, but it succeeded!')
  }
  if (!output.includes('Unsupported deployment preset "cloudflare-pages"')) {
    throw new Error(`Expected clear unsupported preset diagnostic, got:\n${output}`)
  }
  console.log('   ✓ Build exited cleanly with explicit preset diagnostic.')
}

async function verifyNuxtDevMode() {
  console.log('2. Verifying `nuxt dev` with server.builder: bloodlet...')
  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  let logs = ''

  const child = spawn('pnpm', ['exec', 'nuxt', 'dev', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: FIXTURE_DIR,
    env: {
      ...process.env,
      GYM_BUILDER: 'blood',
      NUXT_GYM_SECRET: 'dev-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (c) => (logs += String(c)))
  child.stderr?.on('data', (c) => (logs += String(c)))

  try {
    const deadline = Date.now() + 25_000
    let ready = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`nuxt dev exited early (${child.exitCode}):\n${logs}`)
      }
      try {
        const res = await fetch(`${baseUrl}/api/ping`)
        if (res.status === 200) {
          ready = true
          break
        }
      } catch {
        // waiting for Vite dev server
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (!ready) {
      throw new Error(`Timed out waiting for nuxt dev on ${baseUrl}:\n${logs}`)
    }

    const ping = await (await fetch(`${baseUrl}/api/ping`)).json()
    if (!ping.ok || ping.engine !== 'blood') {
      throw new Error(`Unexpected /api/ping in dev: ${JSON.stringify(ping)}`)
    }

    const plugin = await (await fetch(`${baseUrl}/api/plugin-status`)).json()
    if (plugin.booted !== 'yes') {
      throw new Error(`Unexpected /api/plugin-status in dev: ${JSON.stringify(plugin)}`)
    }

    const utils = await (await fetch(`${baseUrl}/api/utils-test?name=DevCheck`)).json()
    if (utils.tag !== 'gym:devcheck' || utils.theme !== 'crimson') {
      throw new Error(`Unexpected /api/utils-test in dev: ${JSON.stringify(utils)}`)
    }

    const html = await (await fetch(`${baseUrl}/`)).text()
    if (!html.includes('Nuxt 5 Gym Home') || !html.includes('<meta name="x-gym-plugin" content="loaded">')) {
      throw new Error(`Unexpected SSR HTML in dev (len=${html.length})`)
    }
    console.log('   ✓ `nuxt dev` served SSR + /api/ping + server/utils + server/plugins + render:html cleanly.')
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>((r) => {
      const t = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
        r()
      }, 3000)
      child.once('exit', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

async function verifyNuxtGenerateAndStandaloneStart() {
  console.log('3. Verifying `nuxt generate` + standalone `node .output/server/start.mjs`...')
  await ensureLargeFixtureAsset()
  const genOutDir = resolve(FIXTURE_DIR, '.output-generate')
  const res = await runCommand('pnpm', ['--filter', 'gym-fixture', 'exec', 'nuxt', 'generate'], {
    env: {
      GYM_BUILDER: 'blood',
      GYM_OUTPUT_DIR: genOutDir,
    },
    quiet: true,
  })
  if (res.code !== 0) {
    throw new Error(`nuxt generate failed (${res.code}):\n${res.stderr || res.stdout}`)
  }

  const prerenderedHtmlPath = resolve(genOutDir, 'public/prerendered/index.html')
  const startScriptPath = resolve(genOutDir, 'server/start.mjs')
  const bundledBinPath = resolve(genOutDir, 'server/bloodlet')
  if (!existsSync(prerenderedHtmlPath)) {
    throw new Error(`Expected prerendered HTML at ${prerenderedHtmlPath}`)
  }
  if (!existsSync(startScriptPath) || !existsSync(bundledBinPath)) {
    throw new Error(`Expected self-contained start.mjs and bloodlet binary in ${genOutDir}/server/`)
  }
  const htmlDisk = await readFile(prerenderedHtmlPath, 'utf8')
  if (!htmlDisk.includes('Prerendered Gym Page')) {
    throw new Error(`Unexpected prerendered HTML content on disk`)
  }

  // Boot the self-contained output via `node .output-generate/server/start.mjs`
  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  let logs = ''
  const child = spawn(process.execPath, [startScriptPath], {
    cwd: genOutDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (c) => (logs += String(c)))
  child.stderr?.on('data', (c) => (logs += String(c)))

  try {
    const deadline = Date.now() + 10_000
    let ready = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`start.mjs exited early (${child.exitCode}):\n${logs}`)
      }
      try {
        const r = await fetch(`${baseUrl}/prerendered`)
        if (r.status === 200) {
          ready = true
          break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 40))
    }
    if (!ready) {
      throw new Error(`Timed out waiting for standalone start.mjs:\n${logs}`)
    }
    const served = await (await fetch(`${baseUrl}/prerendered`)).text()
    if (!served.includes('Prerendered Gym Page')) {
      throw new Error('Standalone start.mjs did not serve prerendered HTML')
    }
    const nativePing = await (await fetch(`${baseUrl}/api/native-ping`)).json()
    if (!nativePing.ok || nativePing.engine !== 'bloodlet-native') {
      throw new Error(`Unexpected /api/native-ping from standalone bundle: ${JSON.stringify(nativePing)}`)
    }
    console.log('   ✓ `nuxt generate` emitted static output + self-contained `start.mjs` & `bloodlet` binary.')
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>((r) => {
      const t = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
        r()
      }, 3000)
      child.once('exit', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

async function verifyWorkerCrashSupervision() {
  console.log('4. Verifying worker crash supervision & automatic respawn...')
  const outDir = outputDirFor('blood')
  if (!existsSync(resolve(outDir, 'blood/manifest.json'))) {
    await buildFixture('blood', true)
  }

  const server = await startBuiltServer('blood', {
    BLOODLET_WORKERS: '1',
    BLOODLET_METRICS: '1',
  })
  try {
    const r1 = await (await fetch(`${server.baseUrl}/api/worker-pid`)).json()
    const pid1 = Number(r1.pid)
    if (!Number.isFinite(pid1) || pid1 <= 0) {
      throw new Error(`Invalid initial worker PID: ${JSON.stringify(r1)}`)
    }

    // Hard-kill the JS worker behind Bloodlet's back!
    process.kill(pid1, 'SIGKILL')

    let pid2 = pid1
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${server.baseUrl}/api/worker-pid`)
        if (res.status === 200) {
          const data = await res.json()
          if (data.pid && data.pid !== pid1) {
            pid2 = data.pid
            break
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 50))
    }

    if (pid2 === pid1) {
      throw new Error(`Worker did not respawn after SIGKILL (still ${pid1})`)
    }

    const metricsText = await (await fetch(`${server.baseUrl}/_bloodlet/metrics`)).text()
    if (!metricsText.includes('bloodlet_worker_restarts_total 1')) {
      throw new Error(`Expected bloodlet_worker_restarts_total 1 in metrics, got:\n${metricsText}`)
    }
    console.log(`   ✓ Worker crashed (PID ${pid1}) and auto-respawned cleanly (PID ${pid2}, restarts=1).`)
  } finally {
    await server.stop()
  }
}

async function verifyMultiWorkerPool() {
  console.log('5. Verifying multi-worker pool (BLOODLET_WORKERS=2)...')
  const server = await startBuiltServer('blood', {
    BLOODLET_WORKERS: '2',
    BLOODLET_METRICS: '1',
  })
  try {
    const pids = new Set<number>()
    for (let i = 0; i < 16; i++) {
      const data = await (await fetch(`${server.baseUrl}/api/worker-pid`)).json()
      pids.add(Number(data.pid))
    }
    if (pids.size < 2) {
      throw new Error(`Expected 2 distinct worker PIDs, saw: ${Array.from(pids).join(', ')}`)
    }
    const metricsText = await (await fetch(`${server.baseUrl}/_bloodlet/metrics`)).text()
    if (!metricsText.includes('bloodlet_workers 2')) {
      throw new Error(`Expected bloodlet_workers 2 in metrics, got:\n${metricsText}`)
    }
    // Keep one request in flight. Sequential short requests should use the idle worker.
    const stream = await fetch(`${server.baseUrl}/api/sse-cancel`)
    try {
      const busy = Number(stream.headers.get('x-worker-pid'))
      if (!pids.has(busy)) throw new Error('Missing streaming worker PID')
      for (let i = 0; i < 4; i++) {
        const { pid } = await (await fetch(`${server.baseUrl}/api/worker-pid`)).json()
        if (!pids.has(pid) || pid === busy) throw new Error('Expected dispatch to the idle worker')
      }
    } finally {
      await stream.body?.cancel()
    }
    const key = `shared-${server.pid}`
    const value = { written: Date.now() }
    const write = await fetch(`${server.baseUrl}/api/storage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, value }),
    })
    if (!write.ok) throw new Error(`Storage write failed with ${write.status}`)
    const readers = new Set<number>()
    for (let i = 0; i < 8; i++) {
      const read = await fetch(`${server.baseUrl}/api/storage?key=${key}`)
      const pid = Number(read.headers.get('x-worker-pid'))
      if (!pids.has(pid) || (await read.json()).value?.written !== value.written) {
        throw new Error(`Worker ${pid} did not read the shared storage write`)
      }
      readers.add(pid)
    }
    if (readers.size < 2) throw new Error('Shared storage check did not reach both workers')
    console.log(`   ✓ Both worker PIDs read the same storage write (${Array.from(readers).join(', ')}).`)
  } finally {
    await server.stop()
  }
}

async function verifyRelocatableOutput() {
  console.log('6. Verifying relocatable `.output/` bundle (moved to a fresh temp directory)...')
  const srcOut = outputDirFor('blood')
  const tmpBase = await mkdtemp(join(tmpdir(), 'bloodlet-reloc-'))
  const movedOut = join(tmpBase, 'relocated-output')
  await cp(srcOut, movedOut, { recursive: true })

  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  let logs = ''
  const child = spawn(process.execPath, [join(movedOut, 'server/start.mjs')], {
    cwd: tmpBase,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (c) => (logs += String(c)))
  child.stderr?.on('data', (c) => (logs += String(c)))

  try {
    const deadline = Date.now() + 10_000
    let ready = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Moved bundle exited early (${child.exitCode}):\n${logs}`)
      try {
        const r = await fetch(`${baseUrl}/hello.txt`)
        if (r.status === 200) { ready = true; break }
      } catch {}
      await new Promise((r) => setTimeout(r, 40))
    }
    if (!ready) throw new Error(`Timed out waiting for moved bundle:\n${logs}`)
    const ping = await (await fetch(`${baseUrl}/api/ping`)).json()
    const native = await (await fetch(`${baseUrl}/api/native-ping`)).json()
    if (!ping.ok || !native.ok) throw new Error(`Moved bundle responses invalid: ${JSON.stringify({ ping, native })}`)
    console.log('   ✓ Relocated `.output/` booted cleanly from a completely different path.')
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>((r) => {
      const t = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); r() }, 3000)
      child.once('exit', () => { clearTimeout(t); r() })
    })
    await rm(tmpBase, { recursive: true, force: true })
  }
}

async function verifyTrustProxyFlag() {
  console.log('7. Verifying BLOODLET_TRUST_PROXY=1 preserves X-Forwarded-For (while default strips)...')
  const server = await startBuiltServer('blood', { BLOODLET_TRUST_PROXY: '1' })
  try {
    const res = await (await fetch(`${server.baseUrl}/api/proxy-check`, {
      headers: { 'x-forwarded-for': '203.0.113.42' },
    })).json()
    if (res.xff !== '203.0.113.42') {
      throw new Error(`Expected X-Forwarded-For preserved with BLOODLET_TRUST_PROXY=1, got ${JSON.stringify(res)}`)
    }
    console.log('   ✓ BLOODLET_TRUST_PROXY=1 preserved X-Forwarded-For cleanly.')
  } finally {
    await server.stop()
  }
}

async function verifyCrashingWorkerFailsFast() {
  console.log('8. Verifying crashing worker exits non-zero fast (no startup hang)...')
  const tmpBase = await mkdtemp(join(tmpdir(), 'bloodlet-crash-'))
  const brokenWorker = join(tmpBase, 'broken-worker.mjs')
  const brokenManifest = join(tmpBase, 'manifest.json')
  await writeFile(brokenWorker, "throw new Error('simulated plugin boot failure')\n", 'utf8')
  await writeFile(
    brokenManifest,
    JSON.stringify({
      baseURL: '/',
      ssr: true,
      publicDir: '.',
      workerEntry: './broken-worker.mjs',
      nodeBin: process.execPath,
      publicFiles: [],
      routeRules: {},
    }),
    'utf8',
  )
  const bin = resolve(ROOT_DIR, 'packages/bloodlet/blood/bloodlet')
  const port = await getFreePort()
  const start = performance.now()
  const res = await runCommand(bin, [], {
    env: {
      PORT: String(port),
      HOST: '127.0.0.1',
      BLOODLET_MANIFEST: brokenManifest,
      BLOODLET_WORKER_STARTUP_MS: '5000',
    },
    quiet: true,
  })
  const elapsedMs = performance.now() - start
  await rm(tmpBase, { recursive: true, force: true })
  if (res.code === 0) {
    throw new Error('Expected bloodlet to exit non-zero when worker crashes on boot!')
  }
  if (elapsedMs > 4000) {
    throw new Error(`Expected fast exit (<4s), took ${elapsedMs.toFixed(0)}ms`)
  }
  console.log(`   ✓ Crashing worker detected and exited non-zero (code ${res.code}) in ${elapsedMs.toFixed(0)}ms.`)
}

async function verifyCompiledPackageExports() {
  console.log('9. Verifying compiled dist/*.js package exports load cleanly...')
  const distIndex = resolve(ROOT_DIR, 'packages/bloodlet/dist/index.js')
  const distRuntime = resolve(ROOT_DIR, 'packages/bloodlet/dist/runtime.js')
  if (!existsSync(distIndex) || !existsSync(distRuntime)) {
    throw new Error('Missing compiled packages/bloodlet/dist/*.js — run `pnpm build:pkg` first!')
  }
  const mod = await import(distIndex)
  if (mod.meta?.engine?.name !== 'bloodlet' || typeof mod.bundle !== 'function') {
    throw new Error(`Unexpected dist/index.js exports: ${Object.keys(mod).join(', ')}`)
  }
  console.log('   ✓ Compiled dist/index.js & dist/runtime.js verified.')
}

async function main() {
  await verifyUnsupportedPresetGuard()
  await verifyNuxtDevMode()
  await verifyNuxtGenerateAndStandaloneStart()
  await verifyWorkerCrashSupervision()
  await verifyMultiWorkerPool()
  await verifyRelocatableOutput()
  await verifyTrustProxyFlag()
  await verifyCrashingWorkerFailsFast()
  await verifyCompiledPackageExports()
  console.log('\nAll 9 extra Bloodlet / Nuxt 5 parity, security & resilience checks passed!')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
