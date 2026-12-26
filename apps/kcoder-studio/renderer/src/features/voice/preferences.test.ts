import { afterEach, expect, it, vi } from 'vitest'

const namespace = 'kcoder.studio.voice.v1:'
const base = document.createElement('meta')
base.name = 'kcoder-app-base-path'

afterEach(() => {
  base.remove()
  localStorage.clear()
  vi.resetModules()
})

it('scopes voice preferences to the configured Gateway base, including custom reverse proxy paths', async () => {
  base.content = '/tools/alpha/'
  document.head.append(base)
  const first = await import('./preferences')
  first.saveVoicePreferences({ asr: 'LOCAL', tts: 'PLAYER', autoRead: true })
  expect(localStorage.getItem(namespace)).toBeNull()
  vi.resetModules()
  base.content = '/tools/beta'
  const second = await import('./preferences')
  expect(second.getVoicePreferences()).toMatchObject({ asr: '', tts: '', autoRead: false })
  second.saveVoicePreferences({ tts: 'DIFFERENT' })
  vi.resetModules()
  base.content = '/tools/alpha'
  const restored = await import('./preferences')
  expect(restored.getVoicePreferences()).toMatchObject({ asr: 'LOCAL', tts: 'PLAYER', autoRead: true })
})

it('retains existing relay preferences and merges another tab’s choice before saving', async () => {
  base.content = '/g/team'
  document.head.append(base)
  const key = namespace + '/g/team'
  localStorage.setItem(key, JSON.stringify({ asr: 'ONE', autoRead: true }))
  const prefs = await import('./preferences')
  expect(prefs.getVoicePreferences()).toMatchObject({ asr: 'ONE', autoRead: true })
  localStorage.setItem(key, JSON.stringify({ asr: 'TWO', autoRead: false }))
  prefs.saveVoicePreferences({ speed: 1.5 })
  expect(prefs.getVoicePreferences()).toMatchObject({ asr: 'TWO', autoRead: false, speed: 1.5 })
})
