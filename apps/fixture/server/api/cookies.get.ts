import { defineHandler, getCookie, setCookie } from 'nuxt/server'

export default defineHandler((event) => {
  const incoming = getCookie(event, 'gym_in') ?? null
  setCookie(event, 'gym_out', 'baked', { path: '/', httpOnly: true })
  return { incoming }
})
