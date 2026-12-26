import { createContext, useContext, useSyncExternalStore } from 'react'
import { navigateTo } from '@/lib/navigation'

/**
 * A request to show one cited chunk in the Knowledge Hub page. It carries only identifiers
 * resolved by the target (`citation/resolve`); the page reads the document again itself.
 */
export interface KnowledgeHubOpenRequest {
  id: number
  serverId: string
  connectionId: string
  workspaceId: string
  kbId: string
  docId: string
  chunkId: string
  chunkIndex: number
}

let pending: KnowledgeHubOpenRequest | null = null
let sequence = 0
const listeners = new Set<() => void>()

function publish() {
  for (const listener of [...listeners]) listener()
}

/** Queue the request and switch to the Knowledge Hub page, which consumes it once. */
export function openKnowledgeHubCitation(request: Omit<KnowledgeHubOpenRequest, 'id'>) {
  pending = { ...request, id: ++sequence }
  publish()
  navigateTo('/knowledge-hub')
}

export function peekKnowledgeHubOpenRequest(): KnowledgeHubOpenRequest | null {
  return pending
}

/** Remove the request once its view consumed or rejected it; a newer request stays. */
export function consumeKnowledgeHubOpenRequest(id: number) {
  if (pending?.id !== id) return
  pending = null
  publish()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useKnowledgeHubOpenRequest(): KnowledgeHubOpenRequest | null {
  return useSyncExternalStore(subscribe, peekKnowledgeHubOpenRequest, peekKnowledgeHubOpenRequest)
}

/** Runtime target of the conversation being rendered; citations resolve against it. */
export const KnowledgeServerTargetContext = createContext<string | null>(null)

export function useKnowledgeServerTarget(): string | null {
  return useContext(KnowledgeServerTargetContext)
}
