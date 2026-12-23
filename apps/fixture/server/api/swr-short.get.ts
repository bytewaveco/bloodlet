import { defineHandler } from 'nuxt/server'

let swrCount = 0

export default defineHandler(() => {
  swrCount += 1
  return {
    version: swrCount,
    at: Date.now(),
  }
})
