<script setup lang="ts">
await new Promise((r) => setTimeout(r, 20))
const message = 'async-chunk-resolved'
</script>

<template>
  <span data-test="async-chunk">{{ message }}</span>
</template>
