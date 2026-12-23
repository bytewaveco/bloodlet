import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

export type BuilderId = 'nitro' | 'vite' | 'blood'

export const ROOT_DIR = resolve(import.meta.dirname, '..')
export const FIXTURE_DIR = resolve(ROOT_DIR, 'apps/fixture')
export const LARGE_ASSET_BYTES = 1_572_864 // 1.5 MiB (> 1 MiB threshold for chunked disk streaming)

export async function ensureLargeFixtureAsset(): Promise<string> {
  const publicDir = resolve(FIXTURE_DIR, 'public')
  const filePath = join(publicDir, 'large-asset.bin')
  if (existsSync(filePath)) {
    const st = await stat(filePath).catch(() => null)
    if (st && st.size === LARGE_ASSET_BYTES) return filePath
  }
  await mkdir(publicDir, { recursive: true })
  const pattern = Buffer.from('BLOODLET-LARGE-STREAM-ASSET-0123456789abcdef-64-BYTE-BLOCK-LINE\n')
  const buf = Buffer.allocUnsafe(LARGE_ASSET_BYTES)
  for (let off = 0; off < LARGE_ASSET_BYTES; off += pattern.length) {
    pattern.copy(buf, off, 0, Math.min(pattern.length, LARGE_ASSET_BYTES - off))
  }
  await writeFile(filePath, buf)
  return filePath
}

export function parseBuilders(fallback: BuilderId[] = ['nitro', 'vite', 'blood']): BuilderId[] {
  const raw = process.env.GYM_BUILDERS
  if (!raw) return fallback
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is BuilderId => s === 'nitro' || s === 'vite' || s === 'blood')
}

export function outputDirFor(builder: BuilderId): string {
  return resolve(FIXTURE_DIR, `.output-${builder}`)
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

export async function dirSizeBytes(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0
  let total = 0
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full)
    } else if (entry.isFile()) {
      total += (await stat(full)).size
    }
  }
  return total
}

export async function runCommand(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; quiet?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string; durationMs: number }> {
  const start = performance.now()
  return new Promise((resolveDone) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? ROOT_DIR,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      const s = String(chunk)
      stdout += s
      if (!options.quiet) process.stdout.write(s)
    })
    child.stderr.on('data', (chunk) => {
      const s = String(chunk)
      stderr += s
      if (!options.quiet) process.stderr.write(s)
    })
    child.on('close', (code) => {
      resolveDone({
        code: code ?? 1,
        stdout,
        stderr,
        durationMs: performance.now() - start,
      })
    })
  })
}

export interface BuildMetrics {
  builder: BuilderId
  outputDir: string
  buildMs: number
  outputBytes: number
}

export async function buildFixture(
  builder: BuilderId,
  quiet = false,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<BuildMetrics> {
  await ensureLargeFixtureAsset()
  const outputDir = outputDirFor(builder)
  const res = await runCommand('pnpm', ['--filter', 'gym-fixture', 'build'], {
    env: {
      GYM_BUILDER: builder,
      GYM_OUTPUT_DIR: outputDir,
      ...extraEnv,
    },
    quiet,
  })
  if (res.code !== 0) {
    throw new Error(`Build failed for builder "${builder}" (exit ${res.code}):\n${res.stderr || res.stdout}`)
  }
  const outputBytes = await dirSizeBytes(outputDir)
  return {
    builder,
    outputDir,
    buildMs: res.durationMs,
    outputBytes,
  }
}

export interface RunningServer {
  builder: BuilderId
  port: number
  baseUrl: string
  coldStartMs: number
  mode: string
  pid: number
  stop: () => Promise<void>
}

export async function startBuiltServer(
  builder: BuilderId,
  extraEnv: NodeJS.ProcessEnv = {},
  customOutputDir?: string,
): Promise<RunningServer> {
  const outputDir = customOutputDir ?? outputDirFor(builder)
  const port = await getFreePort()
  const host = '127.0.0.1'
  const baseUrl = `http://${host}:${port}`

  let cmd = process.execPath
  let args: string[] = [resolve(outputDir, 'server/index.mjs')]
  let mode = 'node'

  const bundledBloodBin = resolve(outputDir, 'server/bloodlet')
  const defaultBloodBin = resolve(ROOT_DIR, 'packages/bloodlet/blood/bloodlet')
  const resolvedBloodBin =
    (existsSync(bundledBloodBin) ? bundledBloodBin : null) ||
    process.env.BLOODLET_SERVER_BIN ||
    process.env.BLOOD_SERVER_BIN ||
    (existsSync(defaultBloodBin) ? defaultBloodBin : null)

  if (builder === 'blood' && resolvedBloodBin && existsSync(resolvedBloodBin)) {
    cmd = resolvedBloodBin
    args = []
    mode = 'bloodlet'
  } else if (builder === 'blood') {
    mode = 'bloodlet-fallback(node)'
  }

  const start = performance.now()
  let logs = ''
  const child: ChildProcess = spawn(cmd, args, {
    cwd: outputDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: host,
      NITRO_PORT: String(port),
      NITRO_HOST: host,
      NUXT_GYM_SECRET: 'override-secret',
      BLOODLET_MANIFEST: resolve(outputDir, 'blood/manifest.json'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  child.stdout?.on('data', (c) => (logs += String(c)))
  child.stderr?.on('data', (c) => (logs += String(c)))

  const deadline = Date.now() + 15_000
  let ready = false
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server "${builder}" exited early (code ${child.exitCode}):\n${logs}`)
    }
    try {
      const res = await fetch(`${baseUrl}/hello.txt`)
      if (res.status > 0) {
        ready = true
        break
      }
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 30))
  }

  if (!ready) {
    child.kill('SIGKILL')
    throw new Error(`Timed out waiting for "${builder}" on ${baseUrl}:\n${logs}`)
  }

  const coldStartMs = performance.now() - start

  return {
    builder,
    port,
    baseUrl,
    coldStartMs,
    mode,
    pid: child.pid ?? 0,
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL')
          resolveStop()
        }, 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolveStop()
        })
      })
    },
  }
}

export interface ProcessRssMb {
  selfMb: number
  treeMb: number
  processCount: number
}

export async function getProcessTreeRssMb(pid: number): Promise<ProcessRssMb | null> {
  if (!pid) return null
  const res = await runCommand('ps', ['-eo', 'pid=,ppid=,rss='], { quiet: true })
  if (res.code !== 0) return null

  const byPid = new Map<number, { ppid: number; rssKb: number }>()
  for (const line of res.stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 3) continue
    const p = Number.parseInt(parts[0], 10)
    const pp = Number.parseInt(parts[1], 10)
    const rssKb = Number.parseInt(parts[2], 10)
    if (Number.isFinite(p) && Number.isFinite(pp) && Number.isFinite(rssKb)) {
      byPid.set(p, { ppid: pp, rssKb })
    }
  }

  const root = byPid.get(pid)
  if (!root) return null

  const seen = new Set<number>([pid])
  let changed = true
  while (changed) {
    changed = false
    for (const [p, info] of byPid) {
      if (!seen.has(p) && seen.has(info.ppid)) {
        seen.add(p)
        changed = true
      }
    }
  }

  let totalKb = 0
  for (const p of seen) {
    totalKb += byPid.get(p)?.rssKb ?? 0
  }

  return {
    selfMb: root.rssKb / 1024,
    treeMb: totalKb / 1024,
    processCount: seen.size,
  }
}

export async function getProcessRssMb(pid: number): Promise<number | null> {
  const info = await getProcessTreeRssMb(pid)
  return info ? info.treeMb : null
}
