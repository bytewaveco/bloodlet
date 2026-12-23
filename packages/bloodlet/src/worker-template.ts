export function buildWorkerScript(): string {
  return `import { existsSync } from 'node:fs'
import net from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const _dir = dirname(fileURLToPath(import.meta.url))
const _indexPath = resolve(_dir, 'index.mjs')
const appFetch = existsSync(_indexPath)
  ? (await import('./index.mjs')).fetch
  : () => new Response('Not Found', { status: 404 })

const SOCK_PATH = process.argv[2]
if (!SOCK_PATH) {
  process.stderr.write('bloodlet-worker: missing Unix socket path argument\\n')
  process.exit(1)
}

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
const fastDispatch = appFetch.__bloodDispatch
const wsResolve = appFetch.__bloodWsResolve
const initRuntime = appFetch.__bloodInit
const shutdownRuntime = appFetch.__bloodShutdown

// Initialize Nitro plugins & storage before connecting to Blood so the very first request sees initialized plugins!
if (typeof initRuntime === 'function') {
  await initRuntime()
}

const socket = net.createConnection(SOCK_PATH)
const wsPeers = new Map()

function writeFullFrame(reqId, status, rawHeaders, bodyBuf) {
  const hdrBuf = Buffer.from(rawHeaders, 'utf8')
  const body = bodyBuf === null || bodyBuf === undefined
    ? Buffer.alloc(0)
    : typeof bodyBuf === 'string'
      ? Buffer.from(bodyBuf, 'utf8')
      : bodyBuf
  const frame = Buffer.allocUnsafe(15 + hdrBuf.length + body.length)
  frame[0] = 1
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt16LE(status & 0xffff, 5)
  frame.writeUInt32LE(hdrBuf.length >>> 0, 7)
  frame.writeUInt32LE(body.length >>> 0, 11)
  if (hdrBuf.length > 0) hdrBuf.copy(frame, 15)
  if (body.length > 0) body.copy(frame, 15 + hdrBuf.length)
  socket.write(frame)
}

function writeStreamHead(reqId, status, rawHeaders) {
  const hdrBuf = Buffer.from(rawHeaders, 'utf8')
  const frame = Buffer.allocUnsafe(11 + hdrBuf.length)
  frame[0] = 2
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt16LE(status & 0xffff, 5)
  frame.writeUInt32LE(hdrBuf.length >>> 0, 7)
  if (hdrBuf.length > 0) hdrBuf.copy(frame, 11)
  socket.write(frame)
}

function writeStreamChunk(reqId, chunk) {
  const buf = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (buf.length === 0) return
  const frame = Buffer.allocUnsafe(9 + buf.length)
  frame[0] = 3
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame.writeUInt32LE(buf.length >>> 0, 5)
  buf.copy(frame, 9)
  socket.write(frame)
}

function writeStreamEnd(reqId) {
  const frame = Buffer.allocUnsafe(5)
  frame[0] = 4
  frame.writeUInt32LE(reqId >>> 0, 1)
  socket.write(frame)
}

function writeWsAccept(reqId) {
  const frame = Buffer.allocUnsafe(5)
  frame[0] = 5
  frame.writeUInt32LE(reqId >>> 0, 1)
  socket.write(frame)
}

function writeWsMsg(reqId, opcode, data) {
  const buf = typeof data === 'string'
    ? Buffer.from(data, 'utf8')
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const frame = Buffer.allocUnsafe(10 + buf.length)
  frame[0] = 6
  frame.writeUInt32LE(reqId >>> 0, 1)
  frame[5] = opcode & 0xff
  frame.writeUInt32LE(buf.length >>> 0, 6)
  if (buf.length > 0) buf.copy(frame, 10)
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

function serializeWebHeaders(headers) {
  let out = ''
  for (const [k, v] of headers.entries()) {
    if (k === 'set-cookie' || k === 'content-length' || k === 'transfer-encoding' || k === 'connection') continue
    out += k + ': ' + v + '\\r\\n'
  }
  if (typeof headers.getSetCookie === 'function') {
    const cookies = headers.getSetCookie()
    for (let i = 0; i < cookies.length; i++) {
      out += 'set-cookie: ' + cookies[i] + '\\r\\n'
    }
  }
  return out
}

async function emitWebResponse(reqId, method, webRes) {
  const rawHeaders = serializeWebHeaders(webRes.headers)
  if (!webRes.body || method === 'HEAD') {
    writeFullFrame(reqId, webRes.status, rawHeaders, null)
    return
  }

  const ct = webRes.headers.get('content-type') || ''
  if (ct.startsWith('application/json') || webRes.headers.has('content-length')) {
    const buf = Buffer.from(await webRes.arrayBuffer())
    writeFullFrame(reqId, webRes.status, rawHeaders, buf)
    return
  }

  const reader = webRes.body.getReader()
  const chunks = []
  let totalBytes = 0

  while (true) {
    const readPromise = reader.read()
    const next = await Promise.race([
      readPromise.then((r) => ({ ready: true, r })),
      Promise.resolve().then(() => Promise.resolve({ ready: false })),
    ])

    if (!next.ready) {
      writeStreamHead(reqId, webRes.status, rawHeaders)
      for (let i = 0; i < chunks.length; i++) {
        writeStreamChunk(reqId, chunks[i])
      }
      let cur = await readPromise
      while (!cur.done) {
        writeStreamChunk(reqId, cur.value)
        cur = await reader.read()
      }
      writeStreamEnd(reqId)
      return
    }

    if (next.r.done) {
      const body = chunks.length === 0
        ? null
        : chunks.length === 1
          ? Buffer.from(chunks[0].buffer, chunks[0].byteOffset, chunks[0].byteLength)
          : Buffer.concat(chunks, totalBytes)
      writeFullFrame(reqId, webRes.status, rawHeaders, body)
      return
    }

    const val = next.r.value
    if (val && val.byteLength > 0) {
      chunks.push(val)
      totalBytes += val.byteLength
    }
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
        if (stripHopByHop && (lname === 'host' || lname === 'connection' || lname === 'content-length' || lname === 'transfer-encoding' || lname === 'keep-alive')) {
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

function handleHttpRequest(reqId, method, target, rawHeaders, bodyBuf) {
  try {
    if (fastDispatch) {
      const res = fastDispatch(method, target, rawHeaders, bodyBuf)
      if (res !== undefined) {
        if (res && typeof res.then === 'function') {
          res.then(
            (r) => {
              if (r.kind === 'fast') {
                writeFullFrame(reqId, r.status, r.headers, r.body)
              } else {
                emitWebResponse(reqId, method, r.response).catch((err) => {
                  writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', String(err?.message || err))
                })
              }
            },
            (err) => {
              writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', String(err?.message || err))
            },
          )
          return
        }
        if (res.kind === 'fast') {
          writeFullFrame(reqId, res.status, res.headers, res.body)
          return
        }
        if (res.kind === 'web') {
          emitWebResponse(reqId, method, res.response).catch((err) => {
            writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', String(err?.message || err))
          })
          return
        }
      }
    }

    const headers = parseRawHeadersToWeb(rawHeaders)
    const host = headers.get('host') || '127.0.0.1'
    const url = 'http://' + host + target
    const webReq = method === 'GET' || method === 'HEAD'
      ? new Request(url, { method, headers })
      : new Request(url, { method, headers, body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined })

    appFetch(webReq).then(
      (webRes) => emitWebResponse(reqId, method, webRes),
      (err) => writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', String(err?.message || err)),
    )
  } catch (err) {
    writeFullFrame(reqId, 500, 'content-type: text/plain; charset=utf-8\\r\\n', String(err?.message || err))
  }
}

function handleProxyRequest(reqId, method, targetUrl, rawHeaders, bodyBuf) {
  const headers = parseRawHeadersToWeb(rawHeaders, true)
  const init = {
    method,
    headers,
    redirect: 'manual',
    ...(method !== 'GET' && method !== 'HEAD' && bodyBuf && bodyBuf.length > 0 ? { body: bodyBuf } : {}),
  }
  fetch(targetUrl, init).then(
    (webRes) => emitWebResponse(reqId, method, webRes),
    (err) => writeFullFrame(reqId, 502, 'content-type: text/plain; charset=utf-8\\r\\n', 'Bad Gateway: ' + String(err?.message || err)),
  )
}

function handleWsOpen(reqId, target, rawHeaders) {
  if (typeof wsResolve !== 'function') {
    writeWsReject(reqId, 404)
    return
  }
  const qIdx = target.indexOf('?')
  const pathname = qIdx === -1 ? target : target.slice(0, qIdx)
  const hooks = wsResolve(pathname)
  if (!hooks) {
    writeWsReject(reqId, 404)
    return
  }
  const headers = parseRawHeadersToWeb(rawHeaders)
  const host = headers.get('host') || '127.0.0.1'
  const url = 'http://' + host + target
  const request = new Request(url, { method: 'GET', headers })
  const peer = {
    id: String(reqId),
    request,
    url,
    send(data) {
      const opcode = typeof data === 'string' ? 1 : 2
      writeWsMsg(reqId, opcode, data)
    },
    close(code = 1000) {
      wsPeers.delete(reqId)
      writeWsClose(reqId, code)
    },
  }
  wsPeers.set(reqId, { peer, hooks })
  writeWsAccept(reqId)
  if (typeof hooks.open === 'function') {
    Promise.resolve(hooks.open(peer)).catch((err) => {
      if (typeof hooks.error === 'function') hooks.error(peer, err)
    })
  }
}

function handleWsMsg(reqId, opcode, payloadBuf) {
  const entry = wsPeers.get(reqId)
  if (!entry || typeof entry.hooks.message !== 'function') return
  const rawData = new Uint8Array(payloadBuf.buffer, payloadBuf.byteOffset, payloadBuf.byteLength)
  let cachedText = null
  const msg = {
    rawData,
    text() {
      if (cachedText === null) cachedText = payloadBuf.toString('utf8')
      return cachedText
    },
    toString() {
      return this.text()
    },
  }
  Promise.resolve(entry.hooks.message(entry.peer, msg)).catch((err) => {
    if (typeof entry.hooks.error === 'function') entry.hooks.error(entry.peer, err)
  })
}

function handleWsClose(reqId, code) {
  const entry = wsPeers.get(reqId)
  if (!entry) return
  wsPeers.delete(reqId)
  if (typeof entry.hooks.close === 'function') {
    Promise.resolve(entry.hooks.close(entry.peer, { code })).catch(() => {})
  }
}

let rxBuf = Buffer.alloc(0)

socket.on('data', (chunk) => {
  rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk])
  let offset = 0
  const total = rxBuf.length
  socket.cork()
  try {
    while (total - offset >= 5) {
      const kind = rxBuf[offset]
      if (kind === 1 || kind === 2) {
        // B2W_HTTP (1) or B2W_PROXY (2): [kind:1][reqId:4][method:1][targetLen:4][hdrLen:4][bodyLen:4]
        if (total - offset < 18) break
        const reqId = rxBuf.readUInt32LE(offset + 1)
        const methodCode = rxBuf[offset + 5]
        const targetLen = rxBuf.readUInt32LE(offset + 6)
        const headersLen = rxBuf.readUInt32LE(offset + 10)
        const bodyLen = rxBuf.readUInt32LE(offset + 14)
        const frameLen = 18 + targetLen + headersLen + bodyLen
        if (total - offset < frameLen) break

        const p0 = offset + 18
        const p1 = p0 + targetLen
        const p2 = p1 + headersLen
        const p3 = p2 + bodyLen

        const method = METHODS[methodCode] || 'GET'
        const target = rxBuf.toString('utf8', p0, p1)
        const rawHeaders = headersLen > 0 ? rxBuf.toString('utf8', p1, p2) : ''
        const bodyBuf = bodyLen > 0 ? Buffer.from(rxBuf.subarray(p2, p3)) : null

        offset = p3
        if (kind === 1) {
          handleHttpRequest(reqId, method, target, rawHeaders, bodyBuf)
        } else {
          handleProxyRequest(reqId, method, target, rawHeaders, bodyBuf)
        }
      } else if (kind === 5) {
        // B2W_WS_OPEN: [5][reqId:4][targetLen:4][hdrLen:4][target][hdrs]
        if (total - offset < 13) break
        const reqId = rxBuf.readUInt32LE(offset + 1)
        const targetLen = rxBuf.readUInt32LE(offset + 5)
        const headersLen = rxBuf.readUInt32LE(offset + 9)
        const frameLen = 13 + targetLen + headersLen
        if (total - offset < frameLen) break
        const p0 = offset + 13
        const p1 = p0 + targetLen
        const p2 = p1 + headersLen
        const target = rxBuf.toString('utf8', p0, p1)
        const rawHeaders = headersLen > 0 ? rxBuf.toString('utf8', p1, p2) : ''
        offset = p2
        handleWsOpen(reqId, target, rawHeaders)
      } else if (kind === 6) {
        // B2W_WS_MSG: [6][reqId:4][opcode:1][len:4][payload]
        if (total - offset < 10) break
        const reqId = rxBuf.readUInt32LE(offset + 1)
        const opcode = rxBuf[offset + 5]
        const len = rxBuf.readUInt32LE(offset + 6)
        const frameLen = 10 + len
        if (total - offset < frameLen) break
        const payload = Buffer.from(rxBuf.subarray(offset + 10, offset + frameLen))
        offset += frameLen
        handleWsMsg(reqId, opcode, payload)
      } else if (kind === 7) {
        // B2W_WS_CLOSE: [7][reqId:4][code:2]
        if (total - offset < 7) break
        const reqId = rxBuf.readUInt32LE(offset + 1)
        const code = rxBuf.readUInt16LE(offset + 5)
        offset += 7
        handleWsClose(reqId, code)
      } else {
        // Protocol desync
        offset = total
        break
      }
    }
  } finally {
    socket.uncork()
  }

  if (offset === total) {
    rxBuf = Buffer.alloc(0)
  } else if (offset > 0) {
    rxBuf = rxBuf.subarray(offset)
  }
})

async function gracefulExit(code) {
  try {
    if (typeof shutdownRuntime === 'function') await shutdownRuntime()
  } catch {}
  socket.destroy()
  process.exit(code)
}

socket.on('close', () => { gracefulExit(0) })
socket.on('error', () => { gracefulExit(1) })

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { gracefulExit(0) })
}
`
}
