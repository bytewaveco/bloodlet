import { defineHandler } from 'nuxt/server'

export default defineHandler(() => {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode('chunk-1\n'))
      await new Promise((r) => setTimeout(r, 15))
      controller.enqueue(encoder.encode('chunk-2\n'))
      await new Promise((r) => setTimeout(r, 15))
      controller.enqueue(encoder.encode('chunk-3\n'))
      controller.close()
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
})
