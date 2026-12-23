import { definePlugin } from 'nitro'
import { useStorage } from 'nitro/storage'

export default definePlugin(async (nitroApp) => {
  await useStorage('plugin').setItem('booted', 'yes')
  nitroApp.hooks.hook('render:html', (html: { head: string[] }) => {
    html.head.push('<meta name="x-gym-plugin" content="loaded">')
  })
})
