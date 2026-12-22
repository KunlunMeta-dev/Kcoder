import { expect, test, vi } from 'vitest'
import type { RuntimePaneTranscript, WorkbenchMessage } from '@/types/workbench'
import { restoreTranscriptWindow } from './restoreTranscriptWindow'

const address = { taskId: 'owned-task', deviceId: 'local' }
const message = (index: number): WorkbenchMessage => ({
  id: 'peer-' + index, runtimeMessageIndex: index, role: 'system', peerAgent: null, content: 'message ' + index,
  status: 'done', createdAt: '2026-12-13T00:00:00Z',
})
const page = (start: number, end: number): RuntimePaneTranscript => ({
  messages: Array.from({ length: end - start }, (_, index) => message(index + start)),
  rangeStart: start, rangeEnd: end, hasMoreBefore: start > 0, beforeCursor: start ? 'opaque-' + start : null,
})

test('reload backfills the earlier peer up to the server cursor, without trusting cached content', async () => {
  const read = vi.fn().mockResolvedValueOnce(page(1, 3)).mockResolvedValueOnce(page(0, 1))
  const restored = await restoreTranscriptWindow(page(3, 5), [{ ...message(0), content: 'stale' }], address, read, () => true)
  expect(restored.messages).toEqual(page(0, 5).messages)
  expect(restored.hasMoreBefore).toBe(false)
  expect(read.mock.calls.map(([, options]) => options.beforeCursor)).toEqual(['opaque-3', 'opaque-1'])
})

test('cold reopen follows short tool-heavy pages until the latest ten peer inputs are reachable', async () => {
  const toolPage = (index: number) => ({
    ...page(index, index + 1),
    messages: [{ ...message(index), role: 'assistant' as const, peerAgent: undefined, content: 'tool output' }],
  })
  const read = vi.fn().mockResolvedValueOnce(toolPage(13)).mockResolvedValueOnce(toolPage(12))
    .mockResolvedValueOnce(toolPage(11)).mockResolvedValueOnce(page(2, 11))
  const restored = await restoreTranscriptWindow(page(14, 15), [], address, read, () => true)
  expect(restored.messages.filter(row => row.peerAgent !== undefined).map(row => row.id))
    .toEqual([...page(2, 11).messages, message(14)].map(row => row.id))
  expect(restored).toMatchObject({ rangeStart: 2, rangeEnd: 15, hasMoreBefore: true, beforeCursor: 'opaque-2' })
  expect(read).toHaveBeenCalledTimes(4)
})

test('a cold ordinary conversation keeps its single read, as does an already full peer window', async () => {
  const read = vi.fn()
  const ordinary = { ...page(5, 6), messages: [{ ...message(5), role: 'user' as const, peerAgent: undefined }] }
  expect(await restoreTranscriptWindow(ordinary, [], address, read, () => true)).toBe(ordinary)
  await restoreTranscriptWindow(page(5, 15), [], address, read, () => true)
  expect(read).not.toHaveBeenCalled()
})

test('a stale cursor uses only the new generation and still reaches an earlier page in one action', async () => {
  const read = vi.fn().mockResolvedValueOnce({ ...page(4, 7), historyReset: true }).mockResolvedValueOnce(page(1, 4))
  const result = await restoreTranscriptWindow(page(3, 6), [], address, read, () => true, 3)
  expect(result).toMatchObject({ historyReset: true, rangeStart: 1, rangeEnd: 7, messages: page(1, 7).messages })
})

test('an owner change, gap, repeated cursor or current peer cannot trigger an unbounded backfill', async () => {
  const current = page(4, 8)
  const read = vi.fn().mockResolvedValueOnce(page(0, 2))
  expect(await restoreTranscriptWindow(current, [message(0)], address, read, () => false)).toBe(current)
  const fullPeerWindow = page(4, 14)
  expect(await restoreTranscriptWindow(fullPeerWindow, [message(5)], address, read, () => true)).toBe(fullPeerWindow)
  expect(read).not.toHaveBeenCalled()
  expect(await restoreTranscriptWindow(current, [message(0)], address, read, () => true)).toBe(current)
  read.mockResolvedValue({ ...page(2, 4), beforeCursor: 'opaque-4' })
  const result = await restoreTranscriptWindow(current, [message(0)], address, read, () => true)
  expect(result.rangeStart).toBe(2)
  expect(read).toHaveBeenCalledTimes(2)
})
