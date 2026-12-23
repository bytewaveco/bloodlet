import http from 'node:http'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

const BASE_URL = process.env.GYM_BASE_URL || 'http://127.0.0.1:3000'
const BUILDER = process.env.GYM_BUILDER || 'unknown'

async function req(path: string, init?: RequestInit) {
  return fetch(`${BASE_URL}${path}`, {
    redirect: 'manual',
    ...init,
  })
}

function rawGet(path: string, headers: Record<string, string> = {}): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}> {
  const base = new URL(BASE_URL)
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: base.hostname,
        port: Number(base.port || 80),
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    r.on('error', reject)
    r.end()
  })
}

describe(`Nuxt 5 Server Conformance [${BUILDER}]`, () => {
  describe('1. SSR & Hydration', () => {
    it('renders home SSR HTML with useHead, useState, and public runtimeConfig', async () => {
      const res = await req('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/html')
      const html = await res.text()
      expect(html).toContain('Nuxt 5 Gym Home')
      expect(html).toContain('<title>Gym Home | Nuxt 5</title>')
      expect(html).toContain('nuxt5-gym')
      expect(html).toContain('ssr-hydrated')
    })

    it('renders dynamic SSR route /items/[id]', async () => {
      const res = await req('/items/42')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('Item 42')
    })

    it('renders async <Suspense> component on /streaming', async () => {
      const res = await req('/streaming')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('Streaming SSR Test')
      expect(html).toContain('async-chunk-resolved')
    })
  })

  describe('2. SSR localFetch', () => {
    it('hydrates useFetch("/api/ping") during SSR on /', async () => {
      const res = await req('/')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain(`pong:${BUILDER}`)
    })

    it('hydrates dynamic useFetch("/api/items/42") during SSR', async () => {
      const res = await req('/items/42')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('42:widget-42')
    })
  })

  describe('3. Concurrency & Request Isolation', () => {
    it('isolates request headers across 10 concurrent SSR requests with async delay', async () => {
      const users = Array.from({ length: 10 }, (_, i) => `user-${i}`)
      const responses = await Promise.all(
        users.map(async (user) => {
          const res = await req('/isolation', {
            headers: { 'x-gym-user': user },
          })
          const html = await res.text()
          return { user, status: res.status, html }
        }),
      )

      for (const { user, status, html } of responses) {
        expect(status).toBe(200)
        expect(html).toContain(`data-test="iso-before">${user}</p>`)
        expect(html).toContain(`data-test="iso-after">${user}</p>`)
      }
    })
  })

  describe('4. Server API Routes (nuxt/server)', () => {
    it('serves GET /api/ping as JSON', async () => {
      const res = await req('/api/ping')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json).toEqual({ ok: true, engine: BUILDER })
    })

    it('parses JSON body, query params, and request headers on POST /api/echo', async () => {
      const res = await req('/api/echo?foo=bar&n=7', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gym-echo': 'hello-header',
        },
        body: JSON.stringify({ nested: { value: 123 } }),
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json).toEqual({
        method: 'POST',
        query: { foo: 'bar', n: '7' },
        body: { nested: { value: 123 } },
        customHeader: 'hello-header',
      })
    })

    it('handles dynamic API params and 404 createError on /api/items/[id]', async () => {
      const okRes = await req('/api/items/99')
      expect(okRes.status).toBe(200)
      expect(await okRes.json()).toEqual({ id: '99', name: 'widget-99' })

      const missingRes = await req('/api/items/missing')
      expect(missingRes.status).toBe(404)
    })

    it('reads incoming cookies and emits Set-Cookie on /api/cookies', async () => {
      const res = await req('/api/cookies', {
        headers: { cookie: 'gym_in=chocolate-chip' },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ incoming: 'chocolate-chip' })
      const setCookie = res.headers.get('set-cookie') || ''
      expect(setCookie).toContain('gym_out=baked')
      expect(setCookie.toLowerCase()).toContain('httponly')
    })

    it('streams chunked Web ReadableStream responses on /api/stream', async () => {
      const res = await req('/api/stream')
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toBe('chunk-1\nchunk-2\nchunk-3\n')
    })

    it('applies runtime NUXT_* env overrides to private runtimeConfig on /api/config', async () => {
      const res = await req('/api/config')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.appName).toBe('nuxt5-gym')
      expect(json.secret).toBe('override-secret')
    })
  })

  describe('5. Server Middleware', () => {
    it('runs server/middleware on API routes', async () => {
      const res = await req('/api/ping')
      expect(res.headers.get('x-gym-middleware')).toBe('active')
    })

    it('runs server/middleware on SSR pages', async () => {
      const res = await req('/')
      expect(res.headers.get('x-gym-middleware')).toBe('active')
    })
  })

  describe('6. Route Rules', () => {
    it('applies redirect route rule on /old-redirect', async () => {
      const res = await req('/old-redirect')
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/items/redirected')
    })

    it('applies wildcard /** redirect with query preservation on /legacy/**', async () => {
      const res = await req('/legacy/42?ref=old')
      expect(res.status).toBe(301)
      expect(res.headers.get('location')).toBe('/items/42?ref=old')
    })

    it('applies custom headers route rule on /with-headers', async () => {
      const res = await req('/with-headers')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-gym-rule')).toBe('applied')
      expect(res.headers.get('x-frame-options')).toBe('DENY')
    })

    it('applies CORS headers route rule on /api/cors-test', async () => {
      const res = await req('/api/cors-test', {
        headers: { origin: 'https://example.com' },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBeTruthy()
    })

    it('serves client-only SPA shell for ssr: false route /spa-only', async () => {
      const res = await req('/spa-only')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).not.toContain('SPA Only Page')
    })

    it('caches responses with swr route rule on /api/cached', async () => {
      const first = await (await req('/api/cached')).json()
      const second = await (await req('/api/cached')).json()
      expect(second.hits).toBe(first.hits)
      expect(second.generatedAt).toBe(first.generatedAt)
    })

    it('revalidates stale swr entries in background on /api/swr-short', async () => {
      const r1 = await (await req('/api/swr-short')).json()
      expect(r1.version).toBeGreaterThanOrEqual(1)
      await new Promise((r) => setTimeout(r, 1150))
      const r2 = await (await req('/api/swr-short')).json()
      // Serves stale value immediately while refreshing in background
      expect(r2.version).toBe(r1.version)
      await new Promise((r) => setTimeout(r, 150))
      const r3 = await (await req('/api/swr-short')).json()
      expect(r3.version).toBeGreaterThan(r1.version)
    })

    it('proxies /proxy/** to upstream HTTP server', async () => {
      const res = await req('/proxy/hello/world?k=9', {
        headers: { 'x-proxy-check': 'from-gym' },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-upstream-hit')).toBe('true')
      const json = await res.json()
      expect(json.proxied).toBe(true)
      expect(json.url).toBe('/hello/world?k=9')
      expect(json.customHeader).toBe('from-gym')
    })

    it('serves prerendered route /prerendered', async () => {
      const res = await req('/prerendered')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('Prerendered Gym Page')
      expect(html).toContain('prerendered-static-page')
    })
  })

  describe('7. Static Assets & HTTP Hardening', () => {
    it('serves public/hello.txt directly', async () => {
      const res = await req('/hello.txt')
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text.trim()).toBe('hello from nuxt 5 gym static asset')
    })

    it('serves hashed /_nuxt/* client asset referenced by SSR HTML', async () => {
      const html = await (await req('/')).text()
      const match = html.match(/\/_nuxt\/[^"'<> ]+\.js/)
      expect(match?.[0]).toBeTruthy()
      const assetRes = await req(match![0])
      expect(assetRes.status).toBe(200)
      expect(assetRes.headers.get('content-type') || '').toMatch(/javascript|ecmascript/)
    })

    it('supports ETag and If-None-Match 304 on static assets', async () => {
      const first = await req('/hello.txt')
      expect(first.status).toBe(200)
      const etag = first.headers.get('etag')
      expect(etag).toBeTruthy()

      const second = await req('/hello.txt', {
        headers: { 'if-none-match': etag! },
      })
      expect(second.status).toBe(304)
    })

    it('supports byte Range 206 and unsatisfiable 416 on static assets', async () => {
      const partial = await rawGet('/hello.txt', { range: 'bytes=0-4' })
      expect(partial.status).toBe(206)
      expect(partial.body.toString('utf8')).toBe('hello')
      expect(String(partial.headers['content-range'] || '')).toMatch(/^bytes 0-4\//)

      const oob = await rawGet('/hello.txt', { range: 'bytes=9999-10000' })
      expect(oob.status).toBe(416)
    })

    it('compresses compressible assets and responses with gzip when requested', async () => {
      const html = await (await req('/')).text()
      const match = html.match(/\/_nuxt\/[^"'<> ]+\.js/)
      expect(match?.[0]).toBeTruthy()

      const staticGz = await rawGet(match![0], { 'accept-encoding': 'gzip' })
      expect(staticGz.status).toBe(200)
      if (staticGz.headers['content-encoding'] === 'gzip') {
        const plain = gunzipSync(staticGz.body).toString('utf8')
        expect(plain.length).toBeGreaterThan(0)
      } else {
        // Nitro doesn't always auto-gzip small dev/node assets unless compressPublicAssets is set;
        // verify Blood compresses dynamic JSON cleanly while both return valid payloads.
        expect(staticGz.body.length).toBeGreaterThan(0)
      }

      const dynGz = await rawGet('/api/large-json', { 'accept-encoding': 'gzip' })
      expect(dynGz.status).toBe(200)
      const rawText = dynGz.headers['content-encoding'] === 'gzip'
        ? gunzipSync(dynGz.body).toString('utf8')
        : dynGz.body.toString('utf8')
      const parsed = JSON.parse(rawText)
      expect(parsed.ok).toBe(true)
      expect(parsed.items.length).toBe(40)
      if (BUILDER === 'blood') {
        expect(dynGz.headers['content-encoding']).toBe('gzip')
      }
    })
  })

  describe('8. Storage & Server Assets', () => {
    it('reads and writes values with useStorage("data")', async () => {
      const postRes = await req('/api/storage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'gym-item', value: { count: 42 } }),
      })
      expect(postRes.status).toBe(200)

      const getRes = await req('/api/storage?key=gym-item')
      expect(getRes.status).toBe(200)
      expect(await getRes.json()).toEqual({
        key: 'gym-item',
        value: { count: 42 },
      })
    })

    it('serves bundled server/assets/* via useStorage("assets:server")', async () => {
      const res = await req('/api/asset-test')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        asset: 'hello from server/assets/greeting.txt',
      })
    })
  })

  describe('9. Nitro Caching Primitives', () => {
    it('caches function results with defineCachedFunction', async () => {
      const a1 = await (await req('/api/cached-fn?topic=alpha')).json()
      const a2 = await (await req('/api/cached-fn?topic=alpha')).json()
      const b1 = await (await req('/api/cached-fn?topic=beta')).json()
      expect(a2.calls).toBe(a1.calls)
      expect(a2.ts).toBe(a1.ts)
      expect(b1.calls).toBeGreaterThan(a1.calls)
    })

    it('caches endpoint output with defineCachedHandler', async () => {
      const r1 = await (await req('/api/cached-handler')).json()
      const r2 = await (await req('/api/cached-handler')).json()
      expect(r2.handlerHits).toBe(r1.handlerHits)
      expect(r2.ts).toBe(r1.ts)
    })
  })

  describe('10. Server Plugins & Tasks', () => {
    it('runs server/plugins at startup and populates storage', async () => {
      const res = await req('/api/plugin-status')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ booted: 'yes' })
    })

    it('runs server/plugins render:html hook on SSR pages', async () => {
      const res = await req('/')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('<meta name="x-gym-plugin" content="loaded">')
    })

    it('executes server/tasks via runTask("gym:ping")', async () => {
      const res = await req('/api/task-run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg: 'blood-task-ok' }),
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json).toEqual({
        result: {
          pong: true,
          echo: 'blood-task-ok',
        },
      })
    })
  })

  describe('11. WebSockets', () => {
    it('upgrades RFC 6455 WebSocket on /ws/echo and exchanges messages', async () => {
      const wsUrl = BASE_URL.replace(/^http:/, 'ws:') + '/ws/echo'
      const received: string[] = []

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl)
        const timer = setTimeout(() => {
          ws.close()
          reject(new Error(`WebSocket timeout; received=${JSON.stringify(received)}`))
        }, 5000)

        ws.addEventListener('message', (ev) => {
          const text = String(ev.data)
          received.push(text)
          if (text === 'welcome') {
            ws.send('ping-ws')
          } else if (text === 'echo:ping-ws') {
            clearTimeout(timer)
            ws.close()
            resolve()
          }
        })
        ws.addEventListener('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })

      expect(received).toEqual(['welcome', 'echo:ping-ws'])
    })
  })

  describe('12. Ecosystem & Large-File Hardening', () => {
    it('auto-imports server/utils/* and reads useAppConfig(event) on /api/utils-test', async () => {
      const res = await req('/api/utils-test?name=NitroBlood')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        tag: 'gym:nitroblood',
        theme: 'crimson',
      })
    })

    it('parses multipart/form-data file uploads on POST /api/upload', async () => {
      const form = new FormData()
      form.append('label', 'avatar-upload')
      form.append('file', new Blob(['bloodlet-multipart-payload-ok'], { type: 'text/plain' }), 'note.txt')

      const res = await req('/api/upload', {
        method: 'POST',
        body: form,
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        label: 'avatar-upload',
        filename: 'note.txt',
        size: 'bloodlet-multipart-payload-ok'.length,
        preview: 'bloodlet-multipart-payload-ok',
      })
    })

    it('serves pre-compressed Brotli (br) on static assets when requested', async () => {
      const html = await (await req('/')).text()
      const match = html.match(/\/_nuxt\/[^"'<> ]+\.js/)
      expect(match?.[0]).toBeTruthy()

      const res = await rawGet(match![0], { 'accept-encoding': 'br, gzip' })
      expect(res.status).toBe(200)
      if (res.headers['content-encoding'] === 'br') {
        const plain = brotliDecompressSync(res.body).toString('utf8')
        expect(plain.length).toBeGreaterThan(0)
      } else {
        expect(res.body.length).toBeGreaterThan(0)
      }
      if (BUILDER === 'blood') {
        expect(res.headers['content-encoding']).toBe('br')
      }
    })

    it('streams >1 MiB static file (/large-asset.bin) and supports Range 206', async () => {
      const expectedTotal = 1_572_864
      const full = await rawGet('/large-asset.bin')
      expect(full.status).toBe(200)
      expect(full.body.length).toBe(expectedTotal)
      expect(full.body.subarray(0, 28).toString('utf8')).toBe('BLOODLET-LARGE-STREAM-ASSET-')

      const partial = await rawGet('/large-asset.bin', { range: 'bytes=1048576-1048607' })
      expect(partial.status).toBe(206)
      expect(partial.body.length).toBe(32)
      expect(String(partial.headers['content-range'] || '')).toBe(`bytes 1048576-1048607/${expectedTotal}`)
      expect(partial.body.toString('utf8')).toBe('BLOODLET-LARGE-STREAM-ASSET-0123')
    })
  })

  describe.runIf(BUILDER === 'blood')('13. Bloodlet Native Features', () => {
    it('preserves native helper names in literals and isolates same-named helpers', async () => {
      const res = await req('/api/native-label')
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('https://example.com/NativeRequest/label')
    })

    it('preserves cached binary Response bytes, status and headers on miss and hit', async () => {
      const first = await req('/api/cached-binary')
      const second = await req('/api/cached-binary')
      for (const res of [first, second]) {
        expect(res.status).toBe(201)
        expect(res.headers.get('content-type')).toBe('application/octet-stream')
        expect(res.headers.get('x-handler-call')).toBe('1')
        expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0, 255, 128, 65])
      }
    })

    it('serves compiled native .blood endpoint GET /api/native-ping', async () => {
      const res = await req('/api/native-ping')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        engine: 'bloodlet-native',
      })
    })

    it('serves dynamic native .blood endpoint GET /api/native-items/[id] with custom headers', async () => {
      const res = await req('/api/native-items/77')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-bloodlet-native')).toBe('1')
      expect(await res.json()).toEqual({
        id: '77',
        native: true,
      })
    })

    it('exposes Prometheus metrics on /_bloodlet/metrics when enabled', async () => {
      const res = await req('/_bloodlet/metrics')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type') || '').toContain('text/plain')
      const body = await res.text()
      expect(body).toContain('bloodlet_requests_total')
      expect(body).toContain('bloodlet_native_hits_total')
      expect(body).toContain('bloodlet_worker_restarts_total')
      expect(body).toContain('bloodlet_workers 1')
    })
  })

  describe('14. Adversarial Security & Edge-Case Hardening', () => {
    it('blocks HTTP response splitting (CRLF injection in headers)', async () => {
      const res = await req('/api/error-test?kind=crlf')
      expect(res.status).toBe(500)
      expect(res.headers.get('set-cookie') || '').not.toContain('pwned=1')
    })

    it('rejects dot-segment path traversal (/api/items/..) with 400', async () => {
      const r1 = await rawGet('/api/items/..')
      expect(r1.status).toBe(400)
      if (BUILDER === 'blood') {
        const r2 = await rawGet('/api/items/%2e%2e')
        expect(r2.status).toBe(400)
      }
    })

    it('returns Uint8Array, ArrayBuffer, and Blob binary responses intact', async () => {
      for (const kind of ['uint8', 'arraybuffer', 'blob']) {
        const res = await req(`/api/binary-test?kind=${kind}`)
        expect(res.status).toBe(200)
        const text = Buffer.from(await res.arrayBuffer()).toString('utf8')
        expect(text).toBe('BLOOD')
      }
    })

    it('masks unexpected 500 error details and preserves explicit 401 error headers', async () => {
      const leakRes = await req('/api/error-test?kind=leak')
      expect(leakRes.status).toBe(500)
      const leakBody = await leakRes.text()
      expect(leakBody).not.toContain('hunter2')

      const authRes = await req('/api/error-test?kind=auth')
      expect(authRes.status).toBe(401)
      expect(authRes.headers.get('www-authenticate')).toBe('Bearer realm="gym"')

      const asyncErrRes = await req('/api/error-test?kind=async-err')
      expect(asyncErrRes.status).toBe(404)
    })

    it('supports useSession().update() with Set-Cookie', async () => {
      const res = await req('/api/session-test', { method: 'POST' })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ user: 'alice' })
      expect(res.headers.get('set-cookie') || '').toContain('gym_sess=')
    })

    it('isolates anonymous cached functions, Unicode keys, and Set-Cookie SWR responses', async () => {
      const u1 = await (await req('/api/cache-iso?which=user&id=1')).json()
      const p1 = await (await req('/api/cache-iso?which=post&id=1')).json()
      expect(u1.kind).toBe('user')
      expect(p1.kind).toBe('post')

      const c1 = await (await req('/api/cache-iso?which=user&id=%E6%9D%8E')).json()
      const c2 = await (await req('/api/cache-iso?which=user&id=%E5%BC%A0')).json()
      expect(c1.id).toBe('李')
      expect(c2.id).toBe('张')
      expect(c1.rand).not.toBe(c2.rand)

      // SWR route returning Set-Cookie must NOT replay request 1's session cookie to request 2!
      const r1 = await req('/api/swr-cookie')
      expect(r1.status).toBe(200)
      const j1 = await r1.json()
      expect(j1.id).toMatch(/^secret-\d+$/)

      const r2 = await req('/api/swr-cookie')
      expect(r2.status).toBe(200)
      expect(r2.headers.get('set-cookie') || '').not.toContain(`sid=${j1.id}`)
    })

    it('proxies gzipped upstream responses cleanly without double-encoding errors', async () => {
      const res = await req('/proxy/gzip', {
        headers: { 'accept-encoding': 'gzip' },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ gzipped: true, ok: true })
    })

    it('enforces WebSocket upgrade() rejection and survives sync throws in message hooks', async () => {
      // 1. Missing token -> upgrade() rejects with 401
      const rejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(BASE_URL.replace(/^http:/, 'ws:') + '/ws/guarded')
        const t = setTimeout(() => { ws.close(); resolve(false) }, 3000)
        ws.addEventListener('open', () => { clearTimeout(t); ws.close(); resolve(false) })
        ws.addEventListener('error', () => { clearTimeout(t); resolve(true) })
        ws.addEventListener('close', () => { clearTimeout(t); resolve(true) })
      })
      expect(rejected).toBe(true)

      // 2. Valid token -> sending invalid JSON must NOT crash the worker!
      const reply = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(BASE_URL.replace(/^http:/, 'ws:') + '/ws/guarded?token=ok')
        const t = setTimeout(() => { ws.close(); reject(new Error('ws timeout')) }, 4000)
        ws.addEventListener('open', () => {
          ws.send('not-valid-json')
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send('{"ok":1}')
          }, 120)
        })
        ws.addEventListener('message', (ev) => {
          const text = String(ev.data)
          if (text.startsWith('{')) {
            clearTimeout(t)
            ws.close()
            resolve(text)
          }
        })
        ws.addEventListener('error', (err) => { clearTimeout(t); reject(err) })
      })
      expect(JSON.parse(reply)).toEqual({ echoed: { ok: 1 } })
    })

    it('cancels streaming ReadableStream on client disconnect (SSE)', async () => {
      const before = await (await req('/api/sse-cancel?status=1')).json()
      const ac = new AbortController()
      const res = await fetch(`${BASE_URL}/api/sse-cancel`, { signal: ac.signal })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const first = await reader.read()
      expect(Buffer.from(first.value!).toString('utf8')).toContain('data: start')
      ac.abort()
      await reader.cancel().catch(() => {})

      let afterCount = before.cancelCount
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 50))
        const after = await (await req('/api/sse-cancel?status=1')).json()
        afterCount = after.cancelCount
        if (afterCount > before.cancelCount) break
      }
      expect(afterCount).toBeGreaterThan(before.cancelCount)
    })

    it('preserves real Host header in event.url and rejects unsupported TRACE method', async () => {
      const res = await req('/api/proxy-check', {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.host).toContain('127.0.0.1:')
      if (BUILDER === 'blood') {
        // Default BLOODLET_TRUST_PROXY=0 strips untrusted X-Forwarded-For!
        expect(json.xff).toBeNull()
      }

      if (BUILDER === 'blood') {
        const traceStatus = await new Promise<number>((resolve, reject) => {
          const url = new URL('/api/ping', BASE_URL)
          const r = http.request(
            { host: url.hostname, port: Number(url.port), path: '/api/ping', method: 'TRACE' },
            (resp) => {
              resp.resume()
              resp.on('end', () => resolve(resp.statusCode ?? 0))
            },
          )
          r.on('error', reject)
          r.end()
        })
        expect(traceStatus).toBe(405)
      }
    })
  })
})
