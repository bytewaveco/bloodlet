import { createError, defineHandler, getQuery } from 'nuxt/server'

export default defineHandler((event) => {
  const kind = String(getQuery(event).kind || 'leak')
  if (kind === 'auth') {
    const err: any = createError({ status: 401, message: 'Unauthorized' })
    err.headers = { 'www-authenticate': 'Bearer realm="gym"' }
    throw err
  }
  if (kind === 'crlf') {
    event.res.headers.set('x-test', 'ok\r\nSet-Cookie: pwned=1')
    return { ok: true }
  }
  if (kind === 'async-err') {
    return Promise.resolve(createError({ status: 404, message: 'Returned error' }))
  }
  throw new Error('db failure postgres://admin:hunter2@db.internal/prod')
})
