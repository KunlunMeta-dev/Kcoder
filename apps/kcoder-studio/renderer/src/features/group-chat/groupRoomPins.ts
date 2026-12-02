import { useCallback, useSyncExternalStore } from 'react'
import { groupStorageKeys } from './groupStorageScope'

/**
 * Rooms the user pinned to the top of the list. A pin is a renderer preference keyed by the
 * room's stable ID within one account/workspace, independently of UI connection epochs.
 * Storage can be unavailable; pins then last for this window only.
 */
const PREFIX = 'kcoder.groupChat.pinnedRooms.v1:'
const storageKey = (scopeKey: string) => `${PREFIX}${scopeKey}`
const memory = new Map<string, readonly string[]>()
const listeners = new Set<() => void>()
const EMPTY: readonly string[] = []

function read(scopeKey: string | undefined, legacyScopeKey?: string): readonly string[] {
  if (!scopeKey) return EMPTY
  const cached = memory.get(scopeKey)
  if (cached) return cached
  let pins: readonly string[] = EMPTY
  try {
    const keys = groupStorageKeys(PREFIX, scopeKey, '', legacyScopeKey)
    const values: string[] = []
    for (const key of keys) {
      const raw = globalThis.localStorage?.getItem(key)
      if (raw === null) continue
      const value: unknown = raw ? JSON.parse(raw) : null
      if (Array.isArray(value)) values.push(...value.filter((id): id is string => typeof id === 'string'))
      // An existing stable value, including [], supersedes the old preferences.
      if (key === keys[0]) break
    }
    pins = [...new Set(values)]
  } catch {
    /* Unreadable storage leaves no pins. */
  }
  memory.set(scopeKey, pins)
  return pins
}

function write(scopeKey: string, pins: readonly string[]) {
  memory.set(scopeKey, pins)
  try {
    globalThis.localStorage?.setItem(storageKey(scopeKey), JSON.stringify(pins))
  } catch {
    /* The pin still holds for this window. */
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useGroupRoomPins(scopeKey: string | undefined, legacyScopeKey?: string) {
  const pins = useSyncExternalStore(subscribe, () => read(scopeKey, legacyScopeKey))
  const toggle = useCallback(
    (roomId: string) => {
      if (!scopeKey) return
      const current = read(scopeKey, legacyScopeKey)
      write(
        scopeKey,
        current.includes(roomId) ? current.filter(id => id !== roomId) : [roomId, ...current]
      )
    },
    [scopeKey, legacyScopeKey]
  )
  return { pins, toggle }
}

/** Pinned rooms first, most recently pinned on top; the rest keep the list's order. */
export function sortPinnedRooms<T extends { roomId: string }>(
  rooms: readonly T[],
  pins: readonly string[]
) {
  const rank = new Map(pins.map((id, index) => [id, index]))
  return [...rooms].sort(
    (left, right) =>
      (rank.get(left.roomId) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(right.roomId) ?? Number.MAX_SAFE_INTEGER)
  )
}
