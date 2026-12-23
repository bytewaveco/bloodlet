import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT_DIR, startBuiltServer } from './runner.ts'

// No workspace links, native handlers, prebuilt binary or server overrides.
const dir = await mkdtemp(join(tmpdir(), 'bloodlet-consumer-'))
const app = join(dir, 'app')
const output = join(dir, 'relocated')
const env = { ...process.env }
delete env.BLOODLET_SERVER_BIN
delete env.BLOOD_SERVER_BIN

function pnpm(cwd: string, ...args: string[]) {
  execFileSync('pnpm', args, { cwd, env, stdio: 'inherit' })
}

try {
  pnpm(join(ROOT_DIR, 'packages/bloodlet'), 'pack', '--pack-destination', dir)
  const tarball = (await readdir(dir)).find(file => file.endsWith('.tgz'))
  assert(tarball)
  await mkdir(join(app, 'app'), { recursive: true })
  await mkdir(join(app, 'server/api'), { recursive: true })
  await mkdir(join(app, 'public'))
  await writeFile(join(app, 'package.json'), JSON.stringify({
    name: 'bloodlet-consumer',
    private: true,
    type: 'module',
    dependencies: {
      bloodlet: `file:../${tarball}`,
      nuxt: '5.0.0-alpha.0',
      vue: '3.5.48',
      'vue-router': '5.7.6',
    },
  }))
  await writeFile(join(app, 'nuxt.config.ts'), `export default defineNuxtConfig({
    compatibilityDate: '2026-12-01',
    server: { builder: 'bloodlet' },
  })`)
  await writeFile(join(app, 'app/app.vue'), '<template><p>Local Bloodlet SSR</p></template>')
  await writeFile(join(app, 'public/hello.txt'), 'Local Bloodlet static')
  await writeFile(join(app, 'server/api/ping.get.ts'), `
    import { defineHandler } from 'nuxt/server'
    export default defineHandler(() => ({ ok: true }))
  `)
  pnpm(app, 'install', '--ignore-scripts', '--prefer-offline', '--no-frozen-lockfile')
  pnpm(app, 'exec', 'nuxt', 'build')
  await rename(join(app, '.output'), output)
  await rm(app, { recursive: true })
  const server = await startBuiltServer('blood', { BLOODLET_WORKERS: '1' }, output)
  try {
    const get = (path: string) => fetch(server.baseUrl + path)
    assert.equal(await (await get('/hello.txt')).text(), 'Local Bloodlet static')
    assert.deepEqual(await (await get('/api/ping')).json(), { ok: true })
    assert.match(await (await get('/')).text(), /Local Bloodlet SSR/)
    console.log('Local package passed static, API and SSR checks after relocation.')
  } finally {
    await server.stop()
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
