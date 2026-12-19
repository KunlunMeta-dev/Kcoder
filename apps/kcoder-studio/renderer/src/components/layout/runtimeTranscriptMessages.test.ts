import { describe, expect, test } from 'vitest'
import type { WorkbenchMessage } from '@/types/workbench'
import { mergeRuntimeTranscriptMessages } from './runtimeTranscriptMessages'

function message(overrides: Partial<WorkbenchMessage>): WorkbenchMessage {
  return {
    id: 'message',
    role: 'assistant',
    content: '',
    status: 'done',
    createdAt: '2026-07-22T00:00:00.000Z',
    ...overrides,
  }
}

describe('mergeRuntimeTranscriptMessages', () => {
  const identity = { taskId: 'task', turnId: 'turn', attemptId: 'attempt' }
  const input = message({ id: 'input', role: 'user', ...identity, runtimeMessageIndex: 10 })
  const receipt = { id: 'shared-call', type: 'tool' as const, toolName: 'read',
    subtaskId: 'thread:history:11', status: 'done' as const, createdAt: 10, completedAt: 20, toolOutput: 'result' }
  const saved = message({ ...identity, id: 'saved', subtaskId: receipt.subtaskId, runtimeMessageIndex: 11, blocks: [receipt] })
  const live = message({ ...identity, id: 'live', subtaskId: identity.attemptId, status: 'streaming',
    blocks: [{ ...receipt, subtaskId: identity.attemptId, toolOutput: undefined, status: 'streaming' }] })

  test.each([true, false])('keeps the tool receipt and the stream address with history reset %s', reset => {
    const result = mergeRuntimeTranscriptMessages([input, saved], [input, live], reset)
    expect(result).toHaveLength(2)
    expect(result[1]).toMatchObject({
      id: 'live', subtaskId: 'attempt', runtimeMessageIndex: 11, status: 'streaming',
      blocks: [{ ...receipt, subtaskId: 'attempt' }],
    })
    expect(live.blocks?.[0].status).toBe('streaming')
    expect(mergeRuntimeTranscriptMessages([input, saved], result, reset)).toEqual(result)
  })

  test.each([
    ['separate task', { taskId: 'different' }],
    ['different turn', { turnId: 'different' }],
    ['retry', { attemptId: 'second-attempt' }],
    ['guidance', { runtimeGuidanceContinuation: true }],
    ['peer boundary', { streamSegmentClosed: true }],
    ['peer message', { peerAgent: null }],
    ['stopped step', { runtimeStatus: 'cancelled' }],
    ['recorded answer', { content: 'Keep this text' }],
    ['another tool', { blocks: [{ ...receipt, id: 'separate' }] }],
    ['different index', { runtimeMessageIndex: 12 }],
  ] as [string, Partial<WorkbenchMessage>][])('does not coalesce a %s with a matching call', (_, change) => {
    const original = { ...saved, ...change }
    const active = { ...live, runtimeMessageIndex: 11 }
    const result = mergeRuntimeTranscriptMessages([input, original], [input, active], true)
    expect(result).toHaveLength(3)
    expect(result).toContain(original)
    expect(result).toContain(active)
  })

  test('a later user input in the same turn separates matching tool IDs', () => {
    const guidance = { ...input, id: 'guidance', runtimeGuidance: true }
    const result = mergeRuntimeTranscriptMessages([input, saved], [input, guidance, live], true)
    expect(result).toContain(saved)
    expect(result).toContain(live)
  })

  test('a matching message ID still retains the live address for subsequent stream events', () => {
    const result = mergeRuntimeTranscriptMessages([input, saved], [input, { ...live, id: saved.id }], true)
    expect(result).toHaveLength(2)
    expect(result[1]).toMatchObject({ id: 'saved', status: 'streaming', subtaskId: 'attempt', runtimeMessageIndex: 11 })
  })

  test('finding a long run of local message anchors takes linear indexed reads', () => {
    let reads = 0
    const local = Array.from({ length: 2000 }, (_, i) => message({ id: `local-${i}` }))
    const newer = message({ id: 'newer', runtimeMessageIndex: 50 })
    const tail = message({ id: 'tail' })
    const existing = new Proxy([input, ...local, newer, tail], {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads++
        return Reflect.get(target, property, receiver)
      },
    })
    const middle = message({ id: 'middle', runtimeMessageIndex: 40 })
    const result = mergeRuntimeTranscriptMessages([middle], existing)
    expect(result.map(row => row.id)).toEqual([input, middle, ...local, newer, tail].map(row => row.id))
    expect(reads).toBeLessThan(existing.length * 5)
  })

  test('reset drops stale completed rows but keeps the live turn', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [message({ id: 'fresh', turnId: 'fresh-turn' })],
      [
        message({ id: 'old', turnId: 'old-turn' }),
        message({ id: 'live-user', role: 'user', turnId: 'live-turn' }),
        message({ id: 'live-assistant', status: 'streaming', turnId: 'live-turn' }),
      ],
      true
    )
    expect(merged.map(item => item.id)).toEqual(['fresh', 'live-user', 'live-assistant'])
  })
  test('merges historical transcript pages by stable message id', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [message({ id: 'older', content: 'Older', runtimeMessageIndex: 0 })],
      [
        message({ id: 'older', content: 'Older', runtimeMessageIndex: 0 }),
        message({ id: 'newer', content: 'Newer', runtimeMessageIndex: 1 }),
      ]
    )

    expect(merged.map(item => item.id)).toEqual(['older', 'newer'])
  })

  test('keeps distinct messages instead of guessing identity from content or subtask', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [message({ id: 'server', subtaskId: 'turn-1', content: 'Same response' })],
      [message({ id: 'live', subtaskId: 'request-1', content: 'Same response' })]
    )

    expect(merged.map(item => item.id)).toEqual(['server', 'live'])
  })

  test('keeps a local user message between its persisted transcript neighbors', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [
        message({ id: 'older', runtimeMessageIndex: 0 }),
        message({ id: 'newer-assistant', runtimeMessageIndex: 3 }),
      ],
      [
        message({ id: 'user', role: 'user', runtimeMessageIndex: 1 }),
        message({ id: 'local-user', role: 'user', runtimeMessageIndex: undefined }),
        message({ id: 'newer-assistant', runtimeMessageIndex: 3 }),
      ]
    )

    expect(merged.map(item => item.id)).toEqual(['older', 'user', 'local-user', 'newer-assistant'])
  })

  test('appends messages after the last transcript anchor in their existing order', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [message({ id: 'persisted', runtimeMessageIndex: 0 })],
      [
        message({ id: 'persisted', runtimeMessageIndex: 0 }),
        message({ id: 'local-user', role: 'user', runtimeMessageIndex: undefined }),
        message({ id: 'streaming-assistant', runtimeMessageIndex: undefined }),
      ]
    )

    expect(merged.map(item => item.id)).toEqual(['persisted', 'local-user', 'streaming-assistant'])
  })

  test('sorts a transcript page loaded into a gap between existing pages', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [
        message({ id: 'middle-1', runtimeMessageIndex: 2 }),
        message({ id: 'middle-2', runtimeMessageIndex: 3 }),
      ],
      [
        message({ id: 'older', runtimeMessageIndex: 0 }),
        message({ id: 'newer', runtimeMessageIndex: 5 }),
      ]
    )

    expect(merged.map(item => item.id)).toEqual(['older', 'middle-1', 'middle-2', 'newer'])
  })

  test('preserves existing order when no messages have persisted indexes', () => {
    const merged = mergeRuntimeTranscriptMessages(
      [],
      [
        message({ id: 'user', role: 'user', runtimeMessageIndex: undefined }),
        message({ id: 'assistant', runtimeMessageIndex: undefined }),
      ]
    )

    expect(merged.map(item => item.id)).toEqual(['user', 'assistant'])
  })
})
