import { expect, test } from 'vitest'
import { feedbackGroups, followup, sampleRows } from './feedback'
test('duplicates are stable, personal data is isolated and conflicting categories are held', () => {
  const rows = sampleRows(i => 'description ' + i)
  rows[1].kind = 'resolved'
  rows[2].title = 'contact person@example.invalid'
  const groups = feedbackGroups(rows)
  expect(groups.find(g => g.issue === 'login')?.kind).toBe('missing')
  expect(groups.find(g => g.reports.some(r => r.id === 'F03'))?.kind).toBe('private')
  expect(JSON.stringify(groups)).not.toContain('person@example.invalid')
  expect(() => feedbackGroups([...rows, rows[0]])).toThrow()
})
test('a changed assignment cannot reuse an existing confirmation silently', () => {
  const [group] = feedbackGroups(sampleRows(i => 'report ' + i))
  const nodes = ['one', 'two'].map(nodeId => ({
    nodeId,
    workId: nodeId,
    dependsOn: [],
    sourceThreadId: nodeId,
  }))
  const graph = {
    graphId: 'g',
    graphRevision: 1,
    threadId: 't',
    workId: 'w',
    title: 'Demo',
    state: 'draft',
    attempts: [],
    nodes,
  }
  const a = followup(graph, group, nodes[0], nodes[1])
  const b = followup(graph, group, nodes[1], nodes[0])
  expect(a.requestId).toEqual(b.requestId)
  expect(a.nodes).not.toEqual(b.nodes)
  expect(() => followup(graph, group, nodes[1], nodes[1])).toThrow()
})
