import type { TeamAttempt, TeamGraph } from '@/kcoder/gateway/runtime/teamWork'

export type Progress = 'done' | 'check' | 'blocked' | 'active' | 'notStarted'

export function projectProgress(graph: TeamGraph) {
  const latest = new Map<string, TeamAttempt>()
  const ambiguous = new Set<string>()
  for (const attempt of graph.attempts) {
    const current = latest.get(attempt.nodeId)
    if (!current || current.generation < attempt.generation) {
      latest.set(attempt.nodeId, attempt)
      ambiguous.delete(attempt.nodeId)
    } else if (current.generation === attempt.generation) ambiguous.add(attempt.nodeId)
  }
  const counts: Record<Progress, number> = {
    done: 0,
    check: 0,
    blocked: 0,
    active: 0,
    notStarted: 0,
  }
  const rows = graph.nodes.map(node => {
    const attempt = latest.get(node.nodeId)
    let stage: Progress
    if (ambiguous.has(node.nodeId)) stage = 'check'
    else if (attempt?.state === 'verified') stage = 'done'
    else if (attempt?.state === 'failed' || attempt?.state === 'cancelled') stage = 'blocked'
    else if (attempt?.state === 'uncertain' || attempt?.state === 'reported') stage = 'check'
    else if (attempt && ['reserved', 'starting', 'running'].includes(attempt.state))
      stage = 'active'
    else if (
      node.dependsOn.some(id => latest.get(id)?.state !== 'verified' || ambiguous.has(id)) ||
      ['paused', 'stopped'].includes(graph.state)
    )
      stage = 'blocked'
    else if (['completed', 'waiting_review', 'needs_reconciliation'].includes(graph.state))
      stage = 'check'
    else stage = 'notStarted'
    counts[stage]++
    return { node, attempt: ambiguous.has(node.nodeId) ? undefined : attempt, stage }
  })
  return { rows, counts }
}

export function siteAttempts(graph: TeamGraph) {
  return projectProgress(graph).rows.flatMap(({ attempt }) =>
    attempt && (attempt.state === 'verified' || attempt.state === 'failed') ? [attempt] : []
  )
}
