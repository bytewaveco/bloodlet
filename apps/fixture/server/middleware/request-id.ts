import { defineHandler } from 'nuxt/server'

export default defineHandler((event) => {
  event.res.headers.set('x-gym-middleware', 'active')
})
