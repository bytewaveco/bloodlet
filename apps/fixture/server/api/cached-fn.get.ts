import { defineHandler, getQuery } from 'nuxt/server'
import { defineCachedFunction } from 'nitro/cache'

let calls = 0

const computeExpensive = defineCachedFunction(
  async (topic: string) => {
    calls += 1
    return { topic, calls, ts: Date.now() }
  },
  {
    maxAge: 60,
    name: 'gymCompute',
    getKey: (topic: string) => topic,
  },
)

export default defineHandler(async (event) => {
  const { topic } = getQuery<{ topic?: string }>(event)
  return await computeExpensive(String(topic || 'default'))
})
