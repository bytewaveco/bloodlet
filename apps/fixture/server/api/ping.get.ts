import { defineHandler, useRuntimeConfig } from 'nuxt/server'

export default defineHandler(() => {
  const config = useRuntimeConfig()
  return {
    ok: true,
    engine: String(config.public.gymBuilder || 'unknown'),
  }
})
