import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import { validTeamSuggestion } from '../../../../../shared/teamSuggestion.mjs'
import { draftStages } from './dependencyStages'
import { projectProgress } from './projectProgressModel'

export type CoordinationMode = 'off' | 'suggest' | 'limited'
export type Proposal = {
  source: 'split' | 'priority' | 'model'
  objective: string
  changes: string[]
  expected?: Array<
    Pick<TeamNode, 'nodeId'> & Partial<Pick<TeamNode, 'title' | 'priority' | 'dependsOn'>>
  >
  choice: 'draft' | 'declined' | 'automatic' | 'undone' | 'invalid' | 'unknown' | 'unchanged'
}

export function selectedProposal(row: Proposal, saved: Pick<TeamGraph, 'nodes' | 'title'>) {
  if (!row.expected?.length || (row.choice !== 'draft' && row.choice !== 'automatic'))
    return row.choice
  const matches =
    row.objective === saved.title &&
    row.expected.every(change => {
      const node = saved.nodes.find(n => n.nodeId === change.nodeId)
      return (
        node &&
        (change.priority === undefined || change.priority === node.priority) &&
        (change.title === undefined || change.title === node.title) &&
        (!change.dependsOn || change.dependsOn.every(id => node.dependsOn.includes(id)))
      )
    })
  return matches ? 'selected' : 'revised'
}

// Compare source identities locally. Only the native owner can confirm
// current source requirements and admit another model request.
export function proposalKey(title: string, nodes: TeamNode[], label: (node: TeamNode) => string) {
  const ordered = nodes.toSorted((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
  return JSON.stringify([
    title.trim(),
    ordered.map(n => [
      n.nodeId,
      n.sourceThreadId,
      n.workId,
      n.scopeRef,
      label(n).trim(),
      n.expert?.id,
      n.expert?.version,
      n.expert?.definitionSha256,
      n.dependsOn.toSorted(),
    ]),
  ])
}

// Older hosts may return only proposed edges. Require the original identities,
// then validate the union so no existing dependency can be removed or reversed.
export function mergeSuggestion(original: TeamNode[], reply: unknown) {
  if (!validTeamSuggestion(original, reply)) return
  const changes: [string, string][] = []
  const nodes = original.map((n, index) => {
    const extra = reply.nodes[index].dependsOn.filter(id => !n.dependsOn.includes(id))
    for (const id of extra) changes.push([id, n.nodeId])
    return extra.length ? { ...n, dependsOn: [...n.dependsOn, ...extra] } : n
  })
  if (
    changes.length > 8 ||
    nodes.reduce((sum, n) => sum + n.dependsOn.length, 0) > 128 ||
    !draftStages(nodes)
  )
    return
  return { nodes, changes }
}

// Boost a single root only if it unblocks more work than its peers. Explicit
// priorities and reserved or submitted members are never retargeted.
export function prioritySuggestion(nodes: TeamNode[], locked: readonly string[] = []) {
  if (!draftStages(nodes)) return
  const roots = nodes.filter(n => !n.dependsOn.length && !locked.includes(n.nodeId))
  if (roots.length < 2 || roots.some(n => n.priority || n.expert)) return
  const candidates = roots
    .map(node => ({
      node,
      dependents: nodes.filter(
        n => !locked.includes(n.nodeId) && n.dependsOn.includes(node.nodeId)
      ),
    }))
    .sort((a, b) => b.dependents.length - a.dependents.length)
  const first = candidates[0]
  if (first.dependents.length === candidates[1].dependents.length) return
  return first
}

// This is a read-only explanation. Only the host may dispatch a member,
// retry an attempt or release work held by an approval or delivery check.
export function handoffAdvice(graph: TeamGraph, execution?: ProjectTurn) {
  const verified = new Set<string>()
  const failed: TeamNode[] = []
  const unknown: TeamNode[] = []
  const awaiting: TeamNode[] = []
  const candidates: TeamNode[] = []
  const checks: {
    node: TeamNode
    check: NonNullable<ProjectTurn['members'][number]['verification']>
  }[] = []
  const reports: { node: TeamNode; generation: number }[] = []
  if (execution) {
    for (const node of graph.nodes) {
      const rows = execution.members.filter(m => m.nodeId === node.nodeId)
      const member = rows.length === 1 ? rows[0] : undefined
      const check = member?.verification
      if (!member || member.state === 'unknown') unknown.push(node)
      else if (member.state === 'failed' || member.state === 'interrupted') failed.push(node)
      else if (member.state === 'completed') {
        const missingProof =
          check?.status === 'verified' &&
          ((!check.file && !check.command) ||
            (!!check.file && !/^[a-f0-9]{64}$/.test(check.digest ?? '')) ||
            (!!check.command && check.exitCode !== 0))
        if (execution.hosted && (!member.address?.threadId || !member.turnId || missingProof)) {
          unknown.push(node)
          continue
        }
        if (check) checks.push({ node, check })
        if (check && check.status !== 'verified') awaiting.push(node)
        else verified.add(node.nodeId)
      } else if (member.state === 'ready' && !member.turnId) candidates.push(node)
    }
  } else {
    for (const { node, attempt, stage } of projectProgress(graph).rows) {
      if (stage === 'done' && attempt) {
        verified.add(node.nodeId)
        reports.push({ node, generation: attempt.generation })
      } else if (attempt?.state === 'failed' || attempt?.state === 'cancelled') failed.push(node)
      else if (attempt?.state === 'reported') awaiting.push(node)
      else if (stage === 'check') unknown.push(node)
      else if (!attempt) candidates.push(node)
    }
  }
  const blocked = new Set([...failed, ...unknown, ...awaiting].map(n => n.nodeId))
  for (const id of blocked) {
    for (const n of graph.nodes) if (n.dependsOn.includes(id)) blocked.add(n.nodeId)
  }
  const held = graph.nodes.filter(n => n.dependsOn.some(id => blocked.has(id)))
  const uncertain =
    unknown.length > 0 ||
    (execution
      ? !!execution.legacy ||
        ['unknown', 'rechecking', 'stopping', 'stopped'].includes(execution.state)
      : ['stopped', 'completed', 'needs_reconciliation', 'waiting_review'].includes(graph.state))
  const alternatives = uncertain
    ? []
    : candidates.filter(n => n.dependsOn.every(id => verified.has(id)))
  const handoffs = graph.nodes.filter(
    n => !verified.has(n.nodeId) && n.dependsOn.length && !blocked.has(n.nodeId)
  )
  return { failed, unknown, awaiting, held, alternatives, handoffs, checks, reports }
}
