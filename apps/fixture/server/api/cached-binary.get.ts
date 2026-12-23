import { defineCachedHandler } from 'nitro/cache'

let calls = 0

export default defineCachedHandler(() => new Response(new Uint8Array([0, 255, 128, 65]), {
  status: 201,
  headers: {
    'content-type': 'application/octet-stream',
    'x-handler-call': String(++calls),
  },
}), { name: 'binary' })
