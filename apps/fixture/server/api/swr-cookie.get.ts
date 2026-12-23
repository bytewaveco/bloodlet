import { defineHandler, setCookie } from 'nuxt/server'

let seq = 0

export default defineHandler((event) => {
  const id = `secret-${++seq}`
  setCookie(event, 'sid', id, { path: '/' })
  return { id }
})
