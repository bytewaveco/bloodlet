import { createError, defineHandler } from 'nuxt/server'

export default defineHandler((event) => {
  const id = event.context.params?.id
  if (!id || id === 'missing') {
    throw createError({
      status: 404,
      statusText: 'Item Not Found',
      data: { id },
    })
  }
  return {
    id,
    name: `widget-${id}`,
  }
})
