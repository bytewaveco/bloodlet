import { defineHandler, getQuery } from 'nuxt/server'
import { defineCachedFunction } from 'nitro/cache'

// Two intentionally anonymous cached functions to verify zero key collisions!
const cachedUser = defineCachedFunction(
  (id: string) => ({ kind: 'user', id, rand: Math.random() }),
  { maxAge: 60, getKey: (id: string) => id },
)

const cachedPost = defineCachedFunction(
  (id: string) => ({ kind: 'post', id, rand: Math.random() }),
  { maxAge: 60, getKey: (id: string) => id },
)

export default defineHandler(async (event) => {
  const q = getQuery(event)
  const id = String(q.id || '1')
  const which = String(q.which || 'user')
  return which === 'post' ? await cachedPost(id) : await cachedUser(id)
})
