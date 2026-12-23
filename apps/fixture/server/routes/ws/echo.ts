import { defineWebSocketHandler } from 'nitro/h3'

export default defineWebSocketHandler({
  open(peer) {
    peer.send('welcome')
  },
  message(peer, message) {
    peer.send(`echo:${message.text()}`)
  },
})
