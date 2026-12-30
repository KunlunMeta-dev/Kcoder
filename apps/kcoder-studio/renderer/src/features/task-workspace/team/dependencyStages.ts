import type { TeamNode } from '@/kcoder/gateway/runtime/teamWork'

// The host decides ordering. A rank groups tasks that need not wait for each
// other, without inventing an edge between consecutive entries in that order.
export function dependencyStages(nodes: Pick<TeamNode, 'nodeId' | 'dependsOn'>[], order: string[]) {
  if (!order.length || order.length !== nodes.length) return
  const byId = new Map(nodes.map(n => [n.nodeId, n]))
  const ranks = new Map<string, number>()
  const groups: string[][] = []
  for (const id of order) {
    const node = byId.get(id)
    if (!node || ranks.has(id)) return
    let rank = 0
    for (const prerequisite of node.dependsOn) {
      const previous = ranks.get(prerequisite)
      if (previous === undefined) return
      rank = Math.max(rank, previous + 1)
    }
    ranks.set(id, rank)
    ;(groups[rank] ??= []).push(id)
  }
  return groups
}

// Local-only preview. It cannot authorize a save or replace server validation.
export function draftStages(nodes: Pick<TeamNode, 'nodeId' | 'dependsOn' | 'priority'>[]) {
  const rank = { high: 0, normal: 1, low: 2 }
  const visited = new Set<string>()
  const stages: string[][] = []
  while (visited.size < nodes.length) {
    const next = nodes.filter(
      n => !visited.has(n.nodeId) && n.dependsOn.every(id => visited.has(id))
    )
    if (!next.length) return
    next.sort(
      (a, b) =>
        rank[a.priority ?? 'normal'] - rank[b.priority ?? 'normal'] ||
        (a.nodeId === b.nodeId ? 0 : a.nodeId < b.nodeId ? -1 : 1)
    )
    stages.push(next.map(n => n.nodeId))
    next.forEach(n => visited.add(n.nodeId))
  }
  return stages
}

// Intentionally add explicit edges only when the user chooses a single writer.
// Keep visible row order for ties and never delete an existing prerequisite.
export function serializeIndependentTasks(nodes: TeamNode[]) {
  const levels = draftStages(nodes)
  if (!levels?.some(level => level.length > 1)) return
  const remaining = new Set(nodes.map(n => n.nodeId))
  const rank = { high: 0, normal: 1, low: 2 }
  const previous = new Map<string, string>()
  let last: string | undefined
  while (remaining.size) {
    const ready = nodes
      .filter(n => remaining.has(n.nodeId) && n.dependsOn.every(id => !remaining.has(id)))
      .sort((a, b) => rank[a.priority ?? 'normal'] - rank[b.priority ?? 'normal'])
    const next = ready[0]
    if (!next) return
    if (last) previous.set(next.nodeId, last)
    last = next.nodeId
    remaining.delete(last)
  }
  const result = nodes.map(n => {
    const before = previous.get(n.nodeId)
    return before && !n.dependsOn.includes(before)
      ? { ...n, dependsOn: [...n.dependsOn, before] }
      : n
  })
  if (result.reduce((sum, n) => sum + n.dependsOn.length, 0) > 128) return
  return result
}
