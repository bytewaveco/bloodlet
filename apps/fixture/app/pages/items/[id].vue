<script setup lang="ts">
const route = useRoute()
const id = computed(() => String(route.params.id))

const { data: item } = await useFetch(() => `/api/items/${id.value}`)
</script>

<template>
  <main>
    <h1 data-test="item-heading">Item {{ id }}</h1>
    <p data-test="item-payload">{{ item ? `${item.id}:${item.name}` : 'missing' }}</p>
  </main>
</template>
