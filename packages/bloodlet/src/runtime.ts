import { createHooks, type Hookable } from 'hookable'
import { createStorage, prefixStorage, type Storage } from 'unstorage'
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
const _assetMaps = new Map<string, Record<string, string>>()

function createAssetsDriver(files: Record<string, string>) {
  const norm = (k: string) => k.replace(/^:+/, '').replace(/:/g, '/')
  return {
    name: 'blood-assets',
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
      _assetMaps.set(m.base, m.assets)
      _rootStorage.mount(m.base, createAssetsDriver(m.assets) as any)
    } else if ((m.driver === 'fs' || m.driver === 'fs-lite') && m.dir) {
      _rootStorage.mount(m.base, fsLiteDriver({ base: m.dir }))
    } else {
      _rootStorage.mount(m.base, memoryDriver())
    }
  }
  return _rootStorage
}

export function useStorage<T = any>(base = ''): Storage<T> {
  const storage = _rootStorage ?? (_rootStorage = createStorage({ driver: memoryDriver() }))
  return (base ? prefixStorage(storage, base) : storage) as Storage<T>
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
  mtime: number
  integrity?: string
}

const _inflightCache = new Map<string, Promise<any>>()

function defaultFunctionKey(name: string, args: any[]): string {
  const serialized = args
    .map((a) => {
      if (a === null || a === undefined) return String(a)
      if (typeof a === 'object') {
        try { return JSON.stringify(a) } catch { return '[obj]' }
      }
      return String(a)
    })
    .join(':')
  return `${name}:${serialized || 'default'}`
}

export function defineCachedFunction<T extends (...args: any[]) => any>(
  fn: T,
  opts: CacheOptions = {},
): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>> {
  const maxAge = opts.maxAge ?? 60
  const swr = opts.swr ?? true
  const group = opts.group || 'nitro/functions'
  const name = opts.name || fn.name || 'cached'
  const storageBase = opts.base || 'cache'

  return async function cachedFn(...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> {
    if (opts.shouldBypassCache && (await opts.shouldBypassCache(...args))) {
      return await fn(...args)
    }

    const storage = useStorage(storageBase)
    const rawKey = opts.getKey ? await opts.getKey(...args) : defaultFunctionKey(name, args)
    const key = `${group}:${name}:${rawKey}`.replace(/[^a-zA-Z0-9:_-]/g, '_')
    const now = Date.now()
    const cached = (await storage.getItem(key)) as StoredCacheEntry<any> | null

    const refresh = () => {
      let pending = _inflightCache.get(key)
      if (!pending) {
        pending = Promise.resolve()
          .then(() => fn(...args))
          .then(async (value) => {
            const entry: StoredCacheEntry<any> = {
              value,
              expires: Date.now() + maxAge * 1000,
              mtime: Date.now(),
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
      if (swr) {
        refresh().catch(() => {})
        return cached.value
      }
    }

    return await refresh()
  }
}

export function defineCachedHandler<T = any>(
  handler: (event: any) => T | Promise<T>,
  opts: CacheOptions = {},
) {
  const maxAge = opts.maxAge ?? 60
  const swr = opts.swr ?? true
  const group = opts.group || 'nitro/handlers'
  const name = opts.name || handler.name || 'handler'
  const storageBase = opts.base || 'cache'

  return defineHandler(async (event: any) => {
    const method = (event.req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return await handler(event)
    }
    if (opts.shouldBypassCache && (await opts.shouldBypassCache(event))) {
      return await handler(event)
    }

    const storage = useStorage(storageBase)
    const urlPath = event.url
      ? `${event.url.pathname}${event.url.search}`
      : new URL(event.req.url).pathname + new URL(event.req.url).search
    let varySuffix = ''
    if (opts.varies && opts.varies.length > 0 && event.req?.headers) {
      varySuffix = ':' + opts.varies.map((h) => `${h}=${event.req.headers.get(h) || ''}`).join('&')
    }
    const rawKey = opts.getKey ? await opts.getKey(event) : `${urlPath}${varySuffix}`
    const key = `${group}:${name}:${rawKey}`.replace(/[^a-zA-Z0-9:_-]/g, '_')
    const now = Date.now()
    const cached = (await storage.getItem(key)) as StoredCacheEntry<{
      body: any
      status: number
      headers: Array<[string, string]>
    }> | null

    const refresh = () => {
      let pending = _inflightCache.get(key)
      if (!pending) {
        pending = Promise.resolve()
          .then(() => handler(event))
          .then(async (result) => {
            let status = event.res?.status || 200
            let body: any = result
            const headers: Array<[string, string]> = []
            if (result instanceof Response) {
              status = result.status
              body = await result.text()
              result.headers.forEach((v, k) => headers.push([k, v]))
            }
            const entry: StoredCacheEntry<any> = {
              value: { body, status, headers },
              expires: Date.now() + maxAge * 1000,
              mtime: Date.now(),
              integrity: opts.integrity,
            }
            await storage.setItem(key, entry)
            return entry.value
          })
          .finally(() => {
            _inflightCache.delete(key)
          })
        _inflightCache.set(key, pending)
      }
      return pending
    }

    const applyAndReturn = (val: { body: any; status: number; headers: Array<[string, string]> }) => {
      if (event.res) {
        event.res.status = val.status
        for (const [k, v] of val.headers) {
          event.res.headers.set(k, v)
        }
      }
      return val.body
    }

    if (cached && (!opts.integrity || cached.integrity === opts.integrity)) {
      if (now < cached.expires) {
        return applyAndReturn(cached.value)
      }
      if (swr) {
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

function cronFieldMatches(field: string, value: number): boolean {
  if (field === '*') return true
  for (const part of field.split(',')) {
    if (part.startsWith('*/')) {
      const step = Number(part.slice(2))
      if (step > 0 && value % step === 0) return true
    } else if (part.includes('-')) {
      const [lo, hi] = part.split('-').map(Number)
      if (value >= lo && value <= hi) return true
    } else if (Number(part) === value) {
      return true
    }
  }
  return false
}

function cronMatchesDate(expr: string, d: Date): boolean {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return false
  return (
    cronFieldMatches(parts[0], d.getMinutes()) &&
    cronFieldMatches(parts[1], d.getHours()) &&
    cronFieldMatches(parts[2], d.getDate()) &&
    cronFieldMatches(parts[3], d.getMonth() + 1) &&
    cronFieldMatches(parts[4], d.getDay())
  )
}

export function startBloodScheduledTasks(scheduled: Record<string, string | string[]>): () => void {
  const entries = Object.entries(scheduled || {})
  if (entries.length === 0 || process.env.TEST) return () => {}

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
}

export interface WebSocketMessage {
  text: () => string
  rawData: Uint8Array
  toString: () => string
}

export interface WebSocketHooks {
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
