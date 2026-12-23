import { defineHandler, useSession } from 'nuxt/server'

export default defineHandler(async (event) => {
  const session = await useSession(event, {
    name: 'gym_sess',
    password: 'super-secret-session-password-at-least-32-chars',
  })
  await session.update({ user: 'alice' })
  return { user: session.data.user }
})
