import { defineHandler, getQuery } from 'nuxt/server'

export default defineHandler((event) => {
  const kind = String(getQuery(event).kind || 'uint8')
  const bytes = new Uint8Array([66, 76, 79, 79, 68]) // "BLOOD"
  if (kind === 'arraybuffer') {
    return bytes.buffer.slice(0)
  }
  if (kind === 'blob') {
    return new Blob([bytes], { type: 'application/octet-stream' })
  }
  return bytes
})
