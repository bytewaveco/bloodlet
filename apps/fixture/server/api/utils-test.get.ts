import { defineHandler, getQuery, useAppConfig } from 'nuxt/server'

export default defineHandler((event) => {
  const q = getQuery(event)
  const appConfig = useAppConfig(event) as any
  const label = typeof q.name === 'string' ? q.name : 'Bloodlet'
  return {
    tag: formatGymTag(label),
    theme: appConfig?.gymTheme ?? null,
  }
})
