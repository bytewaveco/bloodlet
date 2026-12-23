export function buildWorkerScript(baseURL = '/'): string {
  const normalizedBase =
    baseURL && baseURL !== '/'
      ? '/' + baseURL.replace(/^\/+/, '').replace(/\/+$/, '')
      : ''

  return `import { existsSync } from 'node:fs'
import net from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOCK_PATH = process.argv[2]
const WORKER_ID = Number.parseInt(process.argv[3] || '0', 10) || 0
if (!SOCK_PATH) {
  process.stderr.write('bloodlet-worker: missing Unix socket path argument\\n')
  process.exit(1)
}
process.env.BLOODLET_WORKER_ID = String(WORKER_ID)

// ---------------------------------------------------------------------------
// Fast Buffered Response shim (installed before importing server/index.mjs)
// Avoids Undici Web Response + ReadableStream allocations for buffered bodies
// while preserving 100% Web Response compatibility (instanceof, headers, etc.)
// ---------------------------------------------------------------------------
const NativeResponse = globalThis.Response
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

function isFastBody(body) {
  return (
    body === null ||
    body === undefined ||
    typeof body === 'string' ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer
  )
}

class BloodletResponse {
  constructor(body, init) {
    if (!isFastBody(body)) {
      return new NativeResponse(body, init)
    }
    const status = init?.status ?? 200
    if (status < 100 || status > 599 || (NULL_BODY_STATUSES.has(status) && body !== null && body !== undefined)) {
      return new NativeResponse(body, init)
    }
    this.__bloodFast = true
    this._body = body ?? null
    this._status = status
    this._statusText = init?.statusText ?? ''
    this._initHeaders = init?.headers
    this._headers = null
    this._native = null
    this._bodyUsed = false
  }

  static [Symbol.hasInstance](val) {
    if (!val || typeof val !== 'object') return false
    return Boolean(val.__bloodFast) || val instanceof NativeResponse
  }

  static json(data, init) {
    const body = JSON.stringify(data)
    if (body === undefined) throw new TypeError('Value is not JSON serializable')
    let headers
    if (!init?.headers) {
      headers = { 'content-type': 'application/json' }
    } else {
      headers = new Headers(init.headers)
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    }
    return new BloodletResponse(body, init ? { ...init, headers } : { headers })
  }

  static redirect(url, status = 302) {
    return new BloodletResponse(null, { status, headers: { location: String(url) } })
  }

  static error() {
    return NativeResponse.error()
  }

  get status() {
    return this._native ? this._native.status : this._status
  }

  get statusText() {
    return this._native ? this._native.statusText : this._statusText
  }

  get ok() {
    const s = this.status
    return s >= 200 && s < 300
  }

  get type() {
    return this._native ? this._native.type : 'default'
  }

  get url() {
    return this._native ? this._native.url : ''
  }

  get redirected() {
    return this._native ? this._native.redirected : false
  }

  get bodyUsed() {
    return this._native ? this._native.bodyUsed : this._bodyUsed
  }

  get headers() {
    if (this._native) return this._native.headers
    if (!this._headers) {
      this._headers = new Headers(this._initHeaders)
      if (typeof this._body === 'string' && !this._headers.has('content-type')) {
        this._headers.set('content-type', 'text/plain;charset=UTF-8')
      }
      this._initHeaders = undefined
    }
    return this._headers
  }

  _toNative() {
    if (!this._native) {
      const h = this._headers ?? this._initHeaders
      this._native = new NativeResponse(this._body, {
        status: this._status,
        statusText: this._statusText,
        headers: h,
      })
      this._body = undefined
      this._headers = undefined
      this._initHeaders = undefined
    }
    return this._native
  }

  get body() {
    return this._toNative().body
  }

  async text() {
    if (this._native) return this._native.text()
    this._bodyUsed = true
    const b = this._body
    if (b === null || b === undefined) return ''
    if (typeof b === 'string') return b
    if (b instanceof Uint8Array) return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8')
    if (b instanceof ArrayBuffer) return Buffer.from(b).toString('utf8')
    return this._toNative().text()
  }

  async json() {
    return JSON.parse(await this.text())
  }

  async arrayBuffer() {
    if (this._native) return this._native.arrayBuffer()
    this._bodyUsed = true
    const b = this._body
    if (b === null || b === undefined) return new ArrayBuffer(0)
    if (typeof b === 'string') {
      const buf = Buffer.from(b, 'utf8')
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    }
    if (b instanceof Uint8Array) {
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
    }
    if (b instanceof ArrayBuffer) return b.slice(0)
    return this._toNative().arrayBuffer()
  }

  async bytes() {
    if (this._native) return this._native.bytes()
    this._bodyUsed = true
    const b = this._body
    if (b === null || b === undefined) return new Uint8Array(0)
    if (typeof b === 'string') return new Uint8Array(Buffer.from(b, 'utf8'))
    if (b instanceof Uint8Array) return b
    if (b instanceof ArrayBuffer) return new Uint8Array(b)
    return this._toNative().bytes()
  }

  blob() {
    return this._toNative().blob()
  }

  formData() {
    return this._toNative().formData()
  }

  clone() {
    if (this._native) return this._native.clone()
    const h = this._headers ? new Headers(this._headers) : this._initHeaders
    return new BloodletResponse(this._body, {
      status: this._status,
      statusText: this._statusText,
      headers: h,
    })
  }
}

Object.setPrototypeOf(BloodletResponse, NativeResponse)
Object.setPrototypeOf(BloodletResponse.prototype, NativeResponse.prototype)
globalThis.Response = BloodletResponse

const BASE_URL = ${JSON.stringify(normalizedBase)}
const _dir = dirname(fileURLToPath(import.meta.url))
const _indexPath = resolve(_dir, 'index.mjs')
const appFetch = existsSync(_indexPath)
  ? (await import('./index.mjs')).fetch
  : () => new Response('Not Found', { status: 404 })

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
const fastDispatch = appFetch.__bloodDispatch
const wsResolve = appFetch.__bloodWsResolve
const initRuntime = appFetch.__bloodInit
const shutdownRuntime = appFetch.__bloodShutdown

if (typeof initRuntime === 'function') {
  await initRuntime()
}

const socket = net.createConnection(SOCK_PATH)
const wsPeers = new Map()
const activeStreams = new Map()
const cancelledQueued = new Set()
let inFlight = 0
let shuttingDown = false
let drainWaiters = []

socket.on('drain', () => {
  const waiters = drainWaiters
  drainWaiters = []
  for (let i = 0; i < waiters.length; i++) waiters[i]()
})

function waitSocketDrain() {
  if (socket.destroyed || !socket.writable) return Promise.resolve()
  return new Promise((res) => {
    drainWaiters.push(res)
  })
}

function sendHello(workerId) {
  const frame = Buffer.allocUnsafe(5)
  frame[0] = 0
  frame.writeUInt32LE(workerId >>> 0, 1)
  socket.write(frame)
}

socket.on('connect', () => {
  sendHello(WORKER_ID)
})

function writeFullFrame(reqId, status, rawHeaders, bodyVal) {
  const hdrLen = rawHeaders ? Buffer.byteLength(rawHeaders, 'utf8') : 0
  let bodyLen = 0
  let bodyIsStr = false
  let bodyBytes = null

  if (bodyVal !== null && bodyVal !== undefined) {
    if (typeof bodyVal === 'string') {
      bodyIsStr = true
      bodyLen = Buffer.byteLength(bodyVal, 'utf8')
    } else if (bodyVal instanceof Uint8Array) {
      bodyBytes = bodyVal
      bodyLen = bodyVal.byteLength
    } else if (bodyVal instanceof ArrayBuffer) {
      bodyBytes = new Uint8Array(bodyVal)
      bodyLen = bodyBytes.byteLength
    }
  }

  // For large bodies (> 64 KiB), write header + body separately to avoid allocating a huge copy
  if (bodyBytes && bodyLen > 65536) {
    const head = Buffer.allocUnsafe(15 + hdrLen)
    head[0] = 1
    head.writeUInt32LE(reqId >>> 0, 1)
    head.writeUInt16LE(status & 0xffff, 5)
    head.writeUInt32LE(hdrLen >>> 0, 7)
    head.writeUInt32LE(bodyLen >>> 0, 11)
    if (hdrLen > 0) head.write(rawHeaders, 15, hdrLen, 'utf8')
    socket.cork()
    socket.write(head)
    const ok = socket.write(bodyBytes)
    socket.uncork()
    return ok
  }

  const frame = Buffer.allocUnsafe(15 + hdrLen + bodyLen)
  frame[0] = 1
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt16LE(status & 0xffff, 5)
  frame.writeUInt32LE(hdrLen >>> 0, 7)
  frame.writeUInt32LE(bodyLen >>> 0, 11)
  if (hdrLen > 0) frame.write(rawHeaders, 15, hdrLen, 'utf8')
  if (bodyLen > 0) {
    if (bodyIsStr) {
      frame.write(bodyVal, 15 + hdrLen, bodyLen, 'utf8')
    } else if (bodyBytes) {
      frame.set(bodyBytes, 15 + hdrLen)
    }
  }
  return socket.write(frame)
}

function writeStreamHead(reqId, status, rawHeaders) {
  const hdrLen = rawHeaders ? Buffer.byteLength(rawHeaders, 'utf8') : 0
  const frame = Buffer.allocUnsafe(11 + hdrLen)
  frame[0] = 2
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt16LE(status & 0xffff, 5)
  frame.writeUInt32LE(hdrLen >>> 0, 7)
  if (hdrLen > 0) frame.write(rawHeaders, 11, hdrLen, 'utf8')
  return socket.write(frame)
}

function writeStreamChunk(reqId, chunk) {
  let bytes
  if (typeof chunk === 'string') {
    bytes = Buffer.from(chunk, 'utf8')
  } else if (chunk instanceof Uint8Array) {
    bytes = chunk
  } else if (chunk instanceof ArrayBuffer) {
    bytes = new Uint8Array(chunk)
  } else {
    return true
  }
  if (bytes.byteLength === 0) return true
  const frame = Buffer.allocUnsafe(9 + bytes.byteLength)
  frame[0] = 3
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt32LE(bytes.byteLength >>> 0, 5)
  frame.set(bytes, 9)
  return socket.write(frame)
}

function writeStreamEnd(reqId) {
  const frame = Buffer.allocUnsafe(5)
  frame[0] = 4
  frame.writeUInt32LE(reqId >>> 0, 1)
  return socket.write(frame)
}

function writeStreamAbort(reqId) {
  const frame = Buffer.allocUnsafe(5)
  frame[0] = 9
  frame.writeUInt32LE(reqId >>> 0, 1)
  return socket.write(frame)
}

function writeWsAccept(reqId) {
  const frame = Buffer.allocUnsafe(5)
  frame[0] = 5
  frame.writeUInt32LE(reqId >>> 0, 1)
  socket.write(frame)
}

function writeWsMsg(reqId, opcode, data) {
  let bytes
  if (typeof data === 'string') {
    bytes = Buffer.from(data, 'utf8')
  } else if (data instanceof Uint8Array) {
    bytes = data
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data)
  } else {
    bytes = Buffer.alloc(0)
  }
  const frame = Buffer.allocUnsafe(10 + bytes.byteLength)
  frame[0] = 6
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame[5] = opcode & 0xff
  frame.writeUInt32LE(bytes.byteLength >>> 0, 6)
  if (bytes.byteLength > 0) frame.set(bytes, 10)
  socket.write(frame)
}

function writeWsClose(reqId, code = 1000) {
  const frame = Buffer.allocUnsafe(7)
  frame[0] = 7
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt16LE(code & 0xffff, 5)
  socket.write(frame)
}

function writeWsReject(reqId, status = 404) {
  const frame = Buffer.allocUnsafe(7)
  frame[0] = 8
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt16LE(status & 0xffff, 5)
  socket.write(frame)
}

function serializeWebHeaders(headers, stripContentEncoding = false) {
  let out = ''
  for (const [k, v] of headers.entries()) {
    if (
      k === 'set-cookie' ||
      k === 'content-length' ||
      k === 'transfer-encoding' ||
      k === 'connection' ||
      k === 'keep-alive' ||
      (stripContentEncoding && k === 'content-encoding')
    ) {
      continue
    }
    const sv = String(v)
    if (sv.includes('\\r') || sv.includes('\\n')) continue
    out += k + ': ' + sv + '\\r\\n'
  }
  if (typeof headers.getSetCookie === 'function') {
    const cookies = headers.getSetCookie()
    for (let i = 0; i < cookies.length; i++) {
      const c = String(cookies[i])
      if (c.includes('\\r') || c.includes('\\n')) continue
      out += 'set-cookie: ' + c + '\\r\\n'
    }
  }
  return out
}

function serializeFastResponseHeaders(res, stripContentEncoding = false) {
  if (res._headers) {
    return serializeWebHeaders(res._headers, stripContentEncoding)
  }
  const initH = res._initHeaders
  if (!initH) {
    return typeof res._body === 'string' ? 'content-type: text/plain;charset=UTF-8\\r\\n' : ''
  }
  if (typeof initH.entries === 'function') {
    let out = serializeWebHeaders(initH, stripContentEncoding)
    if (typeof res._body === 'string' && !initH.has('content-type')) {
      out += 'content-type: text/plain;charset=UTF-8\\r\\n'
    }
    return out
  }
  let out = ''
  let hasCt = false
  if (Array.isArray(initH)) {
    for (let i = 0; i < initH.length; i++) {
      const pair = initH[i]
      if (!pair) continue
      const lk = String(pair[0]).toLowerCase()
      if (lk === 'content-length' || lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive' || (stripContentEncoding && lk === 'content-encoding')) continue
      if (lk === 'content-type') hasCt = true
      const sv = String(pair[1])
      if (sv.includes('\\r') || sv.includes('\\n')) continue
      out += lk + ': ' + sv + '\\r\\n'
    }
  } else {
    for (const k in initH) {
      const lk = k.toLowerCase()
      if (lk === 'content-length' || lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive' || (stripContentEncoding && lk === 'content-encoding')) continue
      if (lk === 'content-type') hasCt = true
      const val = initH[k]
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const sv = String(val[i])
          if (!sv.includes('\\r') && !sv.includes('\\n')) out += lk + ': ' + sv + '\\r\\n'
        }
      } else if (val !== undefined) {
        const sv = String(val)
        if (!sv.includes('\\r') && !sv.includes('\\n')) out += lk + ': ' + sv + '\\r\\n'
      }
    }
  }
  if (!hasCt && typeof res._body === 'string') {
    out += 'content-type: text/plain;charset=UTF-8\\r\\n'
  }
  return out
}

async function emitWebResponse(reqId, method, webRes, isProxy = false) {
  // Fast zero-stream path for buffered BloodletResponse (covers Vue SSR documents, JSON, HTML, binary!)
  if (webRes && webRes.__bloodFast && !webRes._native) {
    const rawHeaders = serializeFastResponseHeaders(webRes, isProxy)
    const body = method === 'HEAD' ? null : webRes._body
    writeFullFrame(reqId, webRes._status, rawHeaders, body)
    return
  }

  // Node fetch() transparently decompresses gzip/br/deflate bodies; strip content-encoding on proxy responses!
  const stripCe = isProxy && webRes.headers.has('content-encoding')
  const rawHeaders = serializeWebHeaders(webRes.headers, stripCe)

  if (!webRes.body || method === 'HEAD') {
    if (webRes.body) {
      try { await webRes.body.cancel() } catch {}
    }
    writeFullFrame(reqId, webRes.status, rawHeaders, null)
    return
  }

  const ct = webRes.headers.get('content-type') || ''
  const clHeader = webRes.headers.get('content-length')
  const clNum = clHeader ? Number(clHeader) : -1
  const shouldBufferSmall =
    !stripCe &&
    ((ct.startsWith('application/json') && (clNum < 0 || clNum <= 262144)) ||
      (clNum >= 0 && clNum <= 262144))

  if (shouldBufferSmall) {
    try {
      const buf = new Uint8Array(await webRes.arrayBuffer())
      writeFullFrame(reqId, webRes.status, rawHeaders, buf)
    } catch {
      writeFullFrame(reqId, 502, 'content-type: text/plain; charset=utf-8\\r\\n', 'Upstream body error')
    }
    return
  }

  const reader = webRes.body.getReader()
  const streamState = { reader, cancelled: false }
  activeStreams.set(reqId, streamState)
  const chunks = []
  let totalBytes = 0
  let headSent = false

  try {
    while (true) {
      if (streamState.cancelled) {
        if (headSent) writeStreamAbort(reqId)
        return
      }
      const readPromise = reader.read()
      const next = await Promise.race([
        readPromise.then((r) => ({ ready: true, r })),
        Promise.resolve().then(() => Promise.resolve({ ready: false })),
      ])

      if (!next.ready) {
        headSent = true
        if (!writeStreamHead(reqId, webRes.status, rawHeaders)) {
          await waitSocketDrain()
        }
        for (let i = 0; i < chunks.length; i++) {
          if (streamState.cancelled) {
            writeStreamAbort(reqId)
            return
          }
          if (!writeStreamChunk(reqId, chunks[i])) {
            await waitSocketDrain()
          }
        }
        chunks.length = 0
        let cur = await readPromise
        while (!cur.done) {
          if (streamState.cancelled) {
            writeStreamAbort(reqId)
            return
          }
          if (!writeStreamChunk(reqId, cur.value)) {
            await waitSocketDrain()
          }
          cur = await reader.read()
        }
        if (!streamState.cancelled) {
          writeStreamEnd(reqId)
        }
        return
      }

      if (next.r.done) {
        let body = null
        if (chunks.length === 1) {
          body = chunks[0]
        } else if (chunks.length > 1) {
          body = Buffer.concat(
            chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c.buffer, c.byteOffset, c.byteLength))),
            totalBytes,
          )
        }
        writeFullFrame(reqId, webRes.status, rawHeaders, body)
        return
      }

      const val = next.r.value
      if (val !== undefined && val !== null) {
        const bytes = typeof val === 'string' ? Buffer.from(val, 'utf8') : val
        if (bytes.byteLength > 0) {
          chunks.push(bytes)
          totalBytes += bytes.byteLength
          if (totalBytes > 262144) {
            headSent = true
            if (!writeStreamHead(reqId, webRes.status, rawHeaders)) {
              await waitSocketDrain()
            }
            for (let i = 0; i < chunks.length; i++) {
              if (streamState.cancelled) {
                writeStreamAbort(reqId)
                return
              }
              if (!writeStreamChunk(reqId, chunks[i])) {
                await waitSocketDrain()
              }
            }
            chunks.length = 0
            let cur = await reader.read()
            while (!cur.done) {
              if (streamState.cancelled) {
                writeStreamAbort(reqId)
                return
              }
              if (!writeStreamChunk(reqId, cur.value)) {
                await waitSocketDrain()
              }
              cur = await reader.read()
            }
            if (!streamState.cancelled) writeStreamEnd(reqId)
            return
          }
        }
      }
    }
  } catch {
    if (headSent) {
      writeStreamAbort(reqId)
    } else {
      const code = isProxy ? 502 : 500
      const msg = isProxy ? 'Bad Gateway' : 'Internal Server Error'
      writeFullFrame(reqId, code, 'content-type: text/plain; charset=utf-8\\r\\n', msg)
    }
  } finally {
    activeStreams.delete(reqId)
    try { reader.releaseLock() } catch {}
  }
}

function parseRawHeadersToWeb(rawHeaders, stripHopByHop = false) {
  const headers = new Headers()
  if (!rawHeaders) return headers
  let pos = 0
  const len = rawHeaders.length
  while (pos < len) {
    let end = rawHeaders.indexOf('\\r\\n', pos)
    if (end === -1) end = len
    if (end > pos) {
      const colon = rawHeaders.indexOf(':', pos)
      if (colon > pos && colon < end) {
        const name = rawHeaders.slice(pos, colon).trim()
        const lname = name.toLowerCase()
        if (
          stripHopByHop &&
          (lname === 'host' ||
            lname === 'connection' ||
            lname === 'content-length' ||
            lname === 'transfer-encoding' ||
            lname === 'keep-alive' ||
            lname === 'expect' ||
            lname === 'upgrade' ||
            lname === 'te' ||
            lname === 'trailer')
        ) {
          pos = end + 2
          continue
        }
        const val = rawHeaders.slice(colon + 1, end).trim()
        if (name) {
          try { headers.append(name, val) } catch {}
        }
      }
    }
    pos = end + 2
  }
  return headers
}

function onRequestStart() {
  inFlight += 1
}

function onRequestDone() {
  if (inFlight > 0) inFlight -= 1
  if (shuttingDown && inFlight === 0 && ssrHead >= ssrQueue.length) {
    finishGracefulExit(0)
  }
}

// ---------------------------------------------------------------------------
// Adaptive per-turn SSR dispatch queue
// Prevents a large coalesced AF_UNIX batch from starving async timers and
// promise continuations while keeping API fastDispatch 100% synchronous.
// ---------------------------------------------------------------------------
let ssrQueue = []
let ssrHead = 0
let ssrDrainScheduled = false

function runOneSsrRequest(reqId, method, target, rawHeaders, bodyBuf) {
  if (cancelledQueued.delete(reqId)) {
    onRequestDone()
    return
  }
  try {
    const headers = parseRawHeadersToWeb(rawHeaders)
    const host = headers.get('host') || '127.0.0.1'
    const proto = (headers.get('x-forwarded-proto') || 'http').split(',')[0].trim() || 'http'
    const url = proto + '://' + host + target
    const webReq = method === 'GET' || method === 'HEAD'
      ? new Request(url, { method, headers })
      : new Request(url, { method, headers, body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined })

    const result = appFetch(webReq)
    if (result && typeof result.then === 'function') {
      result
        .then((webRes) => emitWebResponse(reqId, method, webRes, false))
        .catch(() => {
          writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', 'Internal Server Error')
        })
        .finally(onRequestDone)
    } else {
      emitWebResponse(reqId, method, result, false)
        .catch(() => {
          writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', 'Internal Server Error')
        })
        .finally(onRequestDone)
    }
  } catch {
    writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', 'Internal Server Error')
    onRequestDone()
  }
}

function drainSsrSlice() {
  ssrDrainScheduled = false
  const pending = ssrQueue.length - ssrHead
  if (pending <= 0) {
    ssrQueue = []
    ssrHead = 0
    return
  }
  // Adaptive per-turn cap: 4 at low/medium queue depth, scales gently up to 16 at extreme bursts (c=360+)
  const cap = Math.max(4, Math.min(16, Math.ceil(pending / 8)))
  let ran = 0
  while (ran < cap && ssrHead < ssrQueue.length) {
    const item = ssrQueue[ssrHead]
    ssrQueue[ssrHead] = null
    ssrHead += 1
    runOneSsrRequest(item.reqId, item.method, item.target, item.rawHeaders, item.bodyBuf)
    ran += 1
  }
  if (ssrHead >= ssrQueue.length) {
    ssrQueue.length = 0
    ssrHead = 0
  } else {
    if (ssrHead >= 64 && ssrHead * 2 >= ssrQueue.length) {
      ssrQueue = ssrQueue.slice(ssrHead)
      ssrHead = 0
    }
    if (!ssrDrainScheduled) {
      ssrDrainScheduled = true
      setImmediate(drainSsrSlice)
    }
  }
}

function enqueueSsrRequest(reqId, method, target, rawHeaders, bodyBuf, ssrStartedThisData) {
  if (ssrHead >= ssrQueue.length && ssrStartedThisData < 4) {
    runOneSsrRequest(reqId, method, target, rawHeaders, bodyBuf)
    return true
  }
  ssrQueue.push({ reqId, method, target, rawHeaders, bodyBuf })
  if (!ssrDrainScheduled) {
    ssrDrainScheduled = true
    setImmediate(drainSsrSlice)
  }
  return false
}

function handleHttpRequest(reqId, method, target, rawHeaders, bodyBuf, ssrStartedThisData) {
  onRequestStart()
  try {
    if (fastDispatch) {
      const res = fastDispatch(method, target, rawHeaders, bodyBuf)
      if (res !== undefined) {
        if (res && typeof res.then === 'function') {
          res
            .then((r) => {
              if (r.kind === 'fast') {
                writeFullFrame(reqId, r.status, r.headers, r.body)
              } else {
                return emitWebResponse(reqId, method, r.response, false)
              }
            })
            .catch(() => {
              writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', 'Internal Server Error')
            })
            .finally(onRequestDone)
          return false
        }
        if (res.kind === 'fast') {
          writeFullFrame(reqId, res.status, res.headers, res.body)
          onRequestDone()
          return false
        }
        if (res.kind === 'web') {
          emitWebResponse(reqId, method, res.response, false)
            .catch(() => {
              writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', 'Internal Server Error')
            })
            .finally(onRequestDone)
          return false
        }
      }
    }

    return enqueueSsrRequest(reqId, method, target, rawHeaders, bodyBuf, ssrStartedThisData)
  } catch {
    writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', 'Internal Server Error')
    onRequestDone()
    return false
  }
}

function handleProxyRequest(reqId, method, targetUrl, rawHeaders, bodyBuf) {
  onRequestStart()
  const headers = parseRawHeadersToWeb(rawHeaders, true)
  const init = {
    method,
    headers,
    redirect: 'manual',
    ...(method !== 'GET' && method !== 'HEAD' && bodyBuf && bodyBuf.length > 0 ? { body: bodyBuf } : {}),
  }
  fetch(targetUrl, init)
    .then((webRes) => emitWebResponse(reqId, method, webRes, true))
    .catch(() => {
      writeFullFrame(reqId, 502, 'content-type: text/plain; charset=utf-8\\r\\n', 'Bad Gateway')
    })
    .finally(onRequestDone)
}

function handleCancel(reqId) {
  const entry = activeStreams.get(reqId)
  if (entry) {
    entry.cancelled = true
    activeStreams.delete(reqId)
    Promise.resolve()
      .then(() => entry.reader.cancel())
      .catch(() => {})
    return
  }
  if (ssrHead < ssrQueue.length) {
    cancelledQueued.add(reqId)
  }
}

function stripBaseUrl(pathname) {
  if (!BASE_URL) return pathname
  if (pathname === BASE_URL) return '/'
  if (pathname.startsWith(BASE_URL + '/')) return pathname.slice(BASE_URL.length)
  return null
}

function handleWsOpen(reqId, target, rawHeaders) {
  if (typeof wsResolve !== 'function') {
    writeWsReject(reqId, 404)
    return
  }
  const qIdx = target.indexOf('?')
  const rawPathname = qIdx === -1 ? target : target.slice(0, qIdx)
  const pathname = stripBaseUrl(rawPathname)
  if (pathname === null) {
    writeWsReject(reqId, 404)
    return
  }
  const hooks = wsResolve(pathname)
  if (!hooks) {
    writeWsReject(reqId, 404)
    return
  }
  const headers = parseRawHeadersToWeb(rawHeaders)
  const host = headers.get('host') || '127.0.0.1'
  const url = 'http://' + host + target
  const request = new Request(url, { method: 'GET', headers })

  const acceptPeer = () => {
    const peer = {
      id: String(reqId),
      request,
      url,
      send(data) {
        const opcode = typeof data === 'string' ? 1 : 2
        writeWsMsg(reqId, opcode, data)
      },
      close(code = 1000) {
        const existing = wsPeers.get(reqId)
        if (!existing) return
        wsPeers.delete(reqId)
        writeWsClose(reqId, code)
        if (typeof hooks.close === 'function') {
          Promise.resolve()
            .then(() => hooks.close(peer, { code }))
            .catch(() => {})
        }
      },
      terminate() {
        peer.close(1006)
      },
    }
    wsPeers.set(reqId, { peer, hooks })
    writeWsAccept(reqId)
    if (typeof hooks.open === 'function') {
      Promise.resolve()
        .then(() => hooks.open(peer))
        .catch((err) => {
          if (typeof hooks.error === 'function') {
            Promise.resolve().then(() => hooks.error(peer, err)).catch(() => {})
          }
        })
    }
  }

  if (typeof hooks.upgrade === 'function') {
    Promise.resolve()
      .then(() => hooks.upgrade(request))
      .then((res) => {
        if (res instanceof Response && res.status >= 400) {
          writeWsReject(reqId, res.status)
          return
        }
        acceptPeer()
      })
      .catch((err) => {
        const st =
          err instanceof Response
            ? err.status
            : typeof err?.status === 'number'
              ? err.status
              : typeof err?.statusCode === 'number'
                ? err.statusCode
                : 403
        writeWsReject(reqId, st >= 400 && st < 600 ? st : 403)
      })
  } else {
    acceptPeer()
  }
}

function handleWsMsg(reqId, opcode, payloadBuf) {
  const entry = wsPeers.get(reqId)
  if (!entry || typeof entry.hooks.message !== 'function') return
  const rawData = new Uint8Array(payloadBuf.buffer, payloadBuf.byteOffset, payloadBuf.byteLength)
  let cachedText = null
  const msg = {
    type: opcode === 2 ? 'binary' : 'text',
    rawData,
    text() {
      if (cachedText === null) cachedText = payloadBuf.toString('utf8')
      return cachedText
    },
    json() {
      return JSON.parse(this.text())
    },
    uint8Array() {
      return rawData
    },
    toString() {
      return this.text()
    },
  }
  Promise.resolve()
    .then(() => entry.hooks.message(entry.peer, msg))
    .catch((err) => {
      if (typeof entry.hooks.error === 'function') {
        Promise.resolve().then(() => entry.hooks.error(entry.peer, err)).catch(() => {})
      }
    })
}

function handleWsClose(reqId, code) {
  const entry = wsPeers.get(reqId)
  if (!entry) return
  wsPeers.delete(reqId)
  if (typeof entry.hooks.close === 'function') {
    Promise.resolve()
      .then(() => entry.hooks.close(entry.peer, { code }))
      .catch(() => {})
  }
}

// O(n) segmented RX buffer queue — avoids O(n^2) Buffer.concat on large bodies!
class RxQueue {
  constructor() {
    this.chunks = []
    this.headOff = 0
    this.total = 0
  }
  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this.chunks.push(chunk)
    this.total += chunk.length
  }
  peekBytes(n) {
    const first = this.chunks[0]
    if (first && first.length - this.headOff >= n) {
      return { buf: first, off: this.headOff }
    }
    const merged = Buffer.allocUnsafe(n)
    let copied = 0
    let ci = 0
    let off = this.headOff
    while (copied < n) {
      const c = this.chunks[ci]
      const take = Math.min(c.length - off, n - copied)
      c.copy(merged, copied, off, off + take)
      copied += take
      ci += 1
      off = 0
    }
    return { buf: merged, off: 0 }
  }
  consume(n) {
    this.total -= n
    let rem = n
    while (rem > 0 && this.chunks.length > 0) {
      const first = this.chunks[0]
      const avail = first.length - this.headOff
      if (rem < avail) {
        this.headOff += rem
        return
      }
      rem -= avail
      this.chunks.shift()
      this.headOff = 0
    }
  }
  takeBuffer(n) {
    if (n === 0) return null
    const first = this.chunks[0]
    if (first && first.length - this.headOff >= n) {
      const slice = Buffer.from(first.subarray(this.headOff, this.headOff + n))
      this.consume(n)
      return slice
    }
    const out = Buffer.allocUnsafe(n)
    let copied = 0
    while (copied < n) {
      const c = this.chunks[0]
      const avail = c.length - this.headOff
      const take = Math.min(avail, n - copied)
      c.copy(out, copied, this.headOff, this.headOff + take)
      copied += take
      this.total -= take
      if (take < avail) {
        this.headOff += take
      } else {
        this.chunks.shift()
        this.headOff = 0
      }
    }
    return out
  }
  takeString(n) {
    if (n === 0) return ''
    const first = this.chunks[0]
    if (first && first.length - this.headOff >= n) {
      const s = first.toString('utf8', this.headOff, this.headOff + n)
      this.consume(n)
      return s
    }
    const b = this.takeBuffer(n)
    return b ? b.toString('utf8') : ''
  }
}

const rxq = new RxQueue()

socket.on('data', (chunk) => {
  rxq.push(chunk)
  let ssrStartedThisData = 0
  socket.cork()
  try {
    while (rxq.total >= 5) {
      const hdr5 = rxq.peekBytes(5)
      const kind = hdr5.buf[hdr5.off]
      if (kind === 1 || kind === 2) {
        if (rxq.total < 18) break
        const h = rxq.peekBytes(18)
        const reqId = h.buf.readUInt32LE(h.off + 1)
        const methodCode = h.buf[h.off + 5]
        const targetLen = h.buf.readUInt32LE(h.off + 6)
        const headersLen = h.buf.readUInt32LE(h.off + 10)
        const bodyLen = h.buf.readUInt32LE(h.off + 14)
        const frameLen = 18 + targetLen + headersLen + bodyLen
        if (rxq.total < frameLen) break

        rxq.consume(18)
        const method = METHODS[methodCode] || 'GET'
        const target = rxq.takeString(targetLen)
        const rawHeaders = rxq.takeString(headersLen)
        const bodyBuf = rxq.takeBuffer(bodyLen)

        if (kind === 1) {
          if (handleHttpRequest(reqId, method, target, rawHeaders, bodyBuf, ssrStartedThisData)) {
            ssrStartedThisData += 1
          }
        } else {
          handleProxyRequest(reqId, method, target, rawHeaders, bodyBuf)
        }
      } else if (kind === 5) {
        if (rxq.total < 13) break
        const h = rxq.peekBytes(13)
        const reqId = h.buf.readUInt32LE(h.off + 1)
        const targetLen = h.buf.readUInt32LE(h.off + 5)
        const headersLen = h.buf.readUInt32LE(h.off + 9)
        const frameLen = 13 + targetLen + headersLen
        if (rxq.total < frameLen) break
        rxq.consume(13)
        const target = rxq.takeString(targetLen)
        const rawHeaders = rxq.takeString(headersLen)
        handleWsOpen(reqId, target, rawHeaders)
      } else if (kind === 6) {
        if (rxq.total < 10) break
        const h = rxq.peekBytes(10)
        const reqId = h.buf.readUInt32LE(h.off + 1)
        const opcode = h.buf[h.off + 5]
        const len = h.buf.readUInt32LE(h.off + 6)
        const frameLen = 10 + len
        if (rxq.total < frameLen) break
        rxq.consume(10)
        const payload = rxq.takeBuffer(len) || Buffer.alloc(0)
        handleWsMsg(reqId, opcode, payload)
      } else if (kind === 7) {
        if (rxq.total < 7) break
        const h = rxq.peekBytes(7)
        const reqId = h.buf.readUInt32LE(h.off + 1)
        const code = h.buf.readUInt16LE(h.off + 5)
        rxq.consume(7)
        handleWsClose(reqId, code)
      } else if (kind === 8) {
        const reqId = hdr5.buf.readUInt32LE(hdr5.off + 1)
        rxq.consume(5)
        handleCancel(reqId)
      } else {
        process.stderr.write('bloodlet-worker: unknown IPC frame kind ' + kind + '\\n')
        process.exit(1)
      }
    }
  } finally {
    socket.uncork()
  }
})

let _exiting = false
async function finishGracefulExit(code) {
  if (_exiting) return
  _exiting = true
  try {
    if (typeof shutdownRuntime === 'function') await shutdownRuntime()
  } catch {}
  socket.destroy()
  process.exit(code)
}

function beginGracefulExit(code) {
  shuttingDown = true
  if (inFlight === 0 && ssrHead >= ssrQueue.length) {
    finishGracefulExit(code)
    return
  }
  const timer = setTimeout(() => finishGracefulExit(code), 3000)
  timer.unref()
}

socket.on('close', () => { finishGracefulExit(0) })
socket.on('error', () => { finishGracefulExit(1) })

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { beginGracefulExit(0) })
}
`
}
