import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import { workspaceCommit, workspaceDirectory } from '@/kcoder/gateway/runtime/teamHostedExecution'
import type {
  TeamWorkspaceAccess,
  TeamWorkspaceLayout,
  TeamWorkspacePreview,
} from '../../../../../shared/generated/contracts'

export type Choice = 'shared' | 'protected' | 'worktree'
export type Protection = {
  mode: Choice
  paths: Record<string, string>
  readOnly: Record<string, boolean>
  preview?: TeamWorkspacePreview
}
export const unprotected = (): Protection => ({ mode: 'shared', paths: {}, readOnly: {} })
export function fromLayout(layout: TeamWorkspaceLayout): Protection {
  return {
    mode: layout.mode,
    paths: Object.fromEntries(layout.members.map(row => [row.nodeId, row.directory ?? ''])),
    readOnly: Object.fromEntries(layout.members.map(row => [row.nodeId, row.readOnly])),
  }
}
export function proposedLayout(
  draft: Protection,
  graph: TeamGraph,
  retained?: TeamWorkspaceLayout
): TeamWorkspaceLayout | undefined {
  if (draft.mode === 'shared') return
  const members = graph.nodes.map(({ nodeId }): TeamWorkspaceAccess => {
    const p =
      draft.mode === 'protected' ? draft.paths[nodeId]?.trim().replaceAll('\\', '/') : undefined
    return { nodeId, readOnly: !!draft.readOnly[nodeId], ...(p && { directory: p }) }
  })
  return {
    mode: draft.mode,
    members,
    ...(retained?.mode === 'worktree' && { baseCommit: retained.baseCommit }),
    ...(!retained &&
      draft.mode === 'worktree' &&
      draft.preview?.graphId === graph.graphId &&
      draft.preview.graphRevision === graph.graphRevision && {
        baseCommit: draft.preview.baseCommit,
      }),
  }
}

export function layoutReady(
  layout: TeamWorkspaceLayout | undefined,
  draft: Protection,
  commands: Set<string>,
  retained?: TeamWorkspaceLayout
) {
  if (!layout) return !retained
  if (retained && retained.mode !== layout.mode) return false
  return (
    (layout.mode !== 'worktree' ||
      (!!retained &&
        workspaceCommit(layout.baseCommit) &&
        retained.baseCommit === layout.baseCommit) ||
      (workspaceCommit(layout.baseCommit) &&
        draft.preview?.git === true &&
        draft.preview.baseCommit === layout.baseCommit &&
        !draft.preview.dirty &&
        !draft.preview.pathTooLong)) &&
    layout.members.every(
      m =>
        (m.directory == null || workspaceDirectory(m.directory)) &&
        !(m.readOnly && commands.has(m.nodeId))
    )
  )
}

export function pickReady<T extends { nodeId: string }>(
  nodes: T[],
  slots: number,
  layout?: TeamWorkspaceLayout,
  active: string[] = []
) {
  if (layout?.mode !== 'protected') return nodes.slice(0, slots)
  const byId = new Map(layout.members.map(m => [m.nodeId, m]))
  const held = [...active]
  return nodes
    .filter(n => {
      const row = byId.get(n.nodeId)
      if (!row) return false
      if (
        held.some(id => {
          const other = byId.get(id)
          if (!other) return true
          if (row.readOnly && other.readOnly) return false
          const a = (row.directory ?? '').toLowerCase()
          const b = (other.directory ?? '').toLowerCase()
          return !a || !b || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
        })
      )
        return false
      held.push(n.nodeId)
      return true
    })
    .slice(0, slots)
}
