import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { brotliCompress as brotliCompressCb, constants as zlibConstants } from 'node:zlib'
import { kServerApi } from '@nuxt/kit/internal'
import { bundle as viteBundle } from '@nuxt/vite-server'
import type { Nuxt, NuxtServerBuilderMeta } from '@nuxt/schema'
import {
  assertNoNativeShadowing,
  compileNativeBloodBinary,
  emitNativeRouteTypes,
  scanNativeBloodRoutes,
} from './blood-routes.ts'
import { buildWorkerScript } from './worker-template.ts'

const brotliCompressAsync = promisify(brotliCompressCb)

const SELF_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = resolve(SELF_DIR, '..')
const RUNTIME_PATH = existsSync(resolve(SELF_DIR, 'runtime.js'))
  ? resolve(SELF_DIR, 'runtime.js')
  : existsSync(resolve(SELF_DIR, 'runtime.mjs'))
    ? resolve(SELF_DIR, 'runtime.mjs')
    : resolve(SELF_DIR, 'runtime.ts')
const H3_PATH = fileURLToPath(import.meta.resolve('h3'))
const BLOOD_PKG_DIR = resolve(PACKAGE_DIR, 'blood')
const DEFAULT_BLOOD_BIN = resolve(BLOOD_PKG_DIR, 'bloodlet')

const SUPPORTED_PRESETS = new Set(['', 'node', 'node-server', 'blood', 'bloodlet', 'blood-native'])
const SUPPORTED_STORAGE_DRIVERS = new Set(['memory', 'fs', 'fs-lite', 'fslite'])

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
  const nitroCfg = (nuxt.options.nitro || {}) as Record<string, any>
  const configured = String(nitroCfg.preset ?? process.env.NITRO_PRESET ?? '')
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

async function readServerAssetsBase64(assetsDirs: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  // Process base layers first so higher-priority layers override
  for (const assetsDir of [...assetsDirs].reverse()) {
    const rels = await listRelativeFiles(assetsDir)
    for (const rel of rels) {
      const key = rel.replace(/^\//, '')
      const data = await readFile(join(assetsDir, key))
      out[key] = data.toString('base64')
    }
  }
  return out
}

interface ServerUtilExport {
  name: string
  file: string
  isDefault?: boolean
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function scanServerUtils(utilsDirs: string[]): Promise<ServerUtilExport[]> {
  const exportsList: ServerUtilExport[] = []
  const seen = new Set<string>()

  for (const utilsDir of utilsDirs) {
    const rels = (await listRelativeFiles(utilsDir)).filter((r) => SCRIPT_EXT_RE.test(r))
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
          if (!cleaned || cleaned.startsWith('type ')) continue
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
  }
  return exportsList
}

function collectDeclaredOrImportedIdentifiers(code: string): Set<string> {
  const declared = new Set<string>()
  // Match multi-line ESM import declarations cleanly
  for (const m of code.matchAll(/\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"][^'"]+['"]/g)) {
    const clause = m[1]
    for (const id of clause.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      if (id[1] !== 'as' && id[1] !== 'type') declared.add(id[1])
    }
  }
  for (const m of code.matchAll(/\b(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)\b/g)) {
    declared.add(m[1])
  }
  return declared
}

async function precompressPublicBrotli(publicDir: string, publicFiles: string[]): Promise<void> {
  const targets = publicFiles.filter((rel) => {
    if (rel.endsWith('.br') || rel.endsWith('.gz')) return false
    return COMPRESSIBLE_EXTS.has(extname(rel).toLowerCase())
  })
  const concurrency = 8
  let idx = 0

  async function worker() {
    while (idx < targets.length) {
      const rel = targets[idx++]
      const full = join(publicDir, rel.slice(1))
      const st = await stat(full).catch(() => null)
      if (!st || !st.isFile() || st.size < BROTLI_MIN_BYTES || st.size > BROTLI_MAX_BYTES) continue
      const raw = await readFile(full)
      const compressed = await brotliCompressAsync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
        },
      })
      if (compressed.length < raw.length) {
        await writeFile(full + '.br', compressed)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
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
    BLOODLET_WORKER_BIN: process.env.BLOODLET_WORKER_BIN || process.execPath,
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

function getLayerServerDirs(nuxt: Nuxt): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const layers = Array.isArray((nuxt.options as any)._layers) ? (nuxt.options as any)._layers : []
  for (const layer of layers) {
    const root = layer?.cwd || layer?.config?.rootDir
    if (!root) continue
    const sdir = resolve(root, 'server')
    if (!seen.has(sdir) && existsSync(sdir)) {
      seen.add(sdir)
      dirs.push(sdir)
    }
  }
  const primary = resolve(nuxt.options.rootDir, 'server')
  if (!seen.has(primary)) {
    dirs.unshift(primary)
  }
  return dirs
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

  const serverDirs = getLayerServerDirs(nuxt)
  const primaryServerDir = resolve(nuxt.options.rootDir, 'server')

  // Scan all layers (primary first, base layers fallback)
  const seenApiRoutes = new Set<string>()
  const seenRoutePaths = new Set<string>()
  const seenTasks = new Set<string>()
  const absMiddlewares: string[] = []
  const absPlugins: string[] = []
  const taskEntries: Array<{ name: string; file: string }> = []
  const discoveredTsRoutes: Array<{ route: string; method?: string }> = []

  // Also preserve module-registered middleware from nuxt.options.serverHandlers
  for (const h of nuxt.options.serverHandlers || []) {
    if ((h as any).middleware && typeof (h as any).handler === 'string') {
      absMiddlewares.push((h as any).handler)
    }
  }

  for (const sdir of serverDirs) {
    const apiDir = resolve(sdir, 'api')
    const routesDir = resolve(sdir, 'routes')
    const middlewareDir = resolve(sdir, 'middleware')
    const pluginsDir = resolve(sdir, 'plugins')
    const tasksDir = resolve(sdir, 'tasks')

    const [apiFiles, routeFiles, middlewareFiles, pluginFiles, taskFiles] = await Promise.all([
      listRelativeFiles(apiDir),
      listRelativeFiles(routesDir),
      listRelativeFiles(middlewareDir),
      listRelativeFiles(pluginsDir),
      listRelativeFiles(tasksDir),
    ])

    for (const rel of apiFiles) {
      if (!SCRIPT_EXT_RE.test(rel)) continue
      const { route, method } = fileToRoute(rel, '/api')
      const key = `${method || '*'}:${route}`
      if (seenApiRoutes.has(key)) continue
      seenApiRoutes.add(key)
      discoveredTsRoutes.push({ route, method })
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
      const key = `${method || '*'}:${route}`
      if (seenRoutePaths.has(key)) continue
      seenRoutePaths.add(key)
      discoveredTsRoutes.push({ route, method })
      nuxt.options.serverHandlers.push({
        route,
        method,
        handler: resolve(routesDir, rel.slice(1)),
        [kServerApi]: 'nuxt',
      } as any)
    }

    for (const rel of middlewareFiles) {
      if (SCRIPT_EXT_RE.test(rel)) absMiddlewares.push(resolve(middlewareDir, rel.slice(1)))
    }
    for (const rel of pluginFiles) {
      if (SCRIPT_EXT_RE.test(rel)) absPlugins.push(resolve(pluginsDir, rel.slice(1)))
    }
    for (const rel of taskFiles) {
      if (!SCRIPT_EXT_RE.test(rel)) continue
      const name = fileToTaskName(rel)
      if (seenTasks.has(name)) continue
      seenTasks.add(name)
      taskEntries.push({ name, file: resolve(tasksDir, rel.slice(1)) })
    }
  }

  const [utilExports, serverAssetsMap, nativeBloodRoutes] = await Promise.all([
    scanServerUtils(serverDirs.map((d) => resolve(d, 'utils'))),
    readServerAssetsBase64(serverDirs.map((d) => resolve(d, 'assets'))),
    scanNativeBloodRoutes(primaryServerDir),
  ])

  if (nativeBloodRoutes.length > 0) {
    assertNoNativeShadowing(nativeBloodRoutes, discoveredTsRoutes)
    if (nuxt.options.dev) {
      console.warn(
        `[bloodlet] Found ${nativeBloodRoutes.length} native .blood endpoint(s). ` +
          `Native .blood routes are compiled during \`nuxt build\` and are not executed by the Vite dev server.`,
      )
    }
  }

  const typesPath = await emitNativeRouteTypes(nuxt.options.buildDir, nativeBloodRoutes)
  nuxt.hook('prepare:types', ({ references }) => {
    references.push({ path: relative(nuxt.options.buildDir, typesPath) })
  })

  // Fix Nuxt 5 `app/pages/*.vue` vs `pages/*.vue` manifest mismatch so unrelated page
  // chunks are not prefetched on every SSR response (matches Nitro's HTML output!).
  nuxt.hook('build:manifest', (manifest: Record<string, any>) => {
    if (nuxt.options.dev) return
    const pageSources = new Set<string>()
    const collectPages = (pages: any[] | undefined) => {
      if (!Array.isArray(pages)) return
      for (const p of pages) {
        if (p?.file) {
          pageSources.add(relative(nuxt.options.rootDir, p.file).split(sep).join('/'))
          pageSources.add(relative(nuxt.options.srcDir, p.file).split(sep).join('/'))
        }
        if (p?.children?.length) collectPages(p.children)
      }
    }
    collectPages((nuxt as any).apps?.default?.pages)
    if (pageSources.size === 0) return
    for (const chunk of Object.values(manifest)) {
      if (chunk?.isEntry && Array.isArray(chunk.dynamicImports)) {
        chunk.dynamicImports = chunk.dynamicImports.filter((imp: string) => !pageSources.has(imp))
      }
    }
  })

  // Validate configured nitro.storage mounts (fail loudly on unsupported external drivers like redis!)
  const storageMounts: Array<{ base: string; driver: string; dir?: string; assets?: Record<string, string> }> = []
  const nitroOpts = (nuxt.options.nitro || {}) as Record<string, any>
  const rawStorage = (nitroOpts.storage || nitroOpts.kv || {}) as Record<string, any>
  for (const [base, cfg] of Object.entries(rawStorage)) {
    if (!cfg) continue
    const driver = String(cfg.driver || 'memory')
    const driverLow = driver.toLowerCase()
    if (!SUPPORTED_STORAGE_DRIVERS.has(driverLow)) {
      throw new Error(
        `[bloodlet] Unsupported storage driver "${driver}" for mount "${base}". ` +
          `Supported built-in drivers are "memory" and "fs"/"fs-lite".`,
      )
    }
    if (driverLow === 'fs' || driverLow === 'fs-lite' || driverLow === 'fslite') {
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

  const scheduledTasks = (nitroOpts.scheduledTasks || {}) as Record<string, string | string[]>
  const serverDirPrefixes = serverDirs.map((d) => (d.endsWith(sep) ? d : d + sep))
  const isInServerDir = (p: string) => serverDirPrefixes.some((pref) => p.startsWith(pref))

  nuxt.options.vite.plugins ??= []

  // Bypass Nuxt's Vue-app ImpoundPlugin strictly in the server environment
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
          isInServerDir(id) &&
          importer &&
          (importer.includes('server-handlers.mjs') ||
            importer === RESOLVED_VIRTUAL_RUNTIME_ID ||
            isInServerDir(importer))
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
        return [
          `export { definePlugin, defineNitroPlugin, defineWebSocketHandler, html, useNitroApp, useNitroHooks, useStorage, defineCachedFunction, defineCachedHandler, defineCachedEventHandler, defineTask, runTask } from ${rt}`,
          `export { defineHandler, defineEventHandler, createError, serverFetch } from 'nuxt/server'`,
          `export { HTTPError, HTTPResponse } from ${JSON.stringify(H3_PATH)}`,
        ].join('\n')
      },
    },
  } as any)

  // Auto-import exports from `server/utils/*` into server files (handles multi-line imports & `$` names)
  if (utilExports.length > 0) {
    nuxt.options.vite.plugins.push({
      name: 'bloodlet:server-utils-autoimport',
      enforce: 'pre',
      applyToEnvironment: (env: any) => env?.config?.consumer === 'server',
      transform(code: string, id: string) {
        const cleanId = id.split('?')[0]
        if (!isInServerDir(cleanId) || !SCRIPT_EXT_RE.test(cleanId)) return

        const alreadyDeclared = collectDeclaredOrImportedIdentifiers(code)
        const importsByFile = new Map<string, string[]>()

        for (const u of utilExports) {
          if (u.file === cleanId) continue
          if (alreadyDeclared.has(u.name)) continue
          const escaped = escapeRegExp(u.name)
          // Require whole-word identifier not preceded by `.` (member access)
          const usageRe = new RegExp(`(?<!\\.)\\b${escaped}\\b`)
          if (!usageRe.test(code)) continue
          const list = importsByFile.get(u.file) ?? []
          list.push(u.name)
          importsByFile.set(u.file, list)
        }

        if (importsByFile.size === 0) return
        const preamble: string[] = []
        for (const [file, names] of importsByFile.entries()) {
          preamble.push(`import { ${names.join(', ')} } from ${JSON.stringify(file)};`)
        }
        return { code: preamble.join('\n') + '\n' + code, map: null }
      },
    } as any)
  }

  const isDev = Boolean(nuxt.options.dev)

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
        `const IS_DEV = ${JSON.stringify(isDev)}`,
        `export const middlewares = [${mwList}]`,
        `const plugins = [${pluginList}]`,
        `const storageMounts = ${JSON.stringify(storageMounts)}`,
        `const scheduledTasks = ${JSON.stringify(scheduledTasks)}`,
        `let _stopCron = null`,
        `let _initPromise = null`,
        `let _runtimeReady = false`,
        `export function initBloodRuntime() {`,
        `  if (_initPromise) return _initPromise`,
        `  _initPromise = (async () => {`,
        `    initBloodStorage(storageMounts)`,
        `    registerBloodTasks({\n${taskMapEntries}\n    })`,
        `    await initBloodPlugins(plugins)`,
        `    _stopCron = startBloodScheduledTasks(scheduledTasks)`,
        `    _runtimeReady = true`,
        `  })()`,
        `  return _initPromise`,
        `}`,
        `export function memoizeRouteRules(fn) {`,
        `  const cache = new Map()`,
        `  return function memoMatch(path, method) {`,
        `    const key = (method || 'GET') + ':' + path`,
        `    const hit = cache.get(key)`,
        `    if (hit !== undefined) return hit`,
        `    const val = fn(path, method)`,
        `    if (cache.size < 2048) cache.set(key, val)`,
        `    return val`,
        `  }`,
        `}`,
        `export function memoizeRendererOpts(opts) {`,
        `  try { bridgeBloodServerHooks(opts?.hooks?.()) } catch {}`,
        `  if (opts && typeof opts.getRouteRules === 'function') {`,
        `    const rawGet = opts.getRouteRules`,
        `    const cache = new Map()`,
        `    opts.getRouteRules = (event) => {`,
        `      const key = (event.req?.method || 'GET') + ':' + event.url.pathname`,
        `      const hit = cache.get(key)`,
        `      if (hit !== undefined) return hit`,
        `      const val = rawGet(event)`,
        `      if (cache.size < 2048) cache.set(key, val)`,
        `      return val`,
        `    }`,
        `  }`,
        `  if (opts && typeof opts.matchRouteRules === 'function') {`,
        `    const rawMatch = opts.matchRouteRules`,
        `    const cache = new Map()`,
        `    opts.matchRouteRules = (path, event) => {`,
        `      const key = (event?.req?.method || 'GET') + ':' + path`,
        `      const hit = cache.get(key)`,
        `      if (hit !== undefined) return hit`,
        `      const val = rawMatch(path, event)`,
        `      if (cache.size < 2048) cache.set(key, val)`,
        `      return val`,
        `    }`,
        `  }`,
        `  return opts`,
        `}`,
        `export async function shutdownBloodRuntime() {`,
        `  if (_stopCron) { _stopCron(); _stopCron = null }`,
        `  try { await useNitroApp().hooks.callHook('close') } catch {}`,
        `}`,
        `const HEADER_NAME_RE = /^[!#$%&'*+\\-.^_\`|~0-9A-Za-z]+$/`,
        `function assertValidHeader(name, value) {`,
        `  const n = String(name)`,
        `  if (!HEADER_NAME_RE.test(n)) throw new TypeError('Invalid header name: ' + n)`,
        `  const v = String(value)`,
        `  if (v.includes('\\r') || v.includes('\\n') || v.includes('\\0')) throw new TypeError('Invalid header value')`,
        `  return [n.toLowerCase(), v]`,
        `}`,
        `class FastHeaders {`,
        `  constructor() { this._map = new Map(); this._cookies = [] }`,
        `  set(k, v) { const [lk, sv] = assertValidHeader(k, v); if (lk === 'set-cookie') { this._cookies = [sv] } else { this._map.set(lk, sv) } }`,
        `  append(k, v) { const [lk, sv] = assertValidHeader(k, v); if (lk === 'set-cookie') { this._cookies.push(sv) } else { const prev = this._map.get(lk); this._map.set(lk, prev === undefined ? sv : prev + ', ' + sv) } }`,
        `  get(k) { const lk = String(k).toLowerCase(); if (lk === 'set-cookie') return this._cookies.length ? this._cookies.join(', ') : null; const v = this._map.get(lk); return v === undefined ? null : v }`,
        `  getSetCookie() { return this._cookies.slice() }`,
        `  has(k) { const lk = String(k).toLowerCase(); return lk === 'set-cookie' ? this._cookies.length > 0 : this._map.has(lk) }`,
        `  delete(k) { const lk = String(k).toLowerCase(); if (lk === 'set-cookie') this._cookies = []; else this._map.delete(lk) }`,
        `  *entries() { for (const pair of this._map.entries()) yield pair; for (let i = 0; i < this._cookies.length; i++) yield ['set-cookie', this._cookies[i]] }`,
        `  *keys() { for (const [k] of this.entries()) yield k }`,
        `  *values() { for (const [, v] of this.entries()) yield v }`,
        `  forEach(cb, thisArg) { for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this) }`,
        `  [Symbol.iterator]() { return this.entries() }`,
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
        `  constructor(raw) { this._raw = raw; this._map = null; this._cookies = null }`,
        `  _parse() {`,
        `    if (this._map !== null) return this._map`,
        `    const m = new Map()`,
        `    const cookies = []`,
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
        `            if (k === 'set-cookie') cookies.push(v)`,
        `            const prev = m.get(k)`,
        `            m.set(k, prev === undefined ? v : prev + ', ' + v)`,
        `          }`,
        `        }`,
        `        pos = end + 2`,
        `      }`,
        `    }`,
        `    this._map = m; this._cookies = cookies; return m`,
        `  }`,
        `  get(k) { const v = this._parse().get(String(k).toLowerCase()); return v === undefined ? null : v }`,
        `  getSetCookie() { this._parse(); return this._cookies.slice() }`,
        `  has(k) { return this._parse().has(String(k).toLowerCase()) }`,
        `  entries() { return this._parse().entries() }`,
        `  keys() { return this._parse().keys() }`,
        `  values() { return this._parse().values() }`,
        `  forEach(cb, thisArg) { for (const [k, v] of this._parse().entries()) cb.call(thisArg, v, k, this) }`,
        `  [Symbol.iterator]() { return this._parse().entries() }`,
        `}`,
        `function hasUnsafeDotSegment(pathname) {`,
        `  const low = pathname.toLowerCase()`,
        `  if (low.includes('%2e') || low.includes('%2f') || low.includes('%5c') || low.includes('\\\\')) return true`,
        `  const segs = pathname.split('/')`,
        `  for (let i = 0; i < segs.length; i++) { if (segs[i] === '.' || segs[i] === '..') return true }`,
        `  return false`,
        `}`,
        `function applyErrorHeaders(err, resHeaders) {`,
        `  const eh = err?.headers`,
        `  if (!eh) return`,
        `  if (typeof eh.entries === 'function') {`,
        `    for (const [k, v] of eh.entries()) { try { if (k.toLowerCase() === 'set-cookie') resHeaders.append(k, v); else resHeaders.set(k, v) } catch {} }`,
        `  } else if (typeof eh === 'object') {`,
        `    for (const [k, v] of Object.entries(eh)) { try { if (v !== undefined) resHeaders.set(k, String(v)) } catch {} }`,
        `  }`,
        `}`,
        `function formatFastError(err, resHeaders) {`,
        `  const explicitStatus = typeof err?.status === 'number' ? err.status : (typeof err?.statusCode === 'number' ? err.statusCode : null)`,
        `  const status = explicitStatus || 500`,
        `  const statusText = err?.statusText || err?.statusMessage || ''`,
        `  applyErrorHeaders(err, resHeaders)`,
        `  const isInternal = status >= 500 && !explicitStatus && !IS_DEV`,
        `  const message = isInternal ? 'Internal Server Error' : (err?.message || statusText || 'Internal Server Error')`,
        `  const payload = { error: true, status, statusText, message }`,
        `  if (!isInternal && err?.data !== undefined) payload.data = err.data`,
        `  return { kind: 'fast', status, headers: resHeaders.toRaw('application/json;charset=utf-8'), body: JSON.stringify(payload) }`,
        `}`,
        `function finishFastResult(result, resHeaders, res) {`,
        `  if (result instanceof Error) return formatFastError(result, resHeaders)`,
        `  if (result instanceof Response) {`,
        `    const merged = new Headers(result.headers)`,
        `    for (const [k, v] of resHeaders.entries()) {`,
        `      if (k === 'set-cookie') merged.append(k, v)`,
        `      else if (!merged.has(k)) merged.set(k, v)`,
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
        `  if (result instanceof ArrayBuffer) {`,
        `    return { kind: 'fast', status, headers: resHeaders.toRaw('application/octet-stream'), body: new Uint8Array(result) }`,
        `  }`,
        `  if (ArrayBuffer.isView(result)) {`,
        `    return { kind: 'fast', status, headers: resHeaders.toRaw('application/octet-stream'), body: new Uint8Array(result.buffer, result.byteOffset, result.byteLength) }`,
        `  }`,
        `  if (typeof Blob !== 'undefined' && result instanceof Blob) {`,
        `    const ct = result.type || 'application/octet-stream'`,
        `    return result.arrayBuffer().then((ab) => ({ kind: 'fast', status, headers: resHeaders.toRaw(ct), body: new Uint8Array(ab) }))`,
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
        `    if (hasUnsafeDotSegment(pathname)) {`,
        `      return { kind: 'fast', status: 400, headers: 'content-type: text/plain; charset=utf-8\\r\\n', body: 'Bad Request' }`,
        `    }`,
        `    let route = findServerHandler(method, pathname)`,
        `    if (!route && method === 'HEAD') route = findServerHandler('GET', pathname)`,
        `    if (!route || !route.data || !route.data.handlers || route.data.handlers.length === 0) return undefined`,
        `    const reqHeaders = new LazyReqHeaders(rawHeaders)`,
        `    // Keep LazyReqHeaders truly lazy on bodyless GET/HEAD requests!`,
        `    if (method !== 'GET' && method !== 'HEAD') {`,
        `      const ct = reqHeaders.get('content-type')`,
        `      if (ct && (ct.toLowerCase().includes('multipart/form-data') || ct.toLowerCase().includes('application/x-www-form-urlencoded'))) {`,
        `        return undefined`,
        `      }`,
        `    }`,
        `    const resHeaders = new FastHeaders()`,
        `    let cachedFullUrl = null`,
        `    let parsedUrl = null`,
        `    let realWebReq = null`,
        `    const getFullUrl = () => {`,
        `      if (cachedFullUrl !== null) return cachedFullUrl`,
        `      const host = reqHeaders.get('host') || 'localhost'`,
        `      const proto = (reqHeaders.get('x-forwarded-proto') || 'http').split(',')[0].trim() || 'http'`,
        `      cachedFullUrl = proto + '://' + host + target`,
        `      return cachedFullUrl`,
        `    }`,
        `    const getRealReq = () => {`,
        `      if (realWebReq !== null) return realWebReq`,
        `      const h = new Headers()`,
        `      for (const [k, v] of reqHeaders.entries()) { try { h.append(k, v) } catch {} }`,
        `      realWebReq = method === 'GET' || method === 'HEAD'`,
        `        ? new Request(getFullUrl(), { method, headers: h })`,
        `        : new Request(getFullUrl(), { method, headers: h, body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined })`,
        `      return realWebReq`,
        `    }`,
        `    const event = {`,
        `      req: {`,
        `        method,`,
        `        get url() { return getFullUrl() },`,
        `        headers: reqHeaders,`,
        `        text: () => Promise.resolve(bodyBuf ? bodyBuf.toString('utf8') : ''),`,
        `        json: () => Promise.resolve(JSON.parse(bodyBuf ? bodyBuf.toString('utf8') : '')),`,
        `        bytes: () => Promise.resolve(bodyBuf ? new Uint8Array(bodyBuf) : new Uint8Array(0)),`,
        `        arrayBuffer: () => Promise.resolve(bodyBuf ? bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength) : new ArrayBuffer(0)),`,
        `        formData: () => getRealReq().formData(),`,
        `        blob: () => getRealReq().blob(),`,
        `        clone: () => getRealReq().clone(),`,
        `        get body() { return getRealReq().body },`,
        `        get signal() { return getRealReq().signal },`,
        `      },`,
        `      get url() { return parsedUrl || (parsedUrl = new URL(getFullUrl())) },`,
        `      set url(v) { parsedUrl = v },`,
        `      res: { headers: resHeaders, status: 200, statusText: '' },`,
        `      context: { params: route.params || {} },`,
        `    }`,
        `    const nitroHooks = useNitroApp().hooks`,
        `    const hasReqHook = Boolean(nitroHooks._hooks?.request?.length)`,
        `    const hasBeforeResHook = Boolean(nitroHooks._hooks?.beforeResponse?.length)`,
        `    const hasAfterResHook = Boolean(nitroHooks._hooks?.afterResponse?.length)`,
        `    const finalize = (out) => {`,
        `      if (out && typeof out.then === 'function') {`,
        `        return out.then((resolved) => {`,
        `          if (hasAfterResHook) Promise.resolve(nitroHooks.callHook('afterResponse', event, resolved)).catch(() => {})`,
        `          return resolved`,
        `        }, (err) => {`,
        `          useNitroApp().captureError(err, { event })`,
        `          const formatted = formatFastError(err, resHeaders)`,
        `          if (hasAfterResHook) Promise.resolve(nitroHooks.callHook('afterResponse', event, formatted)).catch(() => {})`,
        `          return formatted`,
        `        })`,
        `      }`,
        `      if (hasAfterResHook) Promise.resolve(nitroHooks.callHook('afterResponse', event, out)).catch(() => {})`,
        `      return out`,
        `    }`,
        `    const finishBox = async (val) => {`,
        `      const responseBox = { body: val }`,
        `      if (hasBeforeResHook) await nitroHooks.callHook('beforeResponse', event, responseBox)`,
        `      return finalize(await finishFastResult(responseBox.body, resHeaders, event.res))`,
        `    }`,
        `    const runAsync = async (mwIdx, mwPromise, needsReqHook) => {`,
        `      try {`,
        `        if (needsReqHook) await nitroHooks.callHook('request', event)`,
        `        if (mwPromise !== undefined) {`,
        `          const out = await mwPromise`,
        `          if (out !== undefined) return await finishBox(out)`,
        `        }`,
        `        for (let i = mwIdx; i < middlewares.length; i++) {`,
        `          const out = await middlewares[i](event)`,
        `          if (out !== undefined) return await finishBox(out)`,
        `        }`,
        `        const result = await route.data.handlers[0](event)`,
        `        return await finishBox(result)`,
        `      } catch (err) {`,
        `        useNitroApp().captureError(err, { event })`,
        `        return finalize(formatFastError(err, resHeaders))`,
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
        `          (err) => { useNitroApp().captureError(err, { event }); return finalize(formatFastError(err, resHeaders)) },`,
        `        )`,
        `      }`,
        `      return finalize(finishFastResult(result, resHeaders, event.res))`,
        `    } catch (err) {`,
        `      useNitroApp().captureError(err, { event })`,
        `      return finalize(formatFastError(err, resHeaders))`,
        `    }`,
        `  }`,
        `}`,
        `function fastResultToWebResponse(fast) {`,
        `  if (fast.kind === 'web') return fast.response`,
        `  const pairs = []`,
        `  if (fast.headers) {`,
        `    const lines = fast.headers.split('\\r\\n')`,
        `    for (let i = 0; i < lines.length; i++) {`,
        `      const line = lines[i]`,
        `      const c = line.indexOf(':')`,
        `      if (c > 0) pairs.push([line.slice(0, c).trim(), line.slice(c + 1).trim()])`,
        `    }`,
        `  }`,
        `  return new Response(fast.body === '' ? null : fast.body, { status: fast.status, headers: pairs })`,
        `}`,
        `export function createBloodFastLocal(fastDispatchFn, matchRulesFn, baseURL) {`,
        `  const normBase = baseURL && baseURL !== '/' ? (baseURL.endsWith('/') ? baseURL.slice(0, -1) : baseURL) : ''`,
        `  return function bloodFastLocal(method, target, initHeaders) {`,
        `    if (!_runtimeReady) return undefined`,
        `    const qIdx = target.indexOf('?')`,
        `    const pathname = qIdx === -1 ? target : target.slice(0, qIdx)`,
        `    if (normBase && pathname !== normBase && !pathname.startsWith(normBase + '/')) return undefined`,
        `    const rules = matchRulesFn ? matchRulesFn(pathname, method) : null`,
        `    if (rules && (rules.redirect || rules.proxy || rules.headers || rules.cors)) return undefined`,
        `    const strippedPath = !normBase ? pathname : (pathname === normBase ? '/' : pathname.slice(normBase.length))`,
        `    const strippedTarget = strippedPath === pathname ? target : (qIdx === -1 ? strippedPath : strippedPath + target.slice(qIdx))`,
        `    let rawHdrs = ''`,
        `    if (initHeaders) {`,
        `      if (typeof initHeaders.entries === 'function') {`,
        `        for (const [k, v] of initHeaders.entries()) rawHdrs += k + ': ' + v + '\\r\\n'`,
        `      } else if (Array.isArray(initHeaders)) {`,
        `        for (let i = 0; i < initHeaders.length; i++) {`,
        `          const p = initHeaders[i]`,
        `          if (p) rawHdrs += p[0] + ': ' + p[1] + '\\r\\n'`,
        `        }`,
        `      } else if (typeof initHeaders === 'object') {`,
        `        for (const k in initHeaders) {`,
        `          const v = initHeaders[k]`,
        `          if (v !== undefined) rawHdrs += k + ': ' + v + '\\r\\n'`,
        `        }`,
        `      }`,
        `    }`,
        `    const fastOut = fastDispatchFn(method, strippedTarget, rawHdrs, null)`,
        `    if (fastOut === undefined) return undefined`,
        `    if (typeof fastOut?.then === 'function') return fastOut.then(fastResultToWebResponse)`,
        `    return fastResultToWebResponse(fastOut)`,
        `  }`,
        `}`,
        `function serializeReqHeadersRaw(headers) {`,
        `  if (!headers) return ''`,
        `  let out = ''`,
        `  for (const [k, v] of headers.entries()) out += k + ': ' + v + '\\r\\n'`,
        `  return out`,
        `}`,
        `export async function runWithMiddlewares(baseFetch, request, context, fastDispatchFn, matchRulesFn, baseURL) {`,
        `  if (!_runtimeReady) await initBloodRuntime()`,
        `  // Direct in-process fast path for internal SSR localFetch (e.g. useFetch('/api/ping'))`,
        `  if (fastDispatchFn && (request.method === 'GET' || request.method === 'HEAD') && !request.signal?.aborted) {`,
        `    const rawUrl = request.url`,
        `    const pathStart = rawUrl.indexOf('/', rawUrl.indexOf('://') + 3)`,
        `    const target = pathStart === -1 ? '/' : rawUrl.slice(pathStart)`,
        `    const qIdx = target.indexOf('?')`,
        `    const pathname = qIdx === -1 ? target : target.slice(0, qIdx)`,
        `    const normBase = baseURL && baseURL !== '/' ? (baseURL.endsWith('/') ? baseURL.slice(0, -1) : baseURL) : ''`,
        `    if (!normBase || pathname === normBase || pathname.startsWith(normBase + '/')) {`,
        `      const strippedPath = !normBase ? pathname : (pathname === normBase ? '/' : pathname.slice(normBase.length))`,
        `      const rules = matchRulesFn ? matchRulesFn(pathname, request.method) : null`,
        `      if (!rules || (!rules.redirect && !rules.proxy && !rules.headers && !rules.cors)) {`,
        `        const strippedTarget = strippedPath === pathname ? target : (qIdx === -1 ? strippedPath : strippedPath + target.slice(qIdx))`,
        `        const rawHdrs = serializeReqHeadersRaw(request.headers)`,
        `        const fastOut = fastDispatchFn(request.method, strippedTarget, rawHdrs, null)`,
        `        if (fastOut !== undefined) {`,
        `          const resolved = typeof fastOut?.then === 'function' ? await fastOut : fastOut`,
        `          return fastResultToWebResponse(resolved)`,
        `        }`,
        `      }`,
        `    }`,
        `  }`,
        `  const nitroHooks = useNitroApp().hooks`,
        `  const resHeaders = new FastHeaders()`,
        `  const event = {`,
        `    req: request,`,
        `    url: new URL(request.url),`,
        `    res: { headers: resHeaders, status: undefined, statusText: undefined },`,
        `    context: context ? { ...context } : {},`,
        `  }`,
        `  try {`,
        `    if (nitroHooks._hooks?.request?.length) await nitroHooks.callHook('request', event)`,
        `    for (const mw of middlewares) {`,
        `      const out = await mw(event)`,
        `      if (out !== undefined) {`,
        `        const fast = await finishFastResult(out, resHeaders, event.res)`,
        `        const webRes = fastResultToWebResponse(fast)`,
        `        if (nitroHooks._hooks?.afterResponse?.length) Promise.resolve(nitroHooks.callHook('afterResponse', event, webRes)).catch(() => {})`,
        `        return webRes`,
        `      }`,
        `    }`,
        `  } catch (err) {`,
        `    useNitroApp().captureError(err, { event })`,
        `    const webErr = fastResultToWebResponse(formatFastError(err, resHeaders))`,
        `    if (nitroHooks._hooks?.afterResponse?.length) Promise.resolve(nitroHooks.callHook('afterResponse', event, webErr)).catch(() => {})`,
        `    return webErr`,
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
      // Cache the loaded app fetch handler once per worker in virtual vite-server/fetch.mjs
      if (
        (id.includes('vite-server/fetch.mjs') || id.includes('vite-server%2Ffetch.mjs')) &&
        code.includes('createAppFetch(')
      ) {
        const next = code.replace(
          /createAppFetch\(\(\) => (import\(.+\))\)/,
          'createAppFetch((() => { let _p; return () => (_p ??= $1.catch((e) => { _p = undefined; throw e })) })())',
        )
        if (next !== code) return { code: next, map: null }
      }
      // Fast in-process localFetch path in @nuxt/vite-server/dist/runtime/fetch.mjs
      if (
        id.includes('vite-server/dist/runtime/fetch.mjs') &&
        code.includes('function createAppFetch(loadFetch) {')
      ) {
        const next = code.replace(
          /function createAppFetch\(loadFetch\) \{[\s\S]*?return globalThis\.fetch\(resource, init\);\n\t\};\n\}/,
          `function createAppFetch(loadFetch) {
	let _resolvedFetch = null;
	return (resource, init, parent) => {
		if (typeof resource === "string" && resource[0] === "/") {
			const signal = init?.signal;
			if (!signal && _resolvedFetch && _resolvedFetch.__bloodFastLocal) {
				const rawMethod = init?.method;
				const method = rawMethod ? normalizeMethod(rawMethod) : "GET";
				if ((method === "GET" || method === "HEAD") && !init?.body) {
					const fast = _resolvedFetch.__bloodFastLocal(method, resource, init?.headers);
					if (fast !== undefined) {
						const redirectMode = init?.redirect ?? "follow";
						const handleRedirect = (res) => {
							if (!REDIRECT_STATUSES.has(res.status) || redirectMode === "manual") return res;
							const loc = res.headers.get("location");
							if (loc === null) return res;
							if (redirectMode === "error") throw new TypeError("Fetch redirect is not allowed");
							const target = new URL(loc, \`\${LOCAL_ORIGIN}\${resource}\`);
							if (target.origin !== LOCAL_ORIGIN) return globalThis.fetch(target, { ...init, method });
							return fetchFollowingRedirects(_resolvedFetch, \`\${target.pathname}\${target.search}\`, init, isInProcessParent(parent) ? parent.context : parent);
						};
						if (typeof fast?.then === "function") return fast.then(handleRedirect);
						if (!REDIRECT_STATUSES.has(fast.status) || redirectMode === "manual") return Promise.resolve(fast);
						return Promise.resolve().then(() => handleRedirect(fast));
					}
				}
			}
			const context = isInProcessParent(parent) ? parent.context : parent;
			return new Promise((resolve, reject) => {
				const abort = () => reject(signal?.reason);
				if (signal?.aborted) {
					abort();
					return;
				}
				signal?.addEventListener("abort", abort, { once: true });
				(_resolvedFetch ? Promise.resolve(_resolvedFetch) : loadFetch().then((f) => (_resolvedFetch = f))).then((fetch) => {
					signal?.throwIfAborted();
					return fetchFollowingRedirects(fetch, resource, init, context);
				}).then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
			});
		}
		return globalThis.fetch(resource, init);
	};
}`,
        )
        if (next !== code) return { code: next, map: null }
      }
      if (!id.includes('server-handler.mjs')) return
      const mCreateFetch =
        /export const fetch = createFetchHandler\(([^,\n]+),\s*([^,\n]+),\s*([^,\n]+),\s*findServerHandler\)/.exec(
          code,
        )
      const anchor3 = 'export default { fetch }'
      if (!mCreateFetch || !code.includes(anchor3)) {
        throw new Error(
          `[bloodlet] Incompatible @nuxt/vite-server server-handler.mjs layout (${id}): expected "export const fetch = createFetchHandler(...)" and "${anchor3}".`,
        )
      }
      const [fullCreateFetch, rendererExpr, matchRulesExpr, baseUrlExpr] = mCreateFetch
      let replaced = code.replace(
        /const renderer = createNuxtRenderer\((createRendererOptions\([^\n]+\))\)/,
        'const renderer = createNuxtRenderer(_bloodMemoRendererOpts($1))',
      )
      replaced = replaced
        .replace(
          fullCreateFetch,
          [
            `const _bloodMatchRules = _bloodMemoRules(${matchRulesExpr})`,
            `const _bloodBaseFetch = createFetchHandler(${rendererExpr}, _bloodMatchRules, ${baseUrlExpr}, findServerHandler)`,
          ].join('\n'),
        )
        .replace(
          anchor3,
          [
            'const _bloodFast = _bloodCreateFast(findServerHandler)',
            `export const fetch = (request, context) => _bloodRunMw(_bloodBaseFetch, request, context, _bloodFast, _bloodMatchRules, ${baseUrlExpr})`,
            'fetch.__bloodDispatch = _bloodFast',
            `fetch.__bloodFastLocal = _bloodCreateFastLocal(_bloodFast, _bloodMatchRules, ${baseUrlExpr})`,
            'fetch.__bloodWsResolve = _bloodCreateWs(findServerHandler)',
            'fetch.__bloodInit = _bloodInit',
            'fetch.__bloodShutdown = _bloodShutdown',
            'export default { fetch }',
          ].join('\n'),
        )
      return {
        code: [
          `import { runWithMiddlewares as _bloodRunMw, createBloodFastDispatch as _bloodCreateFast, createBloodFastLocal as _bloodCreateFastLocal, createBloodWsResolver as _bloodCreateWs, initBloodRuntime as _bloodInit, shutdownBloodRuntime as _bloodShutdown, memoizeRendererOpts as _bloodMemoRendererOpts, memoizeRouteRules as _bloodMemoRules } from ${JSON.stringify(VIRTUAL_RUNTIME_ID)}`,
          replaced,
        ].join('\n'),
        map: null,
      }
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
      writeFile(workerEntry, buildWorkerScript(nuxt.options.app.baseURL || '/'), 'utf8'),
      writeFile(startEntry, buildStandaloneStartScript(), 'utf8'),
    ])
    await chmod(startEntry, 0o755)

    const [rawPublicFiles, allServerFiles] = await Promise.all([
      listRelativeFiles(publicDir),
      listRelativeFiles(primaryServerDir),
    ])

    const publicFiles = rawPublicFiles.filter((f) => !f.endsWith('.br'))
    await precompressPublicBrotli(publicDir, publicFiles)

    if (nativeBloodRoutes.length > 0) {
      await compileNativeBloodBinary({
        bloodPkgDir: BLOOD_PKG_DIR,
        stagingDir: resolve(nuxt.options.buildDir, 'bloodlet-native-build'),
        outBinary: bundledBinary,
        routes: nativeBloodRoutes,
      })
      await chmod(bundledBinary, 0o755)
    } else {
      const configuredBin = process.env.BLOODLET_SERVER_BIN || process.env.BLOOD_SERVER_BIN
      const sourceBin =
        configuredBin && existsSync(configuredBin)
          ? configuredBin
          : existsSync(DEFAULT_BLOOD_BIN)
            ? DEFAULT_BLOOD_BIN
            : null
      if (!sourceBin) {
        throw new Error(
          `[bloodlet] Native bloodlet binary not found (checked BLOODLET_SERVER_BIN and ${DEFAULT_BLOOD_BIN}). ` +
            `Build it with \`pnpm build:blood\` or set \`BLOODLET_SERVER_BIN\`.`,
        )
      }
      await copyFile(sourceBin, bundledBinary)
      await chmod(bundledBinary, 0o755)
    }

    // Relocatable manifest: all paths are relative to `<outputDir>/blood/manifest.json`!
    const manifest = {
      schemaVersion: 2,
      engine: 'bloodlet',
      baseURL: nuxt.options.app.baseURL || '/',
      ssr: nuxt.options.ssr !== false,
      publicDir: '../public',
      ssrEntry: '../server/index.mjs',
      workerEntry: '../server/worker.mjs',
      startEntry: '../server/start.mjs',
      bloodBinary: '../server/bloodlet',
      nodeBin: 'node',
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
