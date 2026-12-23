import { defineHandler, readBody } from 'nuxt/server'
import { useStorage } from 'nitro/storage'

export default defineHandler(async (event) => {
  const body = await readBody<{ key: string; value: unknown }>(event)
  await useStorage('data').setItem(body.key, body.value)
  return { ok: true, key: body.key }
})
