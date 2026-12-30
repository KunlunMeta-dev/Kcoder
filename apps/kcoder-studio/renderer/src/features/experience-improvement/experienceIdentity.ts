import { sha256 } from '@noble/hashes/sha2.js'
import { createRandomUuid } from '../../lib/random-id.ts'

const key = 'kcoder-studio:experience-installation-id-v1'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i

export interface ExperienceIdentity {
  installationId: string
  sessionId: string
  persistent: boolean
  identify(scope: string): string
}

export function createExperienceIdentity(storage?: Pick<Storage, 'getItem' | 'setItem'>): ExperienceIdentity {
  let installationId = createRandomUuid(), persistent = false
  try {
    const existing = storage?.getItem(key)
    if (existing && uuid.test(existing)) installationId = existing
    else storage?.setItem(key, installationId)
    persistent = Boolean(storage)
  } catch { /* Unavailable Storage gives this page an ephemeral anonymous identity. */ }
  const cache = new Map<string, string>()
  return { installationId, sessionId: createRandomUuid(), persistent,
    identify(scope) {
      const cached = cache.get(scope)
      if (cached) return cached
      const bytes = sha256(new TextEncoder().encode(`${installationId}\0${scope}`)).slice(0, 16)
      bytes[6] = (bytes[6] & 15) | 0x80
      bytes[8] = (bytes[8] & 63) | 0x80
      const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
      const value = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
      if (cache.size >= 512) cache.delete(cache.keys().next().value!)
      cache.set(scope, value)
      return value
    },
  }
}
