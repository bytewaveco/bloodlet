import { defineHandler, readBody } from 'nuxt/server'
import { runTask } from 'nitro/task'

export default defineHandler(async (event) => {
  const body = await readBody<{ msg?: string }>(event)
  return await runTask('gym:ping', { payload: { msg: body?.msg ?? 'hi' } })
})
