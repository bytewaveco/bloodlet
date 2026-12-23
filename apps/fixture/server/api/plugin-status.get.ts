import { defineHandler } from 'nuxt/server'
import { useStorage } from 'nitro/storage'

export default defineHandler(async () => {
  const booted = await useStorage('plugin').getItem('booted')
  return { booted }
})
