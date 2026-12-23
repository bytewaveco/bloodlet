<script setup lang="ts">
const before = useRequestHeader('x-gym-user') || 'anonymous'

// Deliberate async yield during SSR to verify AsyncLocalStorage / request context isolation
await new Promise((r) => setTimeout(r, 25))

const after = useRequestHeader('x-gym-user') || 'anonymous'
</script>

<template>
  <main>
    <p data-test="iso-before">{{ before }}</p>
    <p data-test="iso-after">{{ after }}</p>
  </main>
</template>
