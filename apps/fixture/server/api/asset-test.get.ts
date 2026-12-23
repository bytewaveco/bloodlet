import { defineHandler } from 'nuxt/server'
import { useStorage } from 'nitro/storage'

export default defineHandler(async () => {
  const raw = await useStorage('assets:server').getItem('greeting.txt')
  return {
    asset: typeof raw === 'string' ? raw.trim() : String(raw ?? ''),
  }
})
