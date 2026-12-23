import { defineHandler } from 'nuxt/server'

export default defineHandler((event) => {
  return {
    xff: event.req.headers.get('x-forwarded-for'),
    host: event.url.host,
  }
})
