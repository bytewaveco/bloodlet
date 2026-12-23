import { defineCachedHandler } from 'nitro/cache'

let handlerHits = 0

export default defineCachedHandler(
  () => {
    handlerHits += 1
    return { handlerHits, ts: Date.now() }
  },
  {
    maxAge: 60,
    name: 'gymCachedHandler',
  },
)
