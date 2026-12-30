import { useId, useLayoutEffect, useSyncExternalStore } from 'react'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'

// The desktop queue remains the sole owner of bytes, acknowledgements and
// editor leases. A pane can offer a mount point, never a filesystem path.
export interface ExternalFileDock {
  view: 'browser' | 'files'
  title: string
  attach: (element: HTMLDivElement | null) => void
}

const listeners = new Set<() => void>()
let current: { request: ExternalFileDock; owner?: string } | null = null

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function snapshot() {
  return current
}

export function offerExternalFileDock(request: ExternalFileDock) {
  current = { request }
  listeners.forEach(notify => notify())
  return () => releaseExternalFileDock(request)
}

export function releaseExternalFileDock(request?: ExternalFileDock | null) {
  if (!request || current?.request !== request) return
  current = null
  listeners.forEach(notify => notify())
}

export function useExternalFileDock(
  enabled: boolean,
  canClaim: () => boolean
) {
  const active = useRetainedPageActive()
  const id = useId()
  const entry = useSyncExternalStore(subscribe, snapshot, () => null)
  useLayoutEffect(() => {
    if (!entry || entry !== current || !enabled || !active || entry.owner !== undefined || !canClaim()) return
    current = { request: entry.request, owner: id }
    listeners.forEach(notify => notify())
  }, [entry, id, enabled, active, canClaim])
  return entry?.owner === id ? entry.request : null
}
