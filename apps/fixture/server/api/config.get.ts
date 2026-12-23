import { defineHandler, useRuntimeConfig } from 'nuxt/server'

export default defineHandler(() => {
  const config = useRuntimeConfig()
  return {
    hasSecret: Boolean(config.gymSecret),
    secret: String(config.gymSecret),
    appName: String(config.public.gymAppName),
  }
})
