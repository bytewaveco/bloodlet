import { defineHandler, getQuery } from 'nuxt/server'

let cancelCount = 0

export default defineHandler((event) => {
  if (getQuery(event).status === '1') {
    return { cancelCount }
  }
  let timer: ReturnType<typeof setInterval> | null = null
  const stream = new ReadableStream({
    start(controller) {
      let i = 0
      const enc = new TextEncoder()
      controller.enqueue(enc.encode('data: start\n\n'))
      timer = setInterval(() => {
        i += 1
        try {
          controller.enqueue(enc.encode(`data: tick-${i}\n\n`))
        } catch {
          if (timer) clearInterval(timer)
        }
      }, 40)
    },
    cancel() {
      cancelCount += 1
      if (timer) clearInterval(timer)
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-worker-pid': String(process.pid) },
  })
})
