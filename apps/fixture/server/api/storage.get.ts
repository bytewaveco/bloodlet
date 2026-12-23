import { defineHandler, getQuery } from 'nuxt/server'
import { useStorage } from 'nitro/storage'

export default defineHandler(async (event) => {
  const { key } = getQuery<{ key?: string }>(event)
  const k = String(key || 'default')
  const value = await useStorage('data').getItem(k)
  return { key: k, value }
})
