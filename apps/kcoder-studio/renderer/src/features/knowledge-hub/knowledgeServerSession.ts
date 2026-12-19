import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  knowledgeHubApi,
  knowledgeServerSessionApi,
  type KnowledgeHubConnection,
  type KnowledgeHubSessionScope,
} from '@/kcoder/knowledgeHubApi'

/** The session the composer belongs to. `taskId` is null for a draft without a thread. */
export interface KnowledgeServerComposerTarget {
  serverId: string
  taskId: string | null
  threadId: string | null
  /** Changes whenever the target, account or workspace scope changes. */
  ownerKey: string
  isCurrent: () => boolean
  draftSelection?: KnowledgeHubSessionScope[]
  onDraftSelectionChange?: (selection: KnowledgeHubSessionScope[]) => void
}

export interface KnowledgeServerAvailability {
  ownerKey: string
  supported: boolean
  connections: KnowledgeHubConnection[]
  selection: KnowledgeHubSessionScope[]
}

export function selectedKbCount(selection: KnowledgeHubSessionScope[]): number {
  return selection.reduce((total, scope) => total + scope.kbIds.length, 0)
}

export function knowledgeServerComposerTargetKey(target: KnowledgeServerComposerTarget): string {
  return `${target.serverId}\0${target.ownerKey}\0${target.taskId ?? ''}\0${target.threadId ?? ''}`
}

/** Replace the knowledge bases chosen for one connection workspace; other scopes stay. */
export function withScopeSelection(
  selection: KnowledgeHubSessionScope[],
  connectionId: string,
  workspaceId: string,
  kbIds: string[]
): KnowledgeHubSessionScope[] {
  const others = selection.filter(
    scope => scope.connectionId !== connectionId || scope.workspaceId !== workspaceId
  )
  return kbIds.length > 0
    ? [...others, { connectionId, workspaceId, kbIds: [...new Set(kbIds)].sort() }]
    : others
}

/**
 * Whether the composer can offer knowledge base selection: the target negotiated
 * `knowledgeHubAgentToolV1` and has an active connection. Read when the menu opens.
 */
export function useKnowledgeServerAvailability(
  target: KnowledgeServerComposerTarget | undefined,
  enabled: boolean
) {
  const [state, setState] = useState<KnowledgeServerAvailability | null>(null)
  const latest = useRef(target)
  useLayoutEffect(() => {
    latest.current = target
  })
  const ownerKey = target ? knowledgeServerComposerTargetKey(target) : null
  useEffect(() => {
    if (!enabled || !target || !ownerKey || !target.isCurrent()) return
    let live = true
    const issued = target
    const current = () => {
      const active = latest.current
      return live && issued.isCurrent() && active?.isCurrent() &&
        knowledgeServerComposerTargetKey(active) === ownerKey
    }
    const session = issued.taskId
      ? knowledgeServerSessionApi.read(issued.serverId, issued.taskId, issued.threadId ?? '')
      : knowledgeServerSessionApi.status(issued.serverId)
    Promise.all([
      session,
      knowledgeHubApi
        .listConnections(issued.serverId)
        .then(result => result.connections)
        .catch(() => [] as KnowledgeHubConnection[]),
    ])
      .then(([status, connections]) => {
        if (!current()) return
        setState({
          ownerKey,
          supported: status.supported,
          connections: connections.filter(connection => connection.state === 'active'),
          selection: issued.taskId === null ? [] : status.selection,
        })
      })
      .catch(() => {
        if (current()) setState({ ownerKey, supported: false, connections: [], selection: [] })
      })
    return () => {
      live = false
    }
    // `target` is read through `latest`; its identity is captured by ownerKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ownerKey])
  const view = state && state.ownerKey === ownerKey && target?.isCurrent() ? state : null
  const applySelection = (selection: KnowledgeHubSessionScope[]) =>
    setState(previous => (previous && previous.ownerKey === ownerKey ? { ...previous, selection } : previous))
  return { availability: view, applySelection }
}

/** The composer's session for knowledge base selection; absent without a known target. */
export function knowledgeServerComposerTarget(
  targetId: string | undefined,
  task: { deviceId: string; taskId: string; threadId?: string | null } | null | undefined,
  scope: { key: string; isCurrent: () => boolean }
): KnowledgeServerComposerTarget | undefined {
  if (!targetId) return undefined
  // A task on another target than the composer scope has no matching ownership fence.
  if (task && task.deviceId !== targetId) return undefined
  return {
    serverId: targetId,
    taskId: task?.taskId ?? null,
    threadId: task?.threadId ?? null,
    ownerKey: scope.key,
    isCurrent: scope.isCurrent,
  }
}
