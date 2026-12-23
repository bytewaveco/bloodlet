import { defineHandler } from 'nuxt/server'

export default defineHandler(() => {
  return { cors: true }
})
