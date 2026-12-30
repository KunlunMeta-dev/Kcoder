import type { KnowledgeHubChatSession, KnowledgeHubChatSessionListResult } from './generated/contracts'
import { compareKnowledgeHubScope, type KnowledgeHubFailure, type KnowledgeHubRequestFence, type KnowledgeHubViewScope } from './knowledgeHubLogic'

type SessionPage = { items: KnowledgeHubChatSession[]; next: string | null }
type SessionListState = {
  page: SessionPage | null
  loading: boolean
  failure: { cause: KnowledgeHubFailure; cursor: string | null } | null
}

function mergeSessions(first: KnowledgeHubChatSession[], following: KnowledgeHubChatSession[]) {
  const byId = new Map(first.map(session => [session.id, session]))
  for (const session of following) {
    if (!byId.has(session.id)) byId.set(session.id, session)
  }
  return [...byId.values()]
}

/** One client-side projection for the current target, connection, workspace and revision. */
export function createKnowledgeHubSessionPager(view: KnowledgeHubViewScope) {
  let snapshot: SessionListState = { page: null, loading: false, failure: null }
  let pending: { cursor: string | null } | null = null
  const consumed = new Set<string>()
  const listeners = new Set<() => void>()

  const publish = (state: SessionListState) => {
    snapshot = state
    for (const listener of listeners) listener()
  }

  const load = async (
    cursor: string | null,
    scope: KnowledgeHubRequestFence,
    fetchPage: (cursor: string | null) => Promise<KnowledgeHubChatSessionListResult>,
    report: (cause: unknown, scope: KnowledgeHubRequestFence) => KnowledgeHubFailure | null
  ) => {
    if (!scope.current()) return
    if (cursor === null ? pending?.cursor === null : pending || cursor !== snapshot.page?.next) return
    const request = { cursor }
    pending = request
    publish({ ...snapshot, loading: true })
    try {
      const result = await fetchPage(cursor)
      if (pending !== request || !scope.accept(result) || compareKnowledgeHubScope(view, result) !== 'current') return
      const previous = snapshot.page
      if (cursor !== null) consumed.add(cursor)
      const next = result.nextCursor ?? null
      const page = {
        items: cursor === null
          ? mergeSessions(result.items, consumed.size ? previous?.items ?? [] : [])
          : mergeSessions(previous?.items ?? [], result.items),
        next: cursor === null && consumed.size
          ? previous?.next ?? null
          : next && !consumed.has(next) ? next : null,
      }
      publish({ page, loading: false, failure: null })
    } catch (cause) {
      if (pending !== request) return
      const failure = report(cause, scope)
      if (failure) publish({ ...snapshot, failure: { cause: failure, cursor } })
    } finally {
      if (pending === request) {
        pending = null
        if (snapshot.loading) publish({ ...snapshot, loading: false })
      }
    }
  }

  const updateItems = (update: (items: KnowledgeHubChatSession[]) => KnowledgeHubChatSession[]) => {
    // An older list receipt can precede the acknowledged creation or deletion.
    pending = null
    publish({ ...snapshot, loading: false, page: {
      items: update(snapshot.page?.items ?? []), next: snapshot.page?.next ?? null,
    } })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load,
    updateItems,
  }
}
