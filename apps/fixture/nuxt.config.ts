const builderName = process.env.GYM_BUILDER || 'nitro'

function resolveBuilder(name: string) {
  switch (name) {
    case 'nitro':
      return 'nitro'
    case 'vite':
      return 'vite'
    case 'blood':
      return 'bloodlet'
    default:
      return name
  }
}

const outputDir = process.env.GYM_OUTPUT_DIR || `.output-${builderName}`
const proxyTarget = process.env.GYM_PROXY_TARGET

export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  devtools: { enabled: false },

  server: {
    builder: resolveBuilder(builderName) as any,
  },

  nitro: {
    output: {
      dir: outputDir,
    },
    experimental: {
      tasks: true,
      websocket: true,
    },
    features: {
      websocket: true,
    },
    kv: {
      data: { driver: 'fs-lite', base: '.data/data' },
      plugin: { driver: 'memory' },
    },
  },

  runtimeConfig: {
    gymSecret: 'default-secret',
    public: {
      gymAppName: 'nuxt5-gym',
      gymBuilder: builderName,
    },
  },

  app: {
    head: {
      title: 'Nuxt 5 Server Gym',
    },
  },

  routeRules: {
    '/old-redirect': { redirect: { to: '/items/redirected', status: 302 } },
    '/legacy/**': { redirect: { to: '/items/**', status: 301 } },
    '/with-headers': { headers: { 'x-gym-rule': 'applied', 'x-frame-options': 'DENY' } },
    '/api/cors-test': { cors: true },
    '/api/cached': { swr: 60 },
    '/api/swr-short': { swr: 1 },
    '/api/swr-cookie': { swr: 60 },
    '/spa-only': { ssr: false },
    '/prerendered': { prerender: true },
    ...(proxyTarget ? { '/proxy/**': { proxy: `${proxyTarget}/**` } } : {}),
  },
})
