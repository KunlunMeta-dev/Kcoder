import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'

const MAX_STORED_EXPANSION_STATES = 2000
const expansionStateByKey = new Map<string, boolean>()
const expansionStateListeners = new Set<() => void>()
const noSubscribe = () => () => {}
const emptySnapshot: ReadonlyMap<string, boolean> = new Map()
let expansionRevision = 0

function subscribeToExpansionChanges(listener: () => void) {
  expansionStateListeners.add(listener)
  return () => {
    expansionStateListeners.delete(listener)
  }
}

function snapshotReader(keys: readonly string[]) {
  let revision = -1
  let current = emptySnapshot
  return () => {
    if (revision === expansionRevision) return current
    revision = expansionRevision
    if (!keys.length || !expansionStateByKey.size) {
      current = emptySnapshot
      return current
    }
    const next = new Map<string, boolean>()
    let changed = false
    for (const key of keys) {
      const value = expansionStateByKey.get(key)
      if (value === undefined) continue
      next.set(key, value)
      if (current.get(key) !== value) changed = true
    }
    // Listener notifications are global. Preserve identity for unrelated folds.
    if (changed || current.size !== next.size) current = next.size ? next : emptySnapshot
    return current
  }
}

export function useProcessingExpansionSnapshot(keys: readonly string[]): ReadonlyMap<string, boolean> {
  const read = useMemo(() => snapshotReader(keys), [keys])
  return useSyncExternalStore(keys.length ? subscribeToExpansionChanges : noSubscribe, read, read)
}

type ExpansionUpdate = boolean | ((value: boolean) => boolean)

export function usePersistentProcessingExpansion(
  key: string | undefined,
  initialValue = false
): readonly [boolean, (update: ExpansionUpdate) => void] {
  const [localChoice, setLocalChoice] = useState<boolean | null>(null)
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => {}
      expansionStateListeners.add(listener)
      return () => expansionStateListeners.delete(listener)
    },
    [key]
  )
  const getSnapshot = useCallback(() => readExpansionState(key, initialValue), [initialValue, key])
  const persistedExpanded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const expanded = key ? persistedExpanded : localChoice ?? initialValue

  const setPersistentExpanded = useCallback(
    (update: ExpansionUpdate) => {
      if (!key) {
        setLocalChoice(current => {
          const expanded = current ?? initialValue
          return typeof update === 'function' ? update(expanded) : update
        })
        return
      }

      const current = readExpansionState(key, initialValue)
      const next = typeof update === 'function' ? update(current) : update
      rememberExpansionState(key, next)
      emitExpansionStateChange()
    },
    [initialValue, key]
  )

  return [expanded, setPersistentExpanded]
}

export function clearPersistentProcessingExpansions() {
  if (expansionStateByKey.size === 0) return
  expansionStateByKey.clear()
  emitExpansionStateChange()
}

function readExpansionState(key: string | undefined, initialValue: boolean): boolean {
  if (!key) return initialValue
  return expansionStateByKey.get(key) ?? initialValue
}

function rememberExpansionState(key: string, value: boolean) {
  if (!expansionStateByKey.has(key) && expansionStateByKey.size >= MAX_STORED_EXPANSION_STATES) {
    const oldestKey = expansionStateByKey.keys().next().value
    if (oldestKey) expansionStateByKey.delete(oldestKey)
  }
  expansionStateByKey.set(key, value)
}

function emitExpansionStateChange() {
  expansionRevision++
  for (const listener of Array.from(expansionStateListeners)) {
    listener()
  }
}
