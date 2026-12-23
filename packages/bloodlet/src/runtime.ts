import { createHash } from 'node:crypto'
import { createHooks, type Hookable } from 'hookable'
import { createStorage, prefixStorage, type Storage, type StorageValue } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import fsLiteDriver from 'unstorage/drivers/fs-lite'
import { createError, defineHandler, useServerHooks } from 'nuxt/server'

// ---------------------------------------------------------------------------
// Storage (unstorage — Nitro `useStorage` / `useKV` parity)
// ---------------------------------------------------------------------------

export interface BloodStorageMount {
  base: string
  driver: 'memory' | 'fs' | 'fs-lite' | 'assets'
  dir?: string
  assets?: Record<string, string>
}

let _rootStorage: Storage | undefined

function createAssetsDriver(files: Record<string, string>) {
  const norm = (k: string) => k.replace(/^:+/, '').replace(/:/g, '/')
  return {
    name: 'bloodlet-assets',
    hasItem(key: string) {
      return Object.prototype.hasOwnProperty.call(files, norm(key))
    },
    getItem(key: string) {
      const k = norm(key)
      if (!Object.prototype.hasOwnProperty.call(files, k)) return null
      return Buffer.from(files[k], 'base64').toString('utf8')
    },
    getItemRaw(key: string) {
      const k = norm(key)
      if (!Object.prototype.hasOwnProperty.call(files, k)) return null
      return Buffer.from(files[k], 'base64')
    },
    getKeys(base = '') {
      const prefix = base ? norm(base) + '/' : ''
      return Object.keys(files)
        .filter((k) => !prefix || k.startsWith(prefix))
        .map((k) => k.replace(/\//g, ':'))
    },
  }
}

export function initBloodStorage(mounts: BloodStorageMount[] = []): Storage {
  if (!_rootStorage) {
    _rootStorage = createStorage({ driver: memoryDriver() })
  }
  for (const m of mounts) {
    if (m.driver === 'assets' && m.assets) {
      _rootStorage.mount(m.base, createAssetsDriver(m.assets) as any)
    } else if ((m.driver === 'fs' || m.driver === 'fs-lite') && m.dir) {
      _rootStorage.mount(m.base, fsLiteDriver({ base: m.dir, atomic: true }))
    } else {
      _rootStorage.mount(m.base, memoryDriver())
    }
  }
  return _rootStorage
}

export function useStorage<T extends StorageValue = StorageValue>(base = ''): Storage<T> {
  const storage = _rootStorage ?? (_rootStorage = createStorage({ driver: memoryDriver() }))
  return (base ? prefixStorage(storage, base) : storage) as unknown as Storage<T>
}

export const useKV = useStorage

// ---------------------------------------------------------------------------
// Nitro App & Lifecycle Hooks (`useNitroApp`, `useNitroHooks`, `definePlugin`)
// ---------------------------------------------------------------------------

export interface BloodNitroApp {
  hooks: Hookable
  captureError: (error: unknown, context?: Record<string, unknown>) => void
  ready: Promise<void>
  _pluginsLoaded: boolean
}

let _nitroApp: BloodNitroApp | undefined

export function useNitroApp(): BloodNitroApp {
  if (!_nitroApp) {
    const hooks = createHooks()
    let resolveReady!: () => void
    const ready = new Promise<void>((r) => {
      resolveReady = r
    })
    _nitroApp = {
      hooks,
      captureError(error, context) {
        Promise.resolve(hooks.callHook('error', error, context ?? {})).catch(() => {})
      },
      ready,
      _pluginsLoaded: false,
    }
    ;(globalThis as any).__bloodResolveReady = resolveReady
  }
  return _nitroApp
}

export function useNitroHooks(): Hookable {
  return useNitroApp().hooks
}

export function definePlugin<T extends (nitroApp: BloodNitroApp) => void | Promise<void>>(plugin: T): T {
  return plugin
}

export const defineNitroPlugin = definePlugin

export function bridgeBloodServerHooks(targetHooks?: any): void {
  const app = useNitroApp()
  try {
    const serverHooks = targetHooks || useServerHooks()
    if (serverHooks && typeof serverHooks.hook === 'function') {
      serverHooks.hook('render:html', async (html: any, context: any) => {
        await app.hooks.callHook('render:html', html, context)
      })
      serverHooks.hook('render:response', async (response: any, context: any) => {
        await app.hooks.callHook('render:response', response, context)
      })
    }
  } catch {
    // Non-SSR or outside Nuxt hook context
  }
}

export async function initBloodPlugins(plugins: Array<(app: BloodNitroApp) => void | Promise<void>>): Promise<void> {
  const app = useNitroApp()
  if (app._pluginsLoaded) return
  app._pluginsLoaded = true

  for (const plugin of plugins) {
    if (typeof plugin === 'function') {
      await plugin(app)
    }
  }
  ;(globalThis as any).__bloodResolveReady?.()
}

// ---------------------------------------------------------------------------
// Cached Functions & Handlers (`defineCachedFunction`, `defineCachedHandler`)
// ---------------------------------------------------------------------------

export interface CacheOptions {
  maxAge?: number
  swr?: boolean
  staleMaxAge?: number
  name?: string
  group?: string
  base?: string
  getKey?: (...args: any[]) => string | Promise<string>
  shouldBypassCache?: (...args: any[]) => boolean | Promise<boolean>
  varies?: string[]
  integrity?: string
}

interface StoredCacheEntry<T> {
  value: T
  expires: number
  staleUntil: number | null
  mtime: number
  integrity?: string
}

const _inflightCache = new Map<string, Promise<any>>()
let _anonFnCounter = 0

function hashCacheKey(group: string, name: string, rawKey: string): string {
  const digest = createHash('sha256').update(group).update('\0').update(name).update('\0').update(rawKey).digest('hex')
  const safeGroup = group.replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `${safeGroup}:${safeName}:${digest}`
}

function defaultFunctionKey(args: any[]): string {
  return JSON.stringify(args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) || 'default'
}

export function defineCachedFunction<T extends (...args: any[]) => any>(
  fn: T,
  opts: CacheOptions = {},
): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>> {
  const maxAge = opts.maxAge ?? 60
  const swr = opts.swr ?? true
  const staleMaxAge = opts.staleMaxAge
  const group = opts.group || 'nitro/functions'
  const name = opts.name || fn.name || `anon_${++_anonFnCounter}`
  const storageBase = opts.base || 'cache'

  return async function cachedFn(...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> {
    if (opts.shouldBypassCache && (await opts.shouldBypassCache(...args))) {
      return await fn(...args)
    }

    const storage = useStorage(storageBase)
    const rawKey = opts.getKey ? String(await opts.getKey(...args)) : defaultFunctionKey(args)
    const key = hashCacheKey(group, name, rawKey)
    const now = Date.now()
    const cached = (await storage.getItem(key)) as StoredCacheEntry<any> | null

    const refresh = () => {
      let pending = _inflightCache.get(key)
      if (!pending) {
        pending = Promise.resolve()
          .then(() => fn(...args))
          .then(async (value) => {
            const ts = Date.now()
            const expires = ts + maxAge * 1000
            const entry: StoredCacheEntry<any> = {
              value,
              expires,
              staleUntil: typeof staleMaxAge === 'number' ? expires + staleMaxAge * 1000 : null,
              mtime: ts,
              integrity: opts.integrity,
            }
            await storage.setItem(key, entry)
            return value
          })
          .finally(() => {
            _inflightCache.delete(key)
          })
        _inflightCache.set(key, pending)
      }
      return pending
    }

    if (cached && (!opts.integrity || cached.integrity === opts.integrity)) {
      if (now < cached.expires) {
        return cached.value
      }
      if (swr && (cached.staleUntil === null || cached.staleUntil === undefined || now < cached.staleUntil)) {
        refresh().catch(() => {})
        return cached.value
      }
    }

    return await refresh()
  }
}

interface CachedHandlerValue {
  body: unknown
  status: number
  headers: Array<[string, string]>
  // unstorage drivers can serialize entries as JSON. Keep bytes out of UTF-8.
  encoding?: 'base64'
}

export function defineCachedHandler<T = any>(
  handler: (event: any) => T | Promise<T>,
  opts: CacheOptions = {},
) {
  const maxAge = opts.maxAge ?? 60
  const swr = opts.swr ?? true
  const staleMaxAge = opts.staleMaxAge
  const group = opts.group || 'nitro/handlers'
  const name = opts.name || handler.name || `handler_${++_anonFnCounter}`
  const storageBase = opts.base || 'cache'

  return defineHandler(async (event: any) => {
    const method = (event.req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return await handler(event)
    }
    if (opts.shouldBypassCache && (await opts.shouldBypassCache(event))) {
      return await handler(event)
    }
    // Never serve or store shared cache entries for authenticated requests unless explicitly varied
    const variesLower = new Set((opts.varies || []).map((h) => h.toLowerCase()))
    if (
      event.req?.headers &&
      ((event.req.headers.has('authorization') && !variesLower.has('authorization')) ||
        (event.req.headers.has('cookie') && !variesLower.has('cookie')))
    ) {
      return await handler(event)
    }

    const storage = useStorage(storageBase)
    const urlPath = event.url
      ? `${event.url.pathname}${event.url.search}`
      : new URL(event.req.url).pathname + new URL(event.req.url).search
    let varySuffix = ''
    if (opts.varies && opts.varies.length > 0 && event.req?.headers) {
      varySuffix = '\0' + opts.varies.map((h) => `${h.toLowerCase()}=${event.req.headers.get(h) || ''}`).join('\0')
    }
    const rawKey = opts.getKey ? String(await opts.getKey(event)) : `${urlPath}${varySuffix}`
    const key = hashCacheKey(group, name, `v2\0${rawKey}`)
    const now = Date.now()
    const cached = (await storage.getItem(key)) as StoredCacheEntry<CachedHandlerValue> | null

    const refresh = () => {
      let pending = _inflightCache.get(key)
      if (!pending) {
        pending = Promise.resolve()
          .then(() => handler(event))
          .then(async (result) => {
            let status = event.res?.status || 200
            let body: unknown = result
            const headers: Array<[string, string]> = []
            let hasSetCookie = false
            let isPrivateOrNoStore = false

            const recordHeader = (k: string, v: string) => {
              const lk = k.toLowerCase()
              if (lk === 'set-cookie') {
                hasSetCookie = true
                return
              }
              if (lk === 'cache-control') {
                const lv = v.toLowerCase()
                if (lv.includes('private') || lv.includes('no-store')) isPrivateOrNoStore = true
              }
              headers.push([lk, v])
            }

            if (event.res?.headers) {
              for (const [k, v] of event.res.headers.entries()) {
                recordHeader(k, v)
              }
            }
            if (result instanceof Response) {
              status = result.status
              body = await result.arrayBuffer()
              result.headers.forEach((v, k) => recordHeader(k, v))
              for (const cookie of result.headers.getSetCookie()) event.res.headers.append('set-cookie', cookie)
            }

            const value: CachedHandlerValue = { body, status, headers }
            if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
              const bytes = body instanceof ArrayBuffer
                ? Buffer.from(body)
                : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
              value.encoding = 'base64'
              value.body = bytes.toString('base64')
            }
            // Only store cacheable 2xx responses without Set-Cookie or private/no-store
            if (status >= 200 && status < 300 && !hasSetCookie && !isPrivateOrNoStore) {
              const ts = Date.now()
              const expires = ts + maxAge * 1000
              const entry: StoredCacheEntry<any> = {
                value,
                expires,
                staleUntil: typeof staleMaxAge === 'number' ? expires + staleMaxAge * 1000 : null,
                mtime: ts,
                integrity: opts.integrity,
              }
              await storage.setItem(key, entry)
            }
            return value
          })
          .finally(() => {
            _inflightCache.delete(key)
          })
        _inflightCache.set(key, pending)
      }
      return pending
    }

    const applyAndReturn = (val: CachedHandlerValue) => {
      if (event.res) {
        event.res.status = val.status
        for (const [k, v] of val.headers) {
          event.res.headers.set(k, v)
        }
      }
      return val.encoding === 'base64' ? Buffer.from(val.body as string, 'base64') : val.body
    }

    if (cached && (!opts.integrity || cached.integrity === opts.integrity)) {
      if (now < cached.expires) {
        return applyAndReturn(cached.value)
      }
      if (swr && (cached.staleUntil === null || cached.staleUntil === undefined || now < cached.staleUntil)) {
        refresh().catch(() => {})
        return applyAndReturn(cached.value)
      }
    }

    const fresh = await refresh()
    return applyAndReturn(fresh)
  })
}

export const defineCachedEventHandler = defineCachedHandler

// ---------------------------------------------------------------------------
// Tasks (`defineTask`, `runTask`, scheduled cron tasks)
// ---------------------------------------------------------------------------

export interface TaskDefinition {
  meta?: { name?: string; description?: string }
  run: (event: { name: string; payload: Record<string, any>; context: Record<string, any> }) => any | Promise<any>
}

const _taskRegistry = new Map<string, () => Promise<TaskDefinition>>()
const _runningTasks = new Map<string, Promise<any>>()
let _scheduledTimers: Array<ReturnType<typeof setInterval>> = []

export function defineTask(def: TaskDefinition): TaskDefinition {
  if (typeof def.run !== 'function') {
    def.run = () => {
      throw new TypeError('Task must implement a `run` method!')
    }
  }
  return def
}

export function registerBloodTasks(entries: Record<string, () => Promise<any>>): void {
  for (const [name, loader] of Object.entries(entries)) {
    _taskRegistry.set(name, async () => {
      const mod = await loader()
      return mod.default ?? mod
    })
  }
}

export async function runTask(
  name: string,
  options: { payload?: Record<string, any>; context?: Record<string, any> } = {},
): Promise<{ result: any }> {
  const existing = _runningTasks.get(name)
  if (existing) return existing

  const loader = _taskRegistry.get(name)
  if (!loader) {
    throw createError({
      status: 404,
      message: `Task \`${name}\` is not available!`,
    })
  }

  const taskEvent = {
    name,
    payload: options.payload ?? {},
    context: options.context ?? {},
  }

  const running = loader().then((task) => {
    if (!task || typeof task.run !== 'function') {
      throw createError({ status: 501, message: `Task \`${name}\` is not implemented!` })
    }
    return task.run(taskEvent)
  })

  _runningTasks.set(name, running)
  try {
    return await running
  } finally {
    _runningTasks.delete(name)
  }
}

const CRON_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
}

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
}

function parseCronToken(token: string, names?: Record<string, number>, isDow = false): number {
  const up = token.toUpperCase()
  if (names && Object.prototype.hasOwnProperty.call(names, up)) {
    return names[up]
  }
  const n = Number(up)
  if (!Number.isInteger(n)) return Number.NaN
  return isDow && n === 7 ? 0 : n
}

export function cronFieldMatches(
  field: string,
  value: number,
  min: number,
  max: number,
  names?: Record<string, number>,
  isDow = false,
): boolean {
  if (field === '*') return true
  for (const rawPart of field.split(',')) {
    const [rangeStr, stepStr] = rawPart.trim().split('/')
    const step = stepStr !== undefined ? Number(stepStr) : 1
    if (!Number.isInteger(step) || step <= 0) continue

    if (rangeStr === '*') {
      if (value >= min && value <= max && (value - min) % step === 0) return true
      continue
    }
    if (rangeStr.includes('-')) {
      const [loRaw, hiRaw] = rangeStr.split('-')
      const lo = parseCronToken(loRaw, names, isDow)
      const hi = parseCronToken(hiRaw, names, isDow)
      if (Number.isNaN(lo) || Number.isNaN(hi)) continue
      if (lo <= hi) {
        if (value >= lo && value <= hi && (value - lo) % step === 0) return true
      } else {
        // Wrap-around range like FRI-MON
        if (value >= lo && value <= max && (value - lo) % step === 0) return true
        if (value >= min && value <= hi && (value + (max - min + 1) - lo) % step === 0) return true
      }
      continue
    }
    const single = parseCronToken(rangeStr, names, isDow)
    if (Number.isNaN(single)) continue
    if (stepStr !== undefined) {
      // Standard cron `5/15` means starting at 5 every 15 up to max
      if (value >= single && value <= max && (value - single) % step === 0) return true
    } else if (value === single) {
      return true
    }
  }
  return false
}

export function cronMatchesDate(expr: string, d: Date): boolean {
  const trimmed = expr.trim()
  const expanded = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed
  const parts = expanded.split(/\s+/)
  if (parts.length !== 5) return false

  const minOk = cronFieldMatches(parts[0], d.getMinutes(), 0, 59)
  const hourOk = cronFieldMatches(parts[1], d.getHours(), 0, 23)
  const monOk = cronFieldMatches(parts[3], d.getMonth() + 1, 1, 12, MONTH_NAMES)
  if (!minOk || !hourOk || !monOk) return false

  const domWild = parts[2] === '*'
  const dowWild = parts[4] === '*'
  const domOk = cronFieldMatches(parts[2], d.getDate(), 1, 31)
  const dowOk = cronFieldMatches(parts[4], d.getDay(), 0, 6, DOW_NAMES, true)

  // Standard Vixie cron: if BOTH DOM and DOW are restricted, match if EITHER matches
  if (!domWild && !dowWild) return domOk || dowOk
  return domOk && dowOk
}

export function startBloodScheduledTasks(scheduled: Record<string, string | string[]>): () => void {
  const entries = Object.entries(scheduled || {})
  if (entries.length === 0 || process.env.TEST) return () => {}
  // In multi-worker pools, only worker 0 runs scheduled cron tasks so jobs never fire N times
  if (process.env.BLOODLET_WORKER_ID && process.env.BLOODLET_WORKER_ID !== '0') {
    return () => {}
  }

  let lastMinute = -1
  const timer = setInterval(() => {
    const now = new Date()
    const minuteKey = Math.floor(now.getTime() / 60_000)
    if (minuteKey === lastMinute) return
    lastMinute = minuteKey

    for (const [cron, taskNames] of entries) {
      if (!cronMatchesDate(cron, now)) continue
      const names = Array.isArray(taskNames) ? taskNames : [taskNames]
      for (const name of names) {
        runTask(name, { payload: { scheduledTime: now.getTime() } }).catch((err) => {
          console.error(`[bloodlet] scheduled task "${name}" failed:`, err)
        })
      }
    }
  }, 15_000)
  timer.unref()
  _scheduledTimers.push(timer)

  return () => {
    clearInterval(timer)
    _scheduledTimers = _scheduledTimers.filter((t) => t !== timer)
  }
}

// ---------------------------------------------------------------------------
// WebSockets (`defineWebSocketHandler` — Nitro/crossws compatible)
// ---------------------------------------------------------------------------

export interface WebSocketPeer {
  id: string
  request: Request
  url: string
  send: (data: string | Uint8Array) => void
  close: (code?: number) => void
  terminate: () => void
}

export interface WebSocketMessage {
  type: 'text' | 'binary'
  text: () => string
  json: () => any
  uint8Array: () => Uint8Array
  rawData: Uint8Array
  toString: () => string
}

export interface WebSocketHooks {
  upgrade?: (request: Request) => void | Response | Promise<void | Response>
  open?: (peer: WebSocketPeer) => void | Promise<void>
  message?: (peer: WebSocketPeer, message: WebSocketMessage) => void | Promise<void>
  close?: (peer: WebSocketPeer, details: { code?: number }) => void | Promise<void>
  error?: (peer: WebSocketPeer, error: unknown) => void | Promise<void>
}

export function defineWebSocketHandler(hooks: WebSocketHooks) {
  const handler: any = defineHandler(() => {
    return new Response('Upgrade Required', { status: 426 })
  })
  handler.__bloodWsHandler = hooks
  return handler
}

export function html(body: string, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers)
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/html; charset=utf-8')
  }
  return new Response(body, { ...init, headers })
}
