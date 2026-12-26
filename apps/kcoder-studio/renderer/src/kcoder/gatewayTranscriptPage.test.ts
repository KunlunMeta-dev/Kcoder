import { expect, test, vi } from 'vitest'
import { requestTranscriptWindow, requestTranscriptPage } from './gatewayTranscriptPage'

const historyPage = (id: string, start: number, cursor?: string) => ({
  rangeStart: start, rangeEnd: start + 1, messages: [{ id }],
  hasMoreBefore: Boolean(cursor), beforeCursor: cursor,
})

test('a full read discards all earlier pages from the invalidated snapshot', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(historyPage('old-tail', 2, 'tp1:old:2'))
    .mockResolvedValueOnce(historyPage('old-peer', 1, 'tp1:old:1'))
    .mockRejectedValueOnce(new Error('TRANSCRIPT_CURSOR_STALE'))
    .mockResolvedValueOnce(historyPage('new-tail', 1, 'tp1:new:1'))
    .mockResolvedValueOnce(historyPage('new-peer', 0))
  const result = await requestTranscriptWindow({ supportsExperimental: () => true, request }, 't', async () => {}, 'full')
  expect(result).toMatchObject({ rangeStart: 0, rangeEnd: 2, hasMoreBefore: false, historyReset: true,
    messages: [{ id: 'new-peer' }, { id: 'new-tail' }] })
})

test('gaps, repeating cursors and a retired owner cannot yield a complete transcript', async () => {
  for (const earlier of [historyPage('gap', 0), historyPage('repeated', 1, '2')]) {
    const request = vi.fn().mockResolvedValueOnce(historyPage('tail', 2, '2')).mockResolvedValueOnce(earlier)
    const result = await requestTranscriptWindow({ request }, 't', async () => {}, 'full')
    expect(result.hasMoreBefore).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
  }
  const request = vi.fn().mockResolvedValueOnce(historyPage('tail', 2, '2'))
  await expect(requestTranscriptWindow({ request }, 't', async () => { throw new DOMException('changed', 'AbortError') }, 'full'))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(request).toHaveBeenCalledTimes(1)
})

test('indexed stale cursor reloads once and explicitly resets accumulated history', async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('TRANSCRIPT_CURSOR_STALE'))
    .mockResolvedValueOnce({ messages: [] })
  const result = await requestTranscriptPage(
    { supportsExperimental: () => true, request },
    { threadId: 'thread', beforeCursor: 'tp1:old:10', limit: 50 }
  )
  expect(result.historyReset).toBe(true)
  expect(request.mock.calls).toEqual([
    ['thread/read/indexed', { threadId: 'thread', beforeCursor: 'tp1:old:10', limit: 50 }],
    ['thread/read/indexed', { threadId: 'thread', limit: 50 }],
  ])
})

test('downgrade never sends an opaque cursor to a legacy server', async () => {
  const request = vi.fn().mockResolvedValue({ messages: [] })
  expect(
    (
      await requestTranscriptPage(
        { supportsExperimental: () => false, request },
        { threadId: 't', beforeCursor: 'tp1:old:1' }
      )
    ).historyReset
  ).toBe(true)
  expect(request).toHaveBeenCalledExactlyOnceWith('thread/read', { threadId: 't' })
})

test('failed fresh reload does not loop and unrelated errors do not retry', async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('TRANSCRIPT_CURSOR_STALE'))
    .mockRejectedValue(new Error('offline'))
  await expect(
    requestTranscriptPage(
      { supportsExperimental: () => true, request },
      { beforeCursor: 'tp1:old:1' }
    )
  ).rejects.toThrow('offline')
  expect(request).toHaveBeenCalledTimes(2)
  request.mockClear()
  await expect(requestTranscriptPage({ request }, { beforeCursor: '5' })).rejects.toThrow('offline')
  expect(request).toHaveBeenCalledTimes(1)
})
