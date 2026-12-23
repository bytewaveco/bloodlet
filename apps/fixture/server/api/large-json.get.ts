import { defineHandler } from 'nuxt/server'

export default defineHandler(() => {
  return {
    ok: true,
    items: Array.from({ length: 40 }, (_, i) => ({
      id: i,
      label: `compressible-payload-entry-${i}`,
      description: 'Repeated JSON text that compresses cleanly under gzip encoding.',
    })),
  }
})
