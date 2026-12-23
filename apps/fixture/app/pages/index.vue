<script setup lang="ts">
const config = useRuntimeConfig()
const greeting = useState('gym-greeting', () => 'ssr-hydrated')

useHead({
  title: 'Gym Home | Nuxt 5',
  meta: [{ name: 'x-gym-page', content: 'home' }],
})

const { data: ping } = await useFetch('/api/ping')
</script>

<template>
  <main>
    <h1 data-test="title">Nuxt 5 Gym Home</h1>
    <p data-test="app-name">{{ config.public.gymAppName }}</p>
    <p data-test="state">{{ greeting }}</p>
    <p data-test="ping">{{ ping?.ok ? `pong:${ping.engine}` : 'no-ping' }}</p>
  </main>
</template>
