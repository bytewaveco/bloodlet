import { defineHandler } from 'nuxt/server'

let hits = 0

export default defineHandler(() => {
  hits += 1
  return {
    hits,
    generatedAt: Date.now(),
  }
})
