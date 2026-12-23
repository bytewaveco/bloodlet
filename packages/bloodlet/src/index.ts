import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'
import { kServerApi } from '@nuxt/kit/internal'
import { bundle as viteBundle } from '@nuxt/vite-server'
import type { Nuxt, NuxtServerBuilderMeta } from '@nuxt/schema'
import {
  compileNativeBloodBinary,
  emitNativeRouteTypes,
  scanNativeBloodRoutes,
} from './blood-routes.ts'
import { buildWorkerScript } from './worker-template.ts'

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME_PATH = resolve(PACKAGE_DIR, 'src/runtime.ts')
const H3_PATH = fileURLToPath(import.meta.resolve('h3'))
const BLOOD_PKG_DIR = resolve(PACKAGE_DIR, 'blood')
const DEFAULT_BLOOD_BIN = resolve(BLOOD_PKG_DIR, 'bloodlet')

const SUPPORTED_PRESETS = new Set(['', 'node', 'node-server', 'blood', 'bloodlet', 'blood-native'])

const BROTLI_MIN_BYTES = 256
const BROTLI_MAX_BYTES = 1_048_576
const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.htm',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.json',
  '.svg',
  '.xml',
  '.txt',
  '.ico',
  '.wasm',
  '.map',
])

/**
 * Bloodlet — a native Blood (`anomalyco/blood`) HTTP/1.1 + WebSocket server
 * engine for Nuxt 5.
 *
 * Covers the self-hosted Nitro v3 / Nuxt 5 server surface:
 *  - `server/api/`, `server/routes/`, `server/middleware/`, `server/plugins/`,
 *    `server/tasks/`, `server/utils/` (auto-imported), and `server/assets/`
 *  - Opt-in native `.blood` endpoints (`server/api/*.blood`, `server/routes/*.blood`)
 *  - `nitro`, `nitro/storage`, `nitro/kv`, `nitro/cache`, `nitro/task`,
 *    `nitro/app`, and `nitro/h3` runtime modules
 *  - Native Blood `kqueue`/`epoll` keep-alive reactor, pre-encoded static serving
 *    (ETag/304, Range/206, Brotli + Gzip, 64 KiB chunked disk streaming for >1 MiB
 *    files, prerendered HTML), full `routeRules` (redirects w/ wildcards, headers,
 *    CORS, true background SWR, reverse proxy, `ssr: false`, `prerender`), RFC 6455
 *    WebSockets, multi-worker crash supervision, optional Prometheus metrics and
 *    JSON access logs, `nuxt dev`, and `nuxt generate`.
 *
 * Deployment presets for serverless/edge platforms (Cloudflare, Vercel, Netlify,
 * AWS Lambda, etc.) are intentionally rejected at build time.
 */
export const meta: NuxtServerBuilderMeta = {
  contract: 1,
  serverApis: ['nuxt'],
  engine: {
    name: 'bloodlet',
    major: 1,
  },
  serverBuild: 'environment',
}

const HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'connect',
  'trace',
])

const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]s)$/

function assertSupportedPreset(nuxt: Nuxt): void {
  const configured = String(nuxt.options.nitro?.preset ?? process.env.NITRO_PRESET ?? '')
    .trim()
    .toLowerCase()
  if (!SUPPORTED_PRESETS.has(configured)) {
    throw new Error(
      `[bloodlet] Unsupported deployment preset "${configured}". ` +
        `bloodlet targets long-lived native server hosts (node/bloodlet) and does not emulate serverless/edge presets. ` +
        `Remove \`nitro.preset\` (or set \`server.builder: 'nitro'\`) to use "${configured}".`,
    )
  }
}

async function listRelativeFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const out: string[] = []
  async function walk(current: string) {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        out.push('/' + relative(dir, full).split(sep).join('/'))
      }
    }
  }
  await walk(dir)
  return out.sort()
}

function fileToRoute(relPath: string, prefix: string): { route: string; method?: string } {
  let route = relPath.replace(SCRIPT_EXT_RE, '')
  let method: string | undefined

  const lastDot = route.lastIndexOf('.')
  const lastSlash = route.lastIndexOf('/')
  if (lastDot > lastSlash) {
    const maybeMethod = route.slice(lastDot + 1).toLowerCase()
    if (HTTP_METHODS.has(maybeMethod)) {
      method = maybeMethod
      route = route.slice(0, lastDot)
    }
  }

  route = route
    .split('/')
    .map((seg) => {
      if (seg.startsWith('[...') && seg.endsWith(']')) {
        const name = seg.slice(4, -1)
        return name ? `**:${name}` : '**'
      }
      if (seg.startsWith('[') && seg.endsWith(']')) {
        return `:${seg.slice(1, -1)}`
      }
      return seg
    })
    .join('/')

  if (route.endsWith('/index')) {
    route = route.slice(0, -'/index'.length) || '/'
  }

  const fullRoute = prefix ? `${prefix}${route === '/' ? '' : route}` : (route || '/')
  return { route: fullRoute, method }
}

function fileToTaskName(relPath: string): string {
  return relPath
    .replace(/^\//, '')
    .replace(SCRIPT_EXT_RE, '')
    .split('/')
    .join(':')
}

async function readServerAssetsBase64(assetsDir: string): Promise<Record<string, string>> {
  const rels = await listRelativeFiles(assetsDir)
  const out: Record<string, string> = {}
  for (const rel of rels) {
    const key = rel.replace(/^\//, '')
    const data = await readFile(join(assetsDir, key))
    out[key] = data.toString('base64')
  }
  return out
}

interface ServerUtilExport {
  name: string
  file: string
}

async function scanServerUtils(utilsDir: string): Promise<ServerUtilExport[]> {
  const rels = (await listRelativeFiles(utilsDir)).filter((r) => SCRIPT_EXT_RE.test(r))
  const exportsList: ServerUtilExport[] = []
  const seen = new Set<string>()

  for (const rel of rels) {
    const absFile = resolve(utilsDir, rel.slice(1))
    const src = await readFile(absFile, 'utf8')
    const names = new Set<string>()

    for (const m of src.matchAll(/\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
      names.add(m[1])
    }
    for (const m of src.matchAll(/\bexport\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) {
      names.add(m[1])
    }
    for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.trim()
        if (!cleaned) continue
        const asMatch = cleaned.match(/\bas\s+([A-Za-z_$][\w$]*)$/)
        const ident = asMatch ? asMatch[1] : cleaned.match(/^([A-Za-z_$][\w$]*)$/)?.[1]
        if (ident && ident !== 'default') names.add(ident)
      }
    }

    for (const name of names) {
      if (!seen.has(name)) {
        seen.add(name)
        exportsList.push({ name, file: absFile })
      }
    }
  }
  return exportsList
}

async function precompressPublicBrotli(publicDir: string, publicFiles: string[]): Promise<void> {
  for (const rel of publicFiles) {
    if (rel.endsWith('.br') || rel.endsWith('.gz')) continue
    const ext = extname(rel).toLowerCase()
    if (!COMPRESSIBLE_EXTS.has(ext)) continue
    const full = join(publicDir, rel.slice(1))
    const st = await stat(full).catch(() => null)
    if (!st || !st.isFile() || st.size < BROTLI_MIN_BYTES || st.size > BROTLI_MAX_BYTES) continue
    const raw = await readFile(full)
    const compressed = brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
      },
    })
    if (compressed.length < raw.length) {
      await writeFile(full + '.br', compressed)
    }
  }
}

function buildStandaloneStartScript(): string {
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const serverDir = dirname(fileURLToPath(import.meta.url))
const bin = process.env.BLOODLET_SERVER_BIN || resolve(serverDir, 'bloodlet')
const manifest = process.env.BLOODLET_MANIFEST || resolve(serverDir, '../blood/manifest.json')

const child = spawn(bin, [], {
  stdio: 'inherit',
  env: {
    ...process.env,
    BLOODLET_MANIFEST: manifest,
  },
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { child.kill(sig) } catch {}
  })
}

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 0)
})
`
}

const VIRTUAL_RUNTIME_ID = 'virtual:blood-server/runtime'
const RESOLVED_VIRTUAL_RUNTIME_ID = '\0' + VIRTUAL_RUNTIME_ID

const NITRO_VIRTUAL_PREFIX = '\0blood-nitro:'
const NITRO_VIRTUAL_MODULES = new Set([
  'nitro',
  'nitro/storage',
  'nitro/kv',
  'nitro/cache',
  'nitro/task',
  'nitro/app',
  'nitro/h3',
])

export async function bundle(nuxt: Nuxt): Promise<void> {
  assertSupportedPreset(nuxt)

  const serverDir = resolve(nuxt.options.rootDir, 'server')
  const apiDir = resolve(serverDir, 'api')
  const routesDir = resolve(serverDir, 'routes')
  const middlewareDir = resolve(serverDir, 'middleware')
  const pluginsDir = resolve(serverDir, 'plugins')
  const tasksDir = resolve(serverDir, 'tasks')
  const utilsDir = resolve(serverDir, 'utils')
  const assetsDir = resolve(serverDir, 'assets')

  const [
    apiFiles,
    routeFiles,
    middlewareFiles,
    pluginFiles,
    taskFiles,
    utilExports,
    serverAssetsMap,
    nativeBloodRoutes,
  ] = await Promise.all([
    listRelativeFiles(apiDir),
    listRelativeFiles(routesDir),
    listRelativeFiles(middlewareDir),
    listRelativeFiles(pluginsDir),
    listRelativeFiles(tasksDir),
    scanServerUtils(utilsDir),
    readServerAssetsBase64(assetsDir),
    scanNativeBloodRoutes(serverDir),
  ])

  await emitNativeRouteTypes(nuxt.options.buildDir, nativeBloodRoutes)

  for (const rel of apiFiles) {
    if (!SCRIPT_EXT_RE.test(rel)) continue
    const { route, method } = fileToRoute(rel, '/api')
    nuxt.options.serverHandlers.push({
      route,
      method,
      handler: resolve(apiDir, rel.slice(1)),
      [kServerApi]: 'nuxt',
    } as any)
  }

  for (const rel of routeFiles) {
    if (!SCRIPT_EXT_RE.test(rel)) continue
    const { route, method } = fileToRoute(rel, '')
    nuxt.options.serverHandlers.push({
      route,
      method,
      handler: resolve(routesDir, rel.slice(1)),
      [kServerApi]: 'nuxt',
    } as any)
  }

  const absMiddlewares = middlewareFiles
    .filter((rel) => SCRIPT_EXT_RE.test(rel))
    .map((rel) => resolve(middlewareDir, rel.slice(1)))

  const absPlugins = pluginFiles
    .filter((rel) => SCRIPT_EXT_RE.test(rel))
    .map((rel) => resolve(pluginsDir, rel.slice(1)))

  const taskEntries = taskFiles
    .filter((rel) => SCRIPT_EXT_RE.test(rel))
    .map((rel) => ({
      name: fileToTaskName(rel),
      file: resolve(tasksDir, rel.slice(1)),
    }))

  // Collect configured nitro.storage mounts (memory / fs / fs-lite) + server/assets mount
  const storageMounts: Array<{ base: string; driver: string; dir?: string; assets?: Record<string, string> }> = []
  const rawStorage = (nuxt.options.nitro?.storage || {}) as Record<string, any>
  for (const [base, cfg] of Object.entries(rawStorage)) {
    if (!cfg) continue
    const driver = String(cfg.driver || 'memory')
    if (driver === 'fs' || driver === 'fs-lite' || driver === 'fsLite') {
      storageMounts.push({
        base,
        driver: 'fs-lite',
        dir: resolve(nuxt.options.rootDir, String(cfg.base || '.data/' + base)),
      })
    } else {
      storageMounts.push({ base, driver: 'memory' })
    }
  }
  if (Object.keys(serverAssetsMap).length > 0) {
    storageMounts.push({ base: 'assets:server', driver: 'assets', assets: serverAssetsMap })
  }

  const scheduledTasks = (nuxt.options.nitro?.scheduledTasks || {}) as Record<string, string | string[]>
  const serverDirWithSep = serverDir.endsWith(sep) ? serverDir : serverDir + sep

  nuxt.options.vite.plugins ??= []

  // Bypass Nuxt's Vue-app ImpoundPlugin strictly in the server environment for
  // server/{api,routes,middleware,plugins,tasks,utils} and nitro/* virtual shims.
  nuxt.options.vite.plugins.unshift({
    name: 'bloodlet:resolve-server-files',
    enforce: 'pre',
    applyToEnvironment: (env: any) => env?.config?.consumer === 'server',
    resolveId: {
      order: 'pre',
      handler(id: string, importer?: string) {
        if (id === VIRTUAL_RUNTIME_ID) return RESOLVED_VIRTUAL_RUNTIME_ID
        if (NITRO_VIRTUAL_MODULES.has(id)) return NITRO_VIRTUAL_PREFIX + id
        if (
          id.startsWith(serverDirWithSep) &&
          importer &&
          (importer.includes('server-handlers.mjs') ||
            importer === RESOLVED_VIRTUAL_RUNTIME_ID ||
            importer.startsWith(serverDirWithSep))
        ) {
          return id
        }
      },
    },
    load: {
      order: 'pre',
      handler(id: string) {
        if (!id.startsWith(NITRO_VIRTUAL_PREFIX)) return
        const mod = id.slice(NITRO_VIRTUAL_PREFIX.length)
        const rt = JSON.stringify(RUNTIME_PATH)
        if (mod === 'nitro/storage' || mod === 'nitro/kv') {
          return `export { useStorage, useKV } from ${rt}\n`
        }
        if (mod === 'nitro/cache') {
          return `export { defineCachedFunction, defineCachedHandler, defineCachedEventHandler } from ${rt}\n`
        }
        if (mod === 'nitro/task') {
          return `export { defineTask, runTask } from ${rt}\n`
        }
        if (mod === 'nitro/app') {
          return [
            `export { useNitroApp, useNitroHooks } from ${rt}`,
            `export { getRouteRules, serverFetch } from 'nuxt/server'`,
          ].join('\n')
        }
        if (mod === 'nitro/h3') {
          return [
            `export * from ${JSON.stringify(H3_PATH)}`,
            `export { defineWebSocketHandler } from ${rt}`,
          ].join('\n')
        }
        // 'nitro'
        return [
          `export { definePlugin, defineNitroPlugin, defineWebSocketHandler, html, useNitroApp, useNitroHooks, useStorage, defineCachedFunction, defineCachedHandler, defineCachedEventHandler, defineTask, runTask } from ${rt}`,
          `export { defineHandler, defineEventHandler, createError, serverFetch } from 'nuxt/server'`,
          `export { HTTPError, HTTPResponse } from ${JSON.stringify(H3_PATH)}`,
        ].join('\n')
      },
    },
  } as any)

  // Auto-import exports from `server/utils/*` into `server/{api,routes,middleware,plugins,tasks}/*`.
  if (utilExports.length > 0) {
    nuxt.options.vite.plugins.push({
      name: 'bloodlet:server-utils-autoimport',
      enforce: 'pre',
      applyToEnvironment: (env: any) => env?.config?.consumer === 'server',
      transform(code: string, id: string) {
        const cleanId = id.split('?')[0]
        if (!cleanId.startsWith(serverDirWithSep) || !SCRIPT_EXT_RE.test(cleanId)) return

        const importsByFile = new Map<string, string[]>()
        for (const u of utilExports) {
          if (u.file === cleanId) continue
          if (!new RegExp(`\\b${u.name}\\b`).test(code)) continue
          // Skip if already imported or declared locally in this file
          if (
            new RegExp(
              `(?:import\\b[^\\n]*\\b${u.name}\\b|(?:function|const|let|var|class)\\s+${u.name}\\b)`,
            ).test(code)
          ) {
            continue
          }
          const list = importsByFile.get(u.file) ?? []
          list.push(u.name)
          importsByFile.set(u.file, list)
        }

        if (importsByFile.size === 0) return
        const preamble: string[] = []
        for (const [file, names] of importsByFile.entries()) {
          preamble.push(`import { ${names.join(', ')} } from ${JSON.stringify(file)};`)
        }
        return preamble.join('\n') + '\n' + code
      },
    } as any)
  }

  nuxt.options.vite.plugins.push({
    name: 'bloodlet:runtime-bridge',
    enforce: 'post',
    applyToEnvironment: (env: any) => env?.config?.consumer === 'server',
    resolveId(id: string) {
      if (id === VIRTUAL_RUNTIME_ID) return RESOLVED_VIRTUAL_RUNTIME_ID
    },
    load(id: string) {
      if (id !== RESOLVED_VIRTUAL_RUNTIME_ID) return
      const mwImports = absMiddlewares.map(
        (file, idx) => `import mw${idx} from ${JSON.stringify(file)}`,
      )
      const mwList = absMiddlewares.map((_, idx) => `mw${idx}`).join(', ')

      const pluginImports = absPlugins.map(
        (file, idx) => `import plugin${idx} from ${JSON.stringify(file)}`,
      )
      const pluginList = absPlugins.map((_, idx) => `plugin${idx}`).join(', ')

      const taskMapEntries = taskEntries
        .map((t) => `  ${JSON.stringify(t.name)}: () => import(${JSON.stringify(t.file)}),`)
        .join('\n')

      return [
        `import { initBloodStorage, initBloodPlugins, bridgeBloodServerHooks, registerBloodTasks, startBloodScheduledTasks, useNitroApp } from ${JSON.stringify(RUNTIME_PATH)}`,
        `export { bridgeBloodServerHooks }`,
        ...mwImports,
        ...pluginImports,
        `export const middlewares = [${mwList}]`,
        `const plugins = [${pluginList}]`,
        `const storageMounts = ${JSON.stringify(storageMounts)}`,
        `const scheduledTasks = ${JSON.stringify(scheduledTasks)}`,
        `let _stopCron = null`,
        `let _initPromise = null`,
        `export function initBloodRuntime() {`,
        `  if (_initPromise) return _initPromise`,
        `  _initPromise = (async () => {`,
        `    initBloodStorage(storageMounts)`,
        `    registerBloodTasks({\n${taskMapEntries}\n    })`,
        `    await initBloodPlugins(plugins)`,
        `    _stopCron = startBloodScheduledTasks(scheduledTasks)`,
        `  })()`,
        `  return _initPromise`,
        `}`,
        `export async function shutdownBloodRuntime() {`,
        `  if (_stopCron) { _stopCron(); _stopCron = null }`,
        `  try { await useNitroApp().hooks.callHook('close') } catch {}`,
        `}`,
        `class FastHeaders {`,
        `  constructor() { this._map = new Map(); this._cookies = [] }`,
        `  set(k, v) { const lk = String(k).toLowerCase(); if (lk === 'set-cookie') { this._cookies = [String(v)] } else { this._map.set(lk, String(v)) } }`,
        `  append(k, v) { const lk = String(k).toLowerCase(); if (lk === 'set-cookie') { this._cookies.push(String(v)) } else { const prev = this._map.get(lk); this._map.set(lk, prev === undefined ? String(v) : prev + ', ' + String(v)) } }`,
        `  get(k) { const lk = String(k).toLowerCase(); if (lk === 'set-cookie') return this._cookies.length ? this._cookies.join(', ') : null; const v = this._map.get(lk); return v === undefined ? null : v }`,
        `  has(k) { const lk = String(k).toLowerCase(); return lk === 'set-cookie' ? this._cookies.length > 0 : this._map.has(lk) }`,
        `  delete(k) { const lk = String(k).toLowerCase(); if (lk === 'set-cookie') this._cookies = []; else this._map.delete(lk) }`,
        `  *entries() { for (const pair of this._map.entries()) yield pair; for (let i = 0; i < this._cookies.length; i++) yield ['set-cookie', this._cookies[i]] }`,
        `  toRaw(defaultContentType) {`,
        `    let out = ''`,
        `    let hasCt = false`,
        `    for (const [k, v] of this._map.entries()) {`,
        `      if (k === 'content-type') hasCt = true`,
        `      if (k === 'content-length' || k === 'transfer-encoding' || k === 'connection') continue`,
        `      out += k + ': ' + v + '\\r\\n'`,
        `    }`,
        `    if (!hasCt && defaultContentType) out += 'content-type: ' + defaultContentType + '\\r\\n'`,
        `    for (let i = 0; i < this._cookies.length; i++) out += 'set-cookie: ' + this._cookies[i] + '\\r\\n'`,
        `    return out`,
        `  }`,
        `}`,
        `class LazyReqHeaders {`,
        `  constructor(raw) { this._raw = raw; this._map = null }`,
        `  _parse() {`,
        `    if (this._map !== null) return this._map`,
        `    const m = new Map()`,
        `    const raw = this._raw`,
        `    if (raw) {`,
        `      let pos = 0; const len = raw.length`,
        `      while (pos < len) {`,
        `        let end = raw.indexOf('\\r\\n', pos); if (end === -1) end = len`,
        `        if (end > pos) {`,
        `          const colon = raw.indexOf(':', pos)`,
        `          if (colon > pos && colon < end) {`,
        `            const k = raw.slice(pos, colon).trim().toLowerCase()`,
        `            const v = raw.slice(colon + 1, end).trim()`,
        `            const prev = m.get(k)`,
        `            m.set(k, prev === undefined ? v : prev + ', ' + v)`,
        `          }`,
        `        }`,
        `        pos = end + 2`,
        `      }`,
        `    }`,
        `    this._map = m; return m`,
        `  }`,
        `  get(k) { const v = this._parse().get(String(k).toLowerCase()); return v === undefined ? null : v }`,
        `  has(k) { return this._parse().has(String(k).toLowerCase()) }`,
        `  entries() { return this._parse().entries() }`,
        `  [Symbol.iterator]() { return this._parse().entries() }`,
        `}`,
        `function finishFastResult(result, resHeaders, res) {`,
        `  if (result instanceof Error) throw result`,
        `  if (result instanceof Response) {`,
        `    const merged = new Headers(result.headers)`,
        `    for (const [k, v] of resHeaders.entries()) {`,
        `      if (k === 'set-cookie') merged.append(k, v)`,
        `      else merged.set(k, v)`,
        `    }`,
        `    return { kind: 'web', response: new Response(result.body, { status: result.status, statusText: result.statusText, headers: merged }) }`,
        `  }`,
        `  const status = res.status || 200`,
        `  if (result === undefined || result === null || status === 204 || status === 205 || status === 304) {`,
        `    return { kind: 'fast', status, headers: resHeaders.toRaw(''), body: '' }`,
        `  }`,
        `  if (typeof result === 'string') {`,
        `    return { kind: 'fast', status, headers: resHeaders.toRaw('text/plain; charset=utf-8'), body: result }`,
        `  }`,
        `  if (result instanceof Uint8Array || Buffer.isBuffer(result)) {`,
        `    return { kind: 'fast', status, headers: resHeaders.toRaw('application/octet-stream'), body: result }`,
        `  }`,
        `  if (result instanceof ReadableStream) {`,
        `    const h = new Headers()`,
        `    for (const [k, v] of resHeaders.entries()) {`,
        `      if (k === 'set-cookie') h.append(k, v); else h.set(k, v)`,
        `    }`,
        `    return { kind: 'web', response: new Response(result, { status, headers: h }) }`,
        `  }`,
        `  const body = typeof result === 'bigint' ? result.toString() : JSON.stringify(result)`,
        `  return { kind: 'fast', status, headers: resHeaders.toRaw('application/json;charset=UTF-8'), body }`,
        `}`,
        `function formatFastError(err, resHeaders) {`,
        `  const status = typeof err?.status === 'number' ? err.status : (typeof err?.statusCode === 'number' ? err.statusCode : 500)`,
        `  const statusText = err?.statusText || err?.statusMessage || ''`,
        `  const message = err?.message || statusText || 'Internal Server Error'`,
        `  const body = JSON.stringify({ error: true, status, statusText, message, data: err?.data })`,
        `  return { kind: 'fast', status, headers: resHeaders.toRaw('application/json;charset=utf-8'), body }`,
        `}`,
        `export function createBloodWsResolver(findServerHandler) {`,
        `  return function resolveWs(pathname) {`,
        `    const route = findServerHandler('GET', pathname)`,
        `    const h = route?.data?.handlers?.[0]`,
        `    return h && h.__bloodWsHandler ? h.__bloodWsHandler : null`,
        `  }`,
        `}`,
        `export function createBloodFastDispatch(findServerHandler) {`,
        `  return function bloodDispatch(method, target, rawHeaders, bodyBuf) {`,
        `    const qIdx = target.indexOf('?')`,
        `    const pathname = qIdx === -1 ? target : target.slice(0, qIdx)`,
        `    let route = findServerHandler(method, pathname)`,
        `    if (!route && method === 'HEAD') route = findServerHandler('GET', pathname)`,
        `    if (!route || !route.data || !route.data.handlers || route.data.handlers.length === 0) return undefined`,
        `    const reqHeaders = new LazyReqHeaders(rawHeaders)`,
        `    const ct = reqHeaders.get('content-type')`,
        `    if (ct && ct.toLowerCase().includes('multipart/form-data')) return undefined`,
        `    const resHeaders = new FastHeaders()`,
        `    let parsedUrl = null`,
        `    const fullUrl = 'http://localhost' + target`,
        `    const event = {`,
        `      req: {`,
        `        method,`,
        `        url: fullUrl,`,
        `        headers: reqHeaders,`,
        `        text: () => Promise.resolve(bodyBuf ? bodyBuf.toString('utf8') : ''),`,
        `        json: () => Promise.resolve(JSON.parse(bodyBuf ? bodyBuf.toString('utf8') : '')),`,
        `        bytes: () => Promise.resolve(bodyBuf ? new Uint8Array(bodyBuf) : new Uint8Array(0)),`,
        `        arrayBuffer: () => Promise.resolve(bodyBuf ? bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength) : new ArrayBuffer(0)),`,
        `      },`,
        `      get url() { return parsedUrl || (parsedUrl = new URL(fullUrl)) },`,
        `      set url(v) { parsedUrl = v },`,
        `      res: { headers: resHeaders, status: 200, statusText: '' },`,
        `      context: { params: route.params || {} },`,
        `    }`,
        `    const nitroHooks = useNitroApp().hooks`,
        `    const hasReqHook = Boolean(nitroHooks._hooks?.request?.length)`,
        `    const hasBeforeResHook = Boolean(nitroHooks._hooks?.beforeResponse?.length)`,
        `    const hasAfterResHook = Boolean(nitroHooks._hooks?.afterResponse?.length)`,
        `    const finalize = (out) => {`,
        `      if (hasAfterResHook) Promise.resolve(nitroHooks.callHook('afterResponse', event, out)).catch(() => {})`,
        `      return out`,
        `    }`,
        `    const runAsync = async (mwIdx, mwPromise, needsReqHook) => {`,
        `      try {`,
        `        if (needsReqHook) await nitroHooks.callHook('request', event)`,
        `        if (mwPromise !== undefined) {`,
        `          const out = await mwPromise`,
        `          if (out !== undefined) return finalize(finishFastResult(out, resHeaders, event.res))`,
        `        }`,
        `        for (let i = mwIdx; i < middlewares.length; i++) {`,
        `          const out = await middlewares[i](event)`,
        `          if (out !== undefined) return finalize(finishFastResult(out, resHeaders, event.res))`,
        `        }`,
        `        const result = await route.data.handlers[0](event)`,
        `        const responseBox = { body: result }`,
        `        if (hasBeforeResHook) await nitroHooks.callHook('beforeResponse', event, responseBox)`,
        `        return finalize(finishFastResult(responseBox.body, resHeaders, event.res))`,
        `      } catch (err) {`,
        `        useNitroApp().captureError(err, { event })`,
        `        return formatFastError(err, resHeaders)`,
        `      }`,
        `    }`,
        `    if (hasReqHook || hasBeforeResHook) return runAsync(0, undefined, hasReqHook)`,
        `    try {`,
        `      for (let i = 0; i < middlewares.length; i++) {`,
        `        const out = middlewares[i](event)`,
        `        if (out !== undefined) {`,
        `          if (typeof out?.then === 'function') return runAsync(i + 1, out, false)`,
        `          return finalize(finishFastResult(out, resHeaders, event.res))`,
        `        }`,
        `      }`,
        `      const result = route.data.handlers[0](event)`,
        `      if (result && typeof result.then === 'function') {`,
        `        return result.then(`,
        `          (r) => finalize(finishFastResult(r, resHeaders, event.res)),`,
        `          (err) => { useNitroApp().captureError(err, { event }); return formatFastError(err, resHeaders) },`,
        `        )`,
        `      }`,
        `      return finalize(finishFastResult(result, resHeaders, event.res))`,
        `    } catch (err) {`,
        `      useNitroApp().captureError(err, { event })`,
        `      return formatFastError(err, resHeaders)`,
        `    }`,
        `  }`,
        `}`,
        `export async function runWithMiddlewares(baseFetch, request, context) {`,
        `  await initBloodRuntime()`,
        `  const nitroHooks = useNitroApp().hooks`,
        `  const resHeaders = new Headers()`,
        `  const event = {`,
        `    req: request,`,
        `    url: new URL(request.url),`,
        `    res: { headers: resHeaders, status: undefined, statusText: undefined },`,
        `    context: context ? { ...context } : {},`,
        `  }`,
        `  if (nitroHooks._hooks?.request?.length) await nitroHooks.callHook('request', event)`,
        `  for (const mw of middlewares) {`,
        `    const out = await mw(event)`,
        `    if (out instanceof Response) return out`,
        `    if (out !== undefined) {`,
        `      const body = typeof out === 'string' ? out : JSON.stringify(out)`,
        `      if (typeof out !== 'string' && !resHeaders.has('content-type')) {`,
        `        resHeaders.set('content-type', 'application/json;charset=UTF-8')`,
        `      }`,
        `      return new Response(body, { status: event.res.status || 200, headers: resHeaders })`,
        `    }`,
        `  }`,
        `  const response = await baseFetch(request, event.context)`,
        `  let hasAny = false`,
        `  for (const _ of resHeaders.keys()) { hasAny = true; break }`,
        `  if (!hasAny) {`,
        `    if (nitroHooks._hooks?.afterResponse?.length) Promise.resolve(nitroHooks.callHook('afterResponse', event, response)).catch(() => {})`,
        `    return response`,
        `  }`,
        `  try {`,
        `    for (const [k, v] of resHeaders.entries()) {`,
        `      if (k === 'set-cookie') response.headers.append(k, v)`,
        `      else if (!response.headers.has(k)) response.headers.set(k, v)`,
        `    }`,
        `    if (nitroHooks._hooks?.afterResponse?.length) Promise.resolve(nitroHooks.callHook('afterResponse', event, response)).catch(() => {})`,
        `    return response`,
        `  } catch {`,
        `    const merged = new Headers(response.headers)`,
        `    for (const [k, v] of resHeaders.entries()) {`,
        `      if (k === 'set-cookie') merged.append(k, v)`,
        `      else if (!merged.has(k)) merged.set(k, v)`,
        `    }`,
        `    const wrapped = new Response(response.body, {`,
        `      status: response.status,`,
        `      statusText: response.statusText,`,
        `      headers: merged,`,
        `    })`,
        `    if (nitroHooks._hooks?.afterResponse?.length) Promise.resolve(nitroHooks.callHook('afterResponse', event, wrapped)).catch(() => {})`,
        `    return wrapped`,
        `  }`,
        `}`,
      ].join('\n')
    },
    transform(code: string, id: string) {
      if (!id.includes('server-handler.mjs')) return
      if (!code.includes('export const fetch = createFetchHandler(')) return
      const replaced = code
        .replace(
          'const renderer = createNuxtRenderer(createRendererOptions(',
          'const _bloodWrapRendererOpts = (opts) => { try { _bloodBridgeHooks(opts?.hooks?.()) } catch {}; return opts }\nconst renderer = createNuxtRenderer(_bloodWrapRendererOpts(createRendererOptions(',
        )
        .replace(
          'export const fetch = createFetchHandler(',
          'const _bloodBaseFetch = createFetchHandler(',
        )
        .replace(
          'export default { fetch }',
          [
            'export const fetch = (request, context) => _bloodRunMw(_bloodBaseFetch, request, context)',
            'fetch.__bloodDispatch = _bloodCreateFast(findServerHandler)',
            'fetch.__bloodWsResolve = _bloodCreateWs(findServerHandler)',
            'fetch.__bloodInit = _bloodInit',
            'fetch.__bloodShutdown = _bloodShutdown',
            'export default { fetch }',
          ].join('\n'),
        )
      // Balance the added closing paren on createRendererOptions(...)
      const balanced = replaced.replace(
        /(_bloodWrapRendererOpts\(createRendererOptions\([^\n]+)\)\n/,
        '$1))\n',
      )
      return [
        `import { runWithMiddlewares as _bloodRunMw, createBloodFastDispatch as _bloodCreateFast, createBloodWsResolver as _bloodCreateWs, initBloodRuntime as _bloodInit, shutdownBloodRuntime as _bloodShutdown, bridgeBloodServerHooks as _bloodBridgeHooks } from ${JSON.stringify(VIRTUAL_RUNTIME_ID)}`,
        balanced,
      ].join('\n')
    },
  } as any)

  // Reuse Nuxt 5's Vite Environment API build for client + Vue SSR + server handlers + dev HMR + prerender.
  await viteBundle(nuxt)

  if (nuxt.options.dev) {
    return
  }

  const outputDir = resolve(nuxt.options.rootDir, nuxt.options.nitro.output?.dir || '.output')
  const publicDir = resolve(outputDir, 'public')
  const serverOutDir = resolve(outputDir, 'server')
  const bloodDir = resolve(outputDir, 'blood')
  const workerEntry = resolve(serverOutDir, 'worker.mjs')
  const startEntry = resolve(serverOutDir, 'start.mjs')
  const bundledBinary = resolve(serverOutDir, 'bloodlet')

  nuxt.hook('build:done', async () => {
    await mkdir(bloodDir, { recursive: true })
    await mkdir(serverOutDir, { recursive: true })
    await Promise.all([
      writeFile(workerEntry, buildWorkerScript(), 'utf8'),
      writeFile(startEntry, buildStandaloneStartScript(), 'utf8'),
    ])
    await chmod(startEntry, 0o755)

    const [rawPublicFiles, allServerFiles] = await Promise.all([
      listRelativeFiles(publicDir),
      listRelativeFiles(serverDir),
    ])

    const publicFiles = rawPublicFiles.filter((f) => !f.endsWith('.br'))
    await precompressPublicBrotli(publicDir, publicFiles)

    let bloodBinary: string | null = null
    if (nativeBloodRoutes.length > 0) {
      await compileNativeBloodBinary({
        bloodPkgDir: BLOOD_PKG_DIR,
        stagingDir: resolve(nuxt.options.buildDir, 'bloodlet-native-build'),
        outBinary: bundledBinary,
        routes: nativeBloodRoutes,
      })
      await chmod(bundledBinary, 0o755)
      bloodBinary = bundledBinary
    } else {
      const configuredBin = process.env.BLOODLET_SERVER_BIN || process.env.BLOOD_SERVER_BIN
      const sourceBin =
        configuredBin && existsSync(configuredBin)
          ? configuredBin
          : existsSync(DEFAULT_BLOOD_BIN)
            ? DEFAULT_BLOOD_BIN
            : null
      if (sourceBin) {
        await copyFile(sourceBin, bundledBinary)
        await chmod(bundledBinary, 0o755)
        bloodBinary = bundledBinary
      }
    }

    const manifest = {
      schemaVersion: 2,
      engine: 'bloodlet',
      baseURL: nuxt.options.app.baseURL || '/',
      ssr: nuxt.options.ssr !== false,
      outputDir,
      publicDir,
      ssrEntry: resolve(serverOutDir, 'index.mjs'),
      workerEntry,
      startEntry,
      nodeBin: process.execPath,
      bloodBinary,
      routeRules: nuxt.options.routeRules || {},
      publicFiles,
      nativeRoutes: nativeBloodRoutes.map((r) => ({
        pattern: r.pattern,
        method: r.method || 'ANY',
      })),
      serverFiles: {
        api: allServerFiles.filter((f) => f.startsWith('/api/')),
        middleware: allServerFiles.filter((f) => f.startsWith('/middleware/')),
        routes: allServerFiles.filter((f) => f.startsWith('/routes/')),
        plugins: allServerFiles.filter((f) => f.startsWith('/plugins/')),
        tasks: allServerFiles.filter((f) => f.startsWith('/tasks/')),
        utils: allServerFiles.filter((f) => f.startsWith('/utils/')),
        assets: allServerFiles.filter((f) => f.startsWith('/assets/')),
      },
      runtimeConfigKeys: {
        private: Object.keys(nuxt.options.runtimeConfig || {}).filter((k) => k !== 'public' && k !== 'app'),
        public: Object.keys(nuxt.options.runtimeConfig?.public || {}),
      },
    }

    await writeFile(
      join(bloodDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf8',
    )
  })
}
