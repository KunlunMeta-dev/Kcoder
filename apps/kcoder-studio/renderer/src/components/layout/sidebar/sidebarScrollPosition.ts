import type { RuntimeTaskAddress } from '@/types/api'
import { createContext, type RefObject } from 'react'

export interface SidebarScrollPosition {
  scope: string
  top: number
}

export const SidebarScrollPositionContext = createContext<RefObject<SidebarScrollPosition | null> | null>(null)

// Workbench retains the address object passed on open. Key the pointer gesture
// to that request so later navigation to the same task can still reveal it.
const pointerOpenedTasks = new WeakSet<RuntimeTaskAddress>()

export function markSidebarPointerTaskOpen(address: RuntimeTaskAddress) {
  pointerOpenedTasks.add(address)
}

export function wasSidebarPointerTaskOpen(address: RuntimeTaskAddress | null | undefined) {
  return Boolean(address && pointerOpenedTasks.has(address))
}
