import { expect, test } from 'vitest'
import type { KnowledgeHubChatReference } from '../../../../shared/generated/contracts'
import { countKnowledgeCitations, projectKnowledgeQaCitations } from '../../../../shared/knowledgeCitationCounts'
import {
  buildKnowledgeCitationHistory,
  includeEarlierKnowledgeCitations,
  linkKnowledgeServerHandles,
} from '../../../../shared/knowledgeServerCitationIndex'

const handbook = 'kh1:connection:workspace:handbook:doc:'
const release = 'kh1:connection:workspace:release:doc:'

test('a reply can link exact prior results in its own conversation only', () => {
  const earlier = `kh2:${'a'.repeat(38)}`
  const earlierLegacy = handbook + 'earlier'
  const future = handbook + 'future'
  const other = release + 'other'
  const peer = release + 'peer'
  const blocks = (...handles: string[]) => [{
    toolName: 'local_knowledge_search',
    toolOutput: { tool: 'local_knowledge_search', citations: handles.map(handle => ({ handle, kbName: 'Handbook' })) },
  }]
  const history = buildKnowledgeCitationHistory([
    { id: 'initial', role: 'assistant', blocks: blocks(earlier, earlierLegacy) },
    { id: 'peer', role: 'assistant', peerAgent: null, blocks: blocks(peer) },
    { id: 'reply', role: 'assistant' },
    { id: 'later', role: 'assistant', blocks: blocks(future) },
  ])
  const body = `${earlier}. Also ${earlierLegacy}. ${future} ${other} ${peer}`
  const known = includeEarlierKnowledgeCitations(body, 'reply', new Map(), history)
  expect([...known.keys()]).toEqual([earlier, earlierLegacy])
  expect(linkKnowledgeServerHandles(body, known)).toContain(`[kh2](#kh-cite:${earlier}).`)
  expect(linkKnowledgeServerHandles(body, known)).toContain(`[kh1](#kh-cite:${earlierLegacy}).`)
  expect(countKnowledgeCitations(body, known)).toEqual([
    { key: earlier, name: 'Handbook', count: 1 },
    { key: 'connection:workspace:handbook', name: 'Handbook', count: 1 },
  ])
  const otherHistory = buildKnowledgeCitationHistory([
    { id: 'other-initial', role: 'assistant', blocks: blocks(other) },
    { id: 'reply', role: 'assistant' },
  ])
  expect([...includeEarlierKnowledgeCitations(body, 'reply', new Map(), otherHistory).keys()]).toEqual([other])
})

test('counts distinct cited chunks and omits unused results, unknown handles and code', () => {
  const known = new Map([
    [handbook + 'one', { kbName: 'Handbook' }],
    [handbook + 'two', { kbName: 'Handbook' }],
    [release + 'one', { kbName: 'Release checklist' }],
    [release + 'unused', { kbName: 'Release checklist' }],
  ])
  const answer = [
    `Rule one. ${handbook}one. Again ${handbook}one.`,
    `Rule two. ${handbook}two. Release notes. ${release}one`,
    'Unknown ' + release + 'missing and inline example `' + release + 'unused`.',
    '~~~txt\n' + release + 'unused\n~~~',
    '```txt\n' + release + 'unused\n```',
    '\\[Literal](#kh-cite:' + release + 'unused)',
  ].join('\n\n')
  expect(countKnowledgeCitations(answer, known)).toEqual([
    { key: 'connection:workspace:handbook', name: 'Handbook', count: 2 },
    { key: 'connection:workspace:release', name: 'Release checklist', count: 1 },
  ])
  expect(countKnowledgeCitations('An uncited answer', known)).toEqual([])
})

test('links a compact citation and repairs a full handle with one matching chunk UUID', () => {
  const chunkId = '0199a522-eda0-7c77-b762-21f0b4e59863'
  const short = 'kh2:QBixhzR7AZmlIu2gfHe3YiHwtOWYYyUhwUvq6g'
  const known = new Map([[short, { kbName: 'Handbook', kbId: 'handbook', chunkId }]])
  const copiedWrong = `kh1:unrecognized:workspace:kb:wrong-doc:${chunkId}`
  const repaired = linkKnowledgeServerHandles(`Use a receipt. ${copiedWrong}.`, known)
  expect(repaired).toBe(`Use a receipt. [kh2](#kh-cite:${short}).`)
  expect(linkKnowledgeServerHandles(`[原文](${copiedWrong})`, known)).toBe(`[原文](#kh-cite:${short})`)
  expect(countKnowledgeCitations(`${short} ${copiedWrong}`, known)).toEqual([
    { key: 'kh2:QBixhzR7:handbook', name: 'Handbook', count: 1 },
  ])
  const wrongChunk = copiedWrong.replace('59863', '59864')
  expect(linkKnowledgeServerHandles(wrongChunk, known)).toBe(wrongChunk)
  const ambiguous = new Map([...known, [handbook + chunkId, { kbName: 'Other copy', kbId: 'other', chunkId }]])
  expect(linkKnowledgeServerHandles(copiedWrong, ambiguous)).toBe(copiedWrong)
})

test('matches Q&A markers to references and keeps same-named libraries separate', () => {
  const reference = (index: number, citationHandle: string): KnowledgeHubChatReference => ({
    index, citationHandle, kbName: 'Handbook', kbId: citationHandle.split(':')[3], docId: 'doc',
    docTitle: 'Policy', chunkId: citationHandle.split(':')[5], chunkIndex: index,
    available: true, excerpt: 'A passage',
  })
  const references = [
    reference(1, handbook + 'one'), reference(2, handbook + 'one'),
    reference(3, release + 'one'), reference(4, release + 'unused'),
  ]
  const cited = projectKnowledgeQaCitations('Findings [^2] [^1]. See also [3]. `[^4]` [^99]', references)
  expect(cited.references.map(item => item.index)).toEqual([2, 3])
  expect(cited.counts).toEqual([
    { key: 'connection:workspace:handbook', name: 'Handbook', count: 1 },
    { key: 'connection:workspace:release', name: 'Handbook', count: 1 },
  ])
})
