import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'

export interface PausedEdit {
  runId: string
  runRevision?: string
  locked: string[]
  fixedMembers: boolean
  canReviseLayout?: boolean
}

export function pausedEdit(turn?: ProjectTurn): PausedEdit | undefined {
  if (
    !turn?.hosted ||
    turn.recoveryRequired ||
    !turn.runId ||
    turn.state !== 'paused' ||
    !turn.canStart ||
    turn.scheduled ||
    turn.legacy ||
    turn.members.some(m => ['running', 'unknown'].includes(m.state))
  )
    return
  return {
    runId: turn.runId,
    runRevision: turn.runRevision,
    locked: turn.members
      .filter(
        m => m.address || m.turnId || m.verification || !['ready', 'blocked'].includes(m.state)
      )
      .map(m => m.nodeId),
    fixedMembers: !!turn.layout,
    canReviseLayout: !!turn.layout && turn.revisionSupported === true,
  }
}

// A read of a draft graph alone cannot distinguish a paused workspace run
// from a project that was never started. Require the matching execution view.
export function editForComparison(
  graph: TeamGraph,
  turn: ProjectTurn,
  previous?: PausedEdit
): { paused?: PausedEdit } | undefined {
  if (
    !turn.hosted ||
    turn.scheduled ||
    turn.legacy ||
    !turn.canStart ||
    turn.members.length !== graph.nodes.length ||
    turn.members.some((m, i) => graph.nodes[i].nodeId !== m.nodeId)
  )
    return
  if (!previous) {
    if (
      !turn.runId &&
      turn.state === 'ready' &&
      !turn.layout &&
      turn.members.every(
        m => !m.address && !m.turnId && !m.verification && ['ready', 'blocked'].includes(m.state)
      )
    )
      return {}
    return
  }
  const paused = pausedEdit(turn)
  if (
    paused &&
    paused.runId === previous.runId &&
    paused.fixedMembers === previous.fixedMembers &&
    previous.locked.every(id => paused.locked.includes(id))
  )
    return { paused }
}
