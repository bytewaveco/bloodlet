import { defineTask } from 'nitro/task'

export default defineTask({
  meta: {
    name: 'gym:ping',
    description: 'Echoes payload from Nitro task runner',
  },
  run({ payload }) {
    return {
      result: {
        pong: true,
        echo: payload?.msg ?? 'empty',
      },
    }
  },
})
