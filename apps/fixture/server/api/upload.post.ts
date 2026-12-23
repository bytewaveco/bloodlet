import { defineHandler } from 'nuxt/server'

export default defineHandler(async (event) => {
  const form = await event.req.formData()
  const label = String(form.get('label') ?? '')
  const file = form.get('file')
  if (file && typeof (file as any).text === 'function') {
    const content = await (file as File).text()
    return {
      label,
      filename: (file as File).name,
      size: content.length,
      preview: content.slice(0, 32),
    }
  }
  return { label, filename: null, size: 0, preview: '' }
})
