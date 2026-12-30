import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import { reservedMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import { draftStages } from './dependencyStages'
import type { PausedEdit } from './draftEdit'

export type DraftPlan = Pick<TeamGraph, 'title' | 'nodes'>
export type MergeChoice = 'mine' | 'latest'
export interface DraftConflict {
  id: string
  field: 'title' | 'task' | 'priority' | 'membership'
  name?: string
  base?: string | TeamNode
  mine?: string | TeamNode
  latest?: string | TeamNode
}
type Issue = 'missing' | 'cycle' | 'size' | 'invalid' | 'locked' | 'layout'

const validLabel = (s?: string | null) =>
  !!s?.trim() && !/\p{Cc}/u.test(s) && new TextEncoder().encode(s).length <= 512

function check(plan: DraftPlan): Issue | undefined {
  const { nodes } = plan
  if (
    !nodes.length ||
    nodes.length > 32 ||
    nodes.reduce((n, row) => n + row.dependsOn.length, 0) > 128
  )
    return 'size'
  const ids = new Set(nodes.map(n => n.nodeId))
  // This editor owns reserved slots only. A changed binding or pinned expert
  // requires a new authorization decision and cannot be carried by a merge.
  if (
    !validLabel(plan.title) ||
    ids.size !== nodes.length ||
    nodes.some(
      n =>
        !reservedMember(n) ||
        !/^[A-Za-z0-9_-]{1,123}$/.test(n.nodeId) ||
        n.expert ||
        !validLabel(n.title) ||
        !['normal', 'low', 'high'].includes(n.priority ?? 'normal') ||
        new Set(n.dependsOn).size !== n.dependsOn.length
    )
  )
    return 'invalid'
  if (nodes.some(n => n.dependsOn.some(id => !ids.has(id)))) return 'missing'
  if (!draftStages(nodes)) return 'cycle'
}

function unchanged(left: TeamNode, right?: TeamNode) {
  return (
    left.nodeId === right?.nodeId &&
    left.title === right.title &&
    left.priority === right.priority &&
    left.dependsOn.length === right.dependsOn.length &&
    left.dependsOn.every((id, i) => id === right.dependsOn[i])
  )
}

export function mergeDraft(
  base: DraftPlan,
  mine: DraftPlan,
  latest: DraftPlan,
  choices: ReadonlyMap<string, MergeChoice> = new Map(),
  paused?: PausedEdit
) {
  const conflicts: DraftConflict[] = []
  const issue = check(base) ?? check(mine) ?? check(latest)
  if (issue) return { issue, conflicts, unresolved: 0, draft: mine }
  const pick = (conflict: DraftConflict) => {
    conflicts.push(conflict)
    return choices.get(conflict.id) === 'mine'
  }
  const field = (
    id: string,
    kind: DraftConflict['field'],
    old: string,
    local: string,
    remote: string,
    name?: string
  ) => {
    if (local === old || local === remote) return remote
    if (remote === old) return local
    return pick({ id, field: kind, name, base: old, mine: local, latest: remote }) ? local : remote
  }
  const byId = (plan: DraftPlan) => new Map(plan.nodes.map(node => [node.nodeId, node]))
  const original = byId(base)
  const local = byId(mine)
  const remote = byId(latest)
  const title = field('title', 'title', base.title, mine.title, latest.title)
  const nodes: TeamNode[] = []
  // Preserve the latest order, including the absolute positions of bound
  // members. New local slots are appended in their original draft order.
  for (const id of new Set([...remote.keys(), ...local.keys()])) {
    const prior = original.get(id)
    const left = local.get(id)
    const right = remote.get(id)
    if (!prior || !left || !right) {
      const present = (right ?? left)!
      if (!prior && (!left || !right || unchanged(left, right))) {
        nodes.push(present)
        continue
      }
      const surviving = right ? latest : mine
      const newDependent = surviving.nodes.some(
        n => n.dependsOn.includes(id) && !original.get(n.nodeId)?.dependsOn.includes(id)
      )
      if (prior && unchanged(prior, present) && !newDependent) continue
      const chosen = pick({
        id: id + ':membership',
        field: 'membership',
        name: present.title ?? undefined,
        base: prior,
        mine: left,
        latest: right,
      })
        ? left
        : right
      if (chosen) nodes.push(chosen)
      continue
    }
    const name = prior.title ?? undefined
    const label = field(id + ':title', 'task', prior.title!, left.title!, right.title!, name)
    const priority = field(
      id + ':priority',
      'priority',
      prior.priority ?? 'normal',
      left.priority ?? 'normal',
      right.priority ?? 'normal',
      name
    )
    // Merge changes to each direct edge independently. Never replace the
    // other editor's additions with a locally edited dependency array.
    const dependsOn = right.dependsOn.filter(
      dep => !prior.dependsOn.includes(dep) || left.dependsOn.includes(dep)
    )
    for (const dep of left.dependsOn) {
      if (!prior.dependsOn.includes(dep) && !dependsOn.includes(dep)) dependsOn.push(dep)
    }
    const node = { ...right, title: label, dependsOn }
    if (priority !== (right.priority ?? 'normal')) {
      if (priority === 'low' || priority === 'high') node.priority = priority
      else delete node.priority
    }
    nodes.push(node)
  }
  const draft = { title, nodes }
  const moved = paused?.locked.some(id => {
    const i = latest.nodes.findIndex(n => n.nodeId === id)
    return i < 0 || !unchanged(latest.nodes[i], nodes[i])
  })
  const layout =
    paused?.fixedMembers &&
    (nodes.length !== latest.nodes.length ||
      latest.nodes.some((node, i) => node.nodeId !== nodes[i].nodeId))
  return {
    draft,
    conflicts,
    unresolved: conflicts.filter(item => !choices.has(item.id)).length,
    issue:
      moved || (paused && title !== latest.title) ? 'locked' : layout ? 'layout' : check(draft),
  }
}
