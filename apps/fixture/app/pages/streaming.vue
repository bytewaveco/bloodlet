<template>
  <main>
    <h1>Streaming SSR Test</h1>
    <Suspense>
      <AsyncChunk />
      <template #fallback>
        <span>loading...</span>
      </template>
    </Suspense>
  </main>
</template>
