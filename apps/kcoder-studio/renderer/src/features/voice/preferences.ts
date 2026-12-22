import { useSyncExternalStore } from 'react'
import { getRuntimeConfig } from '@/config/runtime'

export type VoiceLanguage = 'auto' | 'zh' | 'en' | 'ui'
export interface VoicePreferences {
  language: VoiceLanguage
  asr: string
  tts: string
  autoRead: boolean
  voice: string
  model: string
  speed: number
}

const basePath = typeof window === 'undefined'
  ? ''
  : getRuntimeConfig().appBasePath || location.pathname.match(/^\/g\/[^/]+/)?.[0] || ''
const key = 'kcoder.studio.voice.v1:' + basePath
const defaults: VoicePreferences = {
  language: 'auto',
  asr: '',
  tts: '',
  autoRead: false,
  voice: '',
  model: '',
  speed: 1,
}
const listeners = new Set<() => void>()
let stored: string | null = null
let preferences = defaults

function refresh() {
  try {
    const current = localStorage.getItem(key)
    if (current === stored) return
    stored = current
    const value = JSON.parse(current ?? '{}')
    preferences = {
      language: ['ui', 'en', 'zh'].includes(value.language) ? value.language : 'auto',
      asr: typeof value.asr === 'string' ? value.asr : '',
      tts: typeof value.tts === 'string' ? value.tts : '',
      autoRead: value.autoRead === true,
      voice: typeof value.voice === 'string' ? value.voice : '',
      model: typeof value.model === 'string' ? value.model : '',
      speed: [0.75, 1, 1.25, 1.5, 2].includes(value.speed) ? value.speed : 1,
    }
  } catch {
    stored = null
    preferences = defaults
  }
}

refresh()
function notify() {
  listeners.forEach(listener => listener())
}
function sync(event: StorageEvent) {
  if (event.key !== key && event.key !== null) return
  refresh()
  notify()
}
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener('storage', sync)
    refresh()
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.removeEventListener('storage', sync)
  }
}
export function saveVoicePreferences(patch: Partial<VoicePreferences>) {
  refresh()
  const next = { ...preferences, ...patch }
  const serialized = JSON.stringify(next)
  localStorage.setItem(key, serialized)
  stored = serialized
  preferences = next
  notify()
}
export const getVoicePreferences = () => preferences
export function useVoicePreferences() {
  return useSyncExternalStore(subscribe, getVoicePreferences, () => defaults)
}
