import { expect, test } from 'vitest'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import type { TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import { mergeDraft, type DraftPlan } from './draftMerge'
import { editForComparison, pausedEdit } from './draftEdit'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'

const a = reserveMember('a', 'Design')
const b = reserveMember('b', 'API')
const c = reserveMember('c', 'Test', ['a'])
const base = { title: 'Prepare', nodes: [a, b, c] }
const mine = (nodes: TeamNode[]): DraftPlan => ({ ...base, nodes })

test('independent changes merge by stable ID and preserve direct edges from each side', () => {
  const local = mine([a, { ...b, title: 'Edited API' }, { ...c, dependsOn: ['a', 'b'] }])
  const remote = mine([
    a,
    { ...b, priority: 'high' },
    { ...c, dependsOn: ['a', 'd'] },
    reserveMember('d', 'Stub'),
  ])
  const result = mergeDraft(base, local, remote)
  expect(result.conflicts).toEqual([])
  expect(result.issue).toBeUndefined()
  expect(result.draft.nodes).toEqual([
    a,
    { ...b, title: 'Edited API', priority: 'high' },
    { ...c, dependsOn: ['a', 'd', 'b'] },
    remote.nodes[3],
  ])
  expect(c.dependsOn).toEqual(['a'])
  expect(remote.nodes[2].dependsOn).toEqual(['a', 'd'])
})

test('independent edge removals are preserved together with newly added dependencies', () => {
  const local = mine([a, b, { ...c, dependsOn: [] }])
  const remote = mine([a, b, { ...c, dependsOn: ['a', 'b'] }])
  expect(mergeDraft(base, local, remote).draft.nodes[2].dependsOn).toEqual(['b'])
})

test('simultaneous edits require separate choices for title, priority and task text', () => {
  const local = {
    title: 'Local',
    nodes: [a, { ...b, title: 'Left', priority: 'high' as const }, c],
  }
  const remote = {
    title: 'Remote',
    nodes: [a, { ...b, title: 'Right', priority: 'low' as const }, c],
  }
  const plan = mergeDraft(base, local, remote)
  expect(plan.conflicts.map(item => item.id)).toEqual(['title', 'b:title', 'b:priority'])
  expect(plan.unresolved).toBe(3)
  const resolved = mergeDraft(
    base,
    local,
    remote,
    new Map([
      ['title', 'latest'],
      ['b:title', 'mine'],
      ['b:priority', 'latest'],
    ])
  )
  expect(resolved.unresolved).toBe(0)
  expect(resolved.draft).toEqual({
    title: 'Remote',
    nodes: [a, { ...b, title: 'Left', priority: 'low' }, c],
  })
})

test('a removed task with a new dependent never silently drops the dependency', () => {
  const local = mine([a, c])
  const latest = mine([a, b, { ...c, dependsOn: ['a', 'b'] }])
  const merge = mergeDraft(base, local, latest)
  expect(merge.conflicts[0].id).toBe('b:membership')
  expect(mergeDraft(base, local, latest, new Map([['b:membership', 'mine']])).issue).toBe('missing')
  expect(mergeDraft(base, local, latest, new Map([['b:membership', 'latest']])).draft).toEqual(
    latest
  )
})

test('a cycle created by otherwise valid changes and an oversized merged graph are blocked', () => {
  expect(
    mergeDraft(
      base,
      mine([{ ...a, dependsOn: ['b'] }, b, c]),
      mine([a, { ...b, dependsOn: ['a'] }, c])
    ).issue
  ).toBe('cycle')
  const extra = Array.from({ length: 29 }, (_, i) => reserveMember('x' + i, 'Task ' + i))
  expect(
    mergeDraft(
      base,
      mine([...base.nodes, ...extra]),
      mine([...base.nodes, reserveMember('y', 'Extra')])
    ).issue
  ).toBe('size')
})

test('a locked slot cannot change, move or disappear, including a newly locked task', () => {
  const paused = { runId: 'current', locked: ['b'], fixedMembers: false }
  for (const nodes of [
    [a, { ...b, title: 'Changed' }, c],
    [a, c],
    [b, { ...c, dependsOn: [] }],
  ]) {
    expect(mergeDraft(base, mine(nodes), base, new Map(), paused).issue).toBe('locked')
  }
  expect(
    mergeDraft(base, mine([a, b, { ...c, title: 'New' }]), base, new Map(), paused).issue
  ).toBeUndefined()
  expect(
    mergeDraft(base, mine([...base.nodes, reserveMember('x', 'New')]), base, new Map(), {
      ...paused,
      fixedMembers: true,
      canReviseLayout: true,
    }).issue
  ).toBe('layout')
})

test('foreign task bindings, control characters and duplicate IDs cannot remap identities', () => {
  for (const nodes of [
    [a, { ...b, sourceThreadId: 'member' }, c],
    [a, b, { ...c, title: 'bad\ntext' }],
    [a, a, c],
  ]) {
    expect(mergeDraft(base, mine(nodes), base).issue).toBe('invalid')
  }
})

test('the combined direct edge limit counts each shared dependency exactly once', () => {
  const rows = Array.from({ length: 32 }, (_, i) => reserveMember('n' + i, 'Task ' + i))
  const plan = (from: number, count: number, extra = false) =>
    mine(
      rows.map((row, index) => {
        if (index < 16) return row
        const parents = rows.slice(from, from + count).map(n => n.nodeId)
        if (extra && index === 31) parents.push('n9')
        return { ...row, dependsOn: parents }
      })
    )
  const within = mergeDraft(mine(rows), plan(0, 5), plan(3, 5))
  expect(within.issue).toBeUndefined()
  expect(within.draft.nodes.flatMap(node => node.dependsOn)).toHaveLength(128)
  expect(mergeDraft(mine(rows), plan(0, 5), plan(3, 5, true)).issue).toBe('size')
})

test('paused edit access is tied to the run, ordered members and protected workspace negotiation', () => {
  const graph: TeamGraph = {
    ...base,
    graphId: 'plan',
    graphRevision: 3,
    threadId: 'root',
    workId: 'team-project-1',
    state: 'draft',
    attempts: [],
  }
  const turn: ProjectTurn = {
    hosted: true,
    runId: 'prior',
    state: 'paused',
    canStart: true,
    scheduled: false,
    layout: {
      mode: 'protected',
      members: base.nodes.map(n => ({ nodeId: n.nodeId, readOnly: true })),
    },
    members: [
      { nodeId: 'a', state: 'busy' },
      { nodeId: 'b', state: 'ready' },
      { nodeId: 'c', state: 'blocked' },
    ],
  }
  const old = pausedEdit(turn)
  expect(old).toMatchObject({ fixedMembers: true, canReviseLayout: false, locked: ['a'] })
  const current = pausedEdit({ ...turn, revisionSupported: true, runRevision: 'a'.repeat(64) })
  expect(current).toMatchObject({
    fixedMembers: true,
    canReviseLayout: true,
    runRevision: 'a'.repeat(64),
  })
  expect(editForComparison(graph, turn, old)).toEqual({ paused: old })
  for (const state of ['running', 'unknown'] as const)
    expect(pausedEdit({ ...turn, members: [{ nodeId: 'a', state }] })).toBeUndefined()
  for (const changed of [
    { ...turn, runId: 'new' },
    { ...turn, layout: undefined },
    { ...turn, members: [...turn.members].reverse() },
    { ...turn, canStart: false },
    { ...turn, hosted: false },
  ])
    expect(editForComparison(graph, changed, old)).toBeUndefined()
})
