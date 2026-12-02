/**
 * Live Knowledge Hub answers of this renderer: one shared chat store fed by the Gateway's
 * `knowledgeHub/chat/event` notifications. See `shared/knowledgeHubChatStore.ts`.
 */
import { useSyncExternalStore } from 'react'
import { subscribeKnowledgeHubChatEvent } from '@/kcoder/gatewayKnowledgeHub'
import {
  createKnowledgeHubChatStore,
  type KnowledgeHubChatTurn,
  type KnowledgeHubChatTurnInit,
} from '../../../../shared/knowledgeHubChatStore'

export {
  applyChatEvent,
  chatTurnKey,
  isLiveTurn,
  type KnowledgeHubChatTurn,
  type KnowledgeHubChatTurnStatus,
} from '../../../../shared/knowledgeHubChatStore'

const store = createKnowledgeHubChatStore()
let unsubscribe: (() => void) | null = null

/** Start receiving `knowledgeHub/chat/event` notifications; idempotent. */
export function ensureKnowledgeHubChatEvents() {
  unsubscribe ??= subscribeKnowledgeHubChatEvent(store.receive)
}

export function getKnowledgeHubChatTurn(key: string): KnowledgeHubChatTurn | null {
  return store.get(key)
}

/** A new local turn for a question or an attach; replaces a finished turn of the session. */
export function beginKnowledgeHubChatTurn(init: KnowledgeHubChatTurnInit): KnowledgeHubChatTurn {
  return store.begin(init)
}

/** Bind an accepted stream to its turn and replay events that arrived first. */
export function bindKnowledgeHubChatStream(key: string, streamId: string) {
  store.bind(key, streamId)
}

export function updateKnowledgeHubChatTurn(
  key: string,
  change: (turn: KnowledgeHubChatTurn) => KnowledgeHubChatTurn
) {
  store.update(key, change)
}

export function dropKnowledgeHubChatTurn(key: string) {
  store.drop(key)
}

export function useKnowledgeHubChatTurn(key: string | null): KnowledgeHubChatTurn | null {
  return useSyncExternalStore(
    store.subscribe,
    () => (key ? store.get(key) : null),
    () => null
  )
}

/** Live turns of one connection, for session-list badges. */
export function liveKnowledgeHubChatSessions(serverId: string, connectionId: string): Set<string> {
  return store.liveSessions(serverId, connectionId)
}

/** Re-render on any store change, e.g. for session-list badges. */
export function useKnowledgeHubChatVersion(): number {
  return useSyncExternalStore(store.subscribe, store.version, () => 0)
}

/** Remembered session per connection workspace: a per-client view preference only. */
export function rememberedChatSession(scope: string): string | null {
  return store.rememberedSession(scope)
}

export function rememberChatSession(scope: string, sessionId: string | null) {
  store.rememberSession(scope, sessionId)
}

/** Test hook: reset module state between cases. */
export function resetKnowledgeHubChatStoreForTests() {
  store.reset()
}
