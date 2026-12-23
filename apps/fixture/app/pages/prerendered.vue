<script setup lang="ts">
const renderedAt = 'prerendered-static-page'
</script>

<template>
  <main>
    <h1>Prerendered Gym Page</h1>
    <p data-test="prerender-marker">{{ renderedAt }}</p>
  </main>
</template>
