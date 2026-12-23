import { defineHandler } from 'nuxt/server'

export default defineHandler(() => {
  return { pid: process.pid }
})
