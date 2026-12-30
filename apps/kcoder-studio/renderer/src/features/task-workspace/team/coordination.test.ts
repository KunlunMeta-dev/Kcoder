import { expect, test } from 'vitest'
import { reserveMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import {
  handoffAdvice,
  mergeSuggestion,
  prioritySuggestion,
  proposalKey,
  selectedProposal,
  type Proposal,
} from './coordination'

const nodes = [
  reserveMember('a', 'Frontend'),
  reserveMember('b', 'API'),
  reserveMember('c', 'Interface tests', ['b']),
  reserveMember('d', 'Integration', ['a', 'b']),
]
const graph: TeamGraph = {
  threadId: 'root',
  workId: 'project',
  title: 'Release',
  graphId: 'team',
  graphRevision: 2,
  state: 'paused',
  nodes,
  attempts: [
    { nodeId: 'a', attemptId: 'first', generation: 1, state: 'failed' },
    { nodeId: 'b', attemptId: 'second', generation: 1, state: 'verified' },
  ],
}

test('Q50 validates identities, cycles, duplicate prerequisites and the union with the manual plan', () => {
  const [a, b, c, d] = nodes
  const order = ['a', 'b', 'c', 'd']
  const original = JSON.stringify(nodes)
  for (const candidate of [
    { order, nodes: [a, b, c, c] },
    { order, nodes: [a, b, c, { ...d, nodeId: 'other' }] },
    { order, nodes: [a, b, c, { ...d, dependsOn: ['b', 'b'] }] },
    { order, nodes: [a, b, c, { ...d, dependsOn: ['c', 'other'] }] },
    {
      order: ['a', 'c', 'b', 'd'],
      nodes: [a, { ...b, dependsOn: ['c'] }, { ...c, dependsOn: [] }, d],
    },
    { order, nodes: [a, { ...b, dependsOn: ['c'] }, c, d] },
  ])
    expect(mergeSuggestion(nodes, candidate)).toBeUndefined()
  const result = mergeSuggestion(nodes, { order, nodes: [a, b, c, { ...d, dependsOn: ['c'] }] })
  expect(result?.changes).toEqual([['c', 'd']])
  expect(result?.nodes[3].dependsOn).toEqual(['a', 'b', 'c'])
  expect(JSON.stringify(nodes)).toBe(original)
  const many = Array.from({ length: 10 }, (_, i) => reserveMember('task' + i, 'Task ' + i))
  const links = many.map((n, i) => ({ ...n, dependsOn: i ? ['task0'] : [] }))
  expect(mergeSuggestion(many, { nodes: links, order: many.map(n => n.nodeId) })).toBeUndefined()
  expect(
    mergeSuggestion(many.slice(0, 9), {
      nodes: links.slice(0, 9),
      order: many.slice(0, 9).map(n => n.nodeId),
    })?.changes
  ).toHaveLength(8)
})

test('Q51 never accepts a model change to a role, member, objective, budget, writes, or publishing authority', () => {
  const order = nodes.map(n => n.nodeId)
  for (const patch of [
    { expert: { id: 'agent', version: '1', definitionSha256: '0'.repeat(64) } },
    { sourceThreadId: 'foreign' },
    { workId: 'other' },
    { scopeRef: 'root' },
    { title: 'publish' },
    { priority: 'high' },
    { writePaths: ['../outside'] },
    { budget: 9999 },
    { publish: true },
    { approved: true },
  ]) {
    expect(
      mergeSuggestion(nodes, { order, nodes: [{ ...nodes[0], ...patch }, ...nodes.slice(1)] })
    ).toBeUndefined()
  }
  expect(mergeSuggestion(nodes, { nodes, order, approved: true })).toBeUndefined()
})

test('Q50 deduplicates the same facts even if tasks, links or priorities have been reordered', () => {
  const key = proposalKey('Release', nodes, n => n.title!)
  expect(
    proposalKey(
      '  Release ',
      nodes.toReversed().map(n => ({ ...n, priority: 'low', dependsOn: n.dependsOn.toReversed() })),
      n => n.title!
    )
  ).toBe(key)
  expect(
    proposalKey(
      'Release',
      nodes.map(n => ({ ...n, dependsOn: [] })),
      n => n.title!
    )
  ).not.toBe(key)
})

test('limited priority changes skip ties, pinned roles and explicit priorities', () => {
  expect(prioritySuggestion(nodes)?.node).toEqual(nodes[1])
  expect(prioritySuggestion(nodes.slice(0, 2))).toBeUndefined()
  expect(prioritySuggestion([{ ...nodes[0], priority: 'high' }, ...nodes.slice(1)])).toBeUndefined()
  expect(
    prioritySuggestion([
      { ...nodes[0], expert: { id: 'alice', version: '1', definitionSha256: '0'.repeat(64) } },
      ...nodes.slice(1),
    ])
  ).toBeUndefined()
})

test('planning facts distinguish pinned expert versions and source identities without losing existing edges', () => {
  const member = {
    ...nodes[0],
    expert: { id: 'designer', version: '1', definitionSha256: 'a'.repeat(64) },
  }
  const key = (node: typeof member) => proposalKey('release', [node, nodes[1]], n => n.title!)
  expect(key(member)).not.toBe(key({ ...member, workId: 'other' }))
  expect(key(member)).not.toBe(key({ ...member, expert: { ...member.expert, version: '2' } }))
})

test('a hosted run never treats missing command or file proof as verified delivery', () => {
  const run: ProjectTurn = {
    state: 'running',
    scheduled: true,
    hosted: true,
    canStart: false,
    members: nodes.map(n => ({ nodeId: n.nodeId, state: 'ready' })),
  }
  run.members[1] = {
    nodeId: 'b',
    state: 'completed',
    turnId: 'turn-1',
    address: { deviceId: 'local', workspacePath: '/w', taskId: 'task', threadId: 'original' },
    verification: { status: 'verified', file: 'build/report.md', command: 'npm test' },
  }
  expect(handoffAdvice(graph, run).unknown).toEqual([nodes[1]])
  expect(handoffAdvice(graph, run).alternatives).toHaveLength(0)
  run.members[1].verification = {
    ...run.members[1].verification!,
    digest: 'a'.repeat(64),
    exitCode: 0,
  }
  expect(handoffAdvice(graph, run).alternatives).toContain(nodes[2])
  run.members[1].verification.exitCode = 1
  expect(handoffAdvice(graph, run).unknown).toEqual([nodes[1]])
})

test('a saved change remains comparable to the original suggestion, including after a manual override', () => {
  const original: Proposal = {
    source: 'model',
    objective: graph.title,
    choice: 'draft',
    changes: ['API → Interface tests'],
    expected: [{ nodeId: 'c', dependsOn: ['b'] }],
  }
  expect(selectedProposal(original, graph)).toBe('selected')
  expect(
    selectedProposal(original, {
      title: graph.title,
      nodes: nodes.map(n => (n.nodeId === 'c' ? { ...n, dependsOn: ['a'] } : n)),
    })
  ).toBe('revised')
  expect(selectedProposal({ ...original, choice: 'undone' }, graph)).toBe('undone')
  expect(original.changes).toEqual(['API → Interface tests'])
})

test('a failed branch does not suggest retrying unknown or already submitted work', () => {
  const advice = handoffAdvice(graph)
  expect(advice.failed).toEqual([nodes[0]])
  expect(advice.held).toEqual([nodes[3]])
  expect(advice.alternatives).toEqual([nodes[2]])
  const retry = { nodeId: 'a', attemptId: 'retry', generation: 2, state: 'uncertain' as const }
  const uncertain = handoffAdvice({ ...graph, attempts: [...graph.attempts, retry] })
  expect(uncertain.failed).toHaveLength(0)
  expect(uncertain.unknown).toEqual([nodes[0]])
  expect(uncertain.alternatives).toHaveLength(0)
  const ambiguous = handoffAdvice({
    ...graph,
    attempts: [...graph.attempts, { ...retry, generation: 1 }],
  })
  expect(ambiguous.unknown).toEqual([nodes[0]])
})

test('workspace handoff requires verified prerequisites and respects incomplete receipts', () => {
  const run: ProjectTurn = {
    state: 'paused',
    scheduled: false,
    canStart: true,
    members: [
      { nodeId: 'a', state: 'failed' },
      { nodeId: 'b', state: 'completed', verification: { status: 'file_missing' } },
      { nodeId: 'c', state: 'ready' },
      { nodeId: 'd', state: 'blocked' },
    ],
  }
  expect(handoffAdvice(graph, run).held).toEqual([nodes[2], nodes[3]])
  expect(handoffAdvice(graph, run).alternatives).toHaveLength(0)
  run.members[1].verification = { status: 'verified' }
  expect(handoffAdvice(graph, run).alternatives).toEqual([nodes[2]])
  run.members[0].state = 'unknown'
  expect(handoffAdvice(graph, run).alternatives).toHaveLength(0)
  run.members.shift()
  expect(handoffAdvice(graph, run).unknown).toEqual([nodes[0]])
  expect(handoffAdvice(graph, run).alternatives).toHaveLength(0)
})
