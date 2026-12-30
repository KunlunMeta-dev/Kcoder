import { expect, test } from 'vitest'
import { dependencyStages, draftStages } from './dependencyStages'
import { dependencyGraphLayout } from './dependencyGraphLayout'

test('a partial join aligns with its only prerequisite, with no phantom edges', () => {
  const nodes = [
    { nodeId: 'z', title: 'One', dependsOn: [] },
    { nodeId: 'a', title: 'Two', dependsOn: [] },
    { nodeId: 'c', title: 'Three', dependsOn: ['a'] },
  ]
  const model = dependencyGraphLayout(nodes, 640)!
  expect(model.cards[2].y).toBe(model.cards[1].y)
  expect(model.cards[2].y).not.toBe(model.cards[0].y)
  expect(model.edges).toMatchObject([{ from: 2, to: 3 }])
  nodes[2].dependsOn.push('z')
  expect(dependencyGraphLayout(nodes, 300)?.edges).toMatchObject([
    { from: 1, to: 3 },
    { from: 2, to: 3 },
  ])
})

test('explicit long edges stay in the view and cyclic or stale previews are rejected', () => {
  const nodes = [
    { nodeId: 'a', title: 'A', dependsOn: [] },
    { nodeId: 'b', title: 'B', dependsOn: ['a'] },
    { nodeId: 'c', title: 'C', dependsOn: ['a', 'b'] },
  ]
  const graph = dependencyGraphLayout(nodes, 260)!
  expect(graph.edges).toMatchObject([
    { from: 1, to: 2 },
    { from: 1, to: 3 },
    { from: 2, to: 3 },
  ])
  expect(graph.height).toBeGreaterThan(Math.max(...graph.cards.map(c => c.y)) + graph.nodeHeight)
  expect(dependencyGraphLayout(nodes, 700, ['a', 'c', 'b'])).toBeUndefined()
  expect(
    dependencyGraphLayout([...nodes, { nodeId: 'x', title: 'X', dependsOn: ['x'] }], 720)
  ).toBeUndefined()
})

test('parallel prerequisites share a stage, preserving the order verified by the host', () => {
  const nodes = [
    { nodeId: 'a', dependsOn: [] },
    { nodeId: 'b', dependsOn: [] },
    { nodeId: 'c', dependsOn: ['a'] },
    { nodeId: 'd', dependsOn: ['b', 'c'] },
  ]
  expect(dependencyStages(nodes, ['b', 'a', 'c', 'd'])).toEqual([['b', 'a'], ['c'], ['d']])
  expect(dependencyStages(nodes, ['a', 'c', 'b', 'd'])).toEqual([['a', 'b'], ['c'], ['d']])
})
test('a stale order cannot produce a misleading preview', () => {
  const nodes = [
    { nodeId: 'a', dependsOn: [] },
    { nodeId: 'b', dependsOn: ['a'] },
  ]
  for (const order of [['a'], ['b', 'a'], ['a', 'a'], ['a', 'foreign']]) {
    expect(dependencyStages(nodes, order)).toBeUndefined()
  }
})

test('local preview groups independent tasks and invalidates as soon as a cycle appears', () => {
  const nodes = [
    { nodeId: 'last', dependsOn: ['first', 'second'] },
    { nodeId: 'first', dependsOn: [] },
    { nodeId: 'second', dependsOn: [] },
  ]
  expect(draftStages(nodes)).toEqual([['first', 'second'], ['last']])
  nodes[1].dependsOn = ['last']
  expect(draftStages(nodes)).toBeUndefined()
})

test('priority ordering only reorders tasks on the same eligible frontier', () => {
  const nodes = [
    { nodeId: 'urgent-child', dependsOn: ['z'], priority: 'high' as const },
    { nodeId: 'a', dependsOn: [], priority: 'low' as const },
    { nodeId: 'y', dependsOn: [] },
    { nodeId: 'z', dependsOn: [], priority: 'high' as const },
  ]
  expect(draftStages(nodes)).toEqual([['z', 'y', 'a'], ['urgent-child']])
})
