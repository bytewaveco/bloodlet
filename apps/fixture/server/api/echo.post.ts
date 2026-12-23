import { defineHandler, getQuery, readBody } from 'nuxt/server'

export default defineHandler(async (event) => {
  const query = getQuery(event)
  const body = await readBody(event)
  return {
    method: event.req.method,
    query,
    body,
    customHeader: event.req.headers.get('x-gym-echo') ?? null,
  }
})
