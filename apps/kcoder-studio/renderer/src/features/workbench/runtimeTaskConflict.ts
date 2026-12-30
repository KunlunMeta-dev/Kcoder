import { useSyncExternalStore } from 'react'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import type { RuntimeTaskAddress } from '@/types/api'
import { cacheRuntimeConversationMessages } from './runtimeConversationCache'

// A denial belongs to this workbench and account. It carries no permission
// to load a transcript, even after a different pane has successfully retried.
type Conflict = {
  current: (deviceId: string) => boolean
  reason: 'ambiguous' | 'unverified'
}
const conflicts = new WeakMap<object, Map<string, Conflict>>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const key = (address: RuntimeTaskAddress) => JSON.stringify([address.deviceId, address.taskId])

export function isTaskIndexConflict(error: unknown) {
  return (error instanceof Error ? error.message : error) === 'ORIGINAL_TASK_INDEX_AMBIGUOUS'
}

export function taskIndexConflict(owner: object, address?: RuntimeTaskAddress | null) {
  if (!address) return
  const conflict = conflicts.get(owner)?.get(key(address))
  return conflict?.current(address.deviceId) ? conflict : undefined
}

export function useTaskIndexConflict(owner: object, address?: RuntimeTaskAddress | null) {
  const snapshot = () => taskIndexConflict(owner, address)
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

export function taskIndexNotice(conflict: Conflict | undefined) {
  return conflict?.reason === 'unverified' ? 'peerMessages.unverifiedSession' : 'peerMessages.ambiguousSession'
}

// An incomplete read cannot establish a workspace. It also says nothing
// about delivery of any input that was submitted before this read.
export function recordTaskIndexReadFailure(owner: object, address: RuntimeTaskAddress, error: unknown) {
  if (isTaskIndexConflict(error)) return markTaskIndexConflict(owner, address)
  const code = error instanceof Error ? error.message : error
  if (code === 'ORIGINAL_TASK_INDEX_UNAVAILABLE' || code === 'THREAD_WORKSPACE_LOOKUP_UNAVAILABLE') {
    if (taskIndexConflict(owner, address)?.reason === 'ambiguous') return
    markTaskIndexConflict(owner, address, 'unverified')
  }
}

export function markTaskIndexConflict(owner: object, address: RuntimeTaskAddress, reason: Conflict['reason'] = 'ambiguous') {
  const entries = conflicts.get(owner) ?? new Map<string, Conflict>()
  entries.set(key(address), { current: captureAccountContextRevision(), reason })
  conflicts.set(owner, entries)
  // Keep drafts, original client message IDs and their delivery receipts.
  cacheRuntimeConversationMessages(address, [])
  for (const listener of listeners) listener()
}

export function resolveTaskIndexConflict(owner: object, address: RuntimeTaskAddress, observed: Conflict) {
  if (taskIndexConflict(owner, address) !== observed) return
  conflicts.get(owner)?.delete(key(address))
  for (const listener of listeners) listener()
}
