import { defineWebSocketHandler } from 'nitro/h3'

export default defineWebSocketHandler({
  upgrade(request) {
    const url = new URL(request.url)
    if (url.searchParams.get('token') !== 'ok') {
      throw new Response('Unauthorized', { status: 401 })
    }
  },
  message(peer, msg) {
    // Intentionally calls JSON.parse synchronously to verify invalid JSON cannot crash the worker!
    const parsed = JSON.parse(msg.text())
    peer.send(JSON.stringify({ echoed: parsed }))
  },
  error(peer) {
    peer.send('err:bad-json')
  },
})
