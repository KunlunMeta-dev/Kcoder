import { afterEach, expect, test, vi } from 'vitest'
import { downloadKnowledgeDocument, updateKnowledgeSession } from './knowledgeHubConsole'

const request = vi.hoisted(() => vi.fn())
const save = vi.hoisted(() => vi.fn())
vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: request }))
vi.mock('./downloadLink', () => ({ downloadLink: save }))

const list = { connections: [{ connectionId: 'c', state: 'active', revision: 7, activeWorkspaceId: 'w' }] }
const receipt = { connectionId: 'c', connectionRevision: 7, workspaceId: 'w' }
const part = { downloadId: 'x', total: 4, filename: 'a/b.txt', base64: 'QUI=', offset: 0 }
const fence = { current: () => true, accept: () => true }

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('scopes each part and keeps the blob until the desktop save dialog settles', async () => {
  vi.useFakeTimers()
  const createObjectURL = vi.fn(() => 'blob:http://localhost/example')
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }))
  request.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...receipt, data: part })
    .mockResolvedValueOnce({ ...receipt, data: { ...part, offset: 2, base64: 'Q0Q=' } })
  let finish!: () => void
  save.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const result = downloadKnowledgeDocument('target', 'c', 'doc', 'x', fence)
  await vi.advanceTimersByTimeAsync(90_000)
  expect(request).toHaveBeenLastCalledWith('runtime.knowledgeHub.request', {
    serverId: 'target', method: 'knowledgeHub/console/read',
    params: { action: 'download', connectionId: 'c', expectedRevision: 7, workspaceId: 'w',
      input: { docId: 'doc', downloadId: 'x', offset: 2 } },
  })
  expect(save.mock.calls[0][0].download).toBe('a_b.txt')
  expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ size: 4 }))
  expect(revokeObjectURL).not.toHaveBeenCalled()
  finish()
  await result
  await vi.runAllTimersAsync()
  expect(revokeObjectURL).toHaveBeenCalledOnce()
})

test('does not save a partial result when a workspace changes or the stream identity changes', async () => {
  request.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...receipt, data: part })
  await downloadKnowledgeDocument('target', 'c', 'doc', 'x', { ...fence, current: () => false })
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...receipt, data: part })
    .mockResolvedValueOnce({ ...receipt, data: { ...part, offset: 2, downloadId: 'different' } })
  await expect(downloadKnowledgeDocument('target', 'c', 'doc', 'x', fence)).rejects.toThrow()
  expect(save).not.toHaveBeenCalled()
})

test('renaming a session uses a fresh operation ID and rejects an unrelated receipt without retry', async () => {
  request.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...receipt, workspaceId: 'wrong', data: {} })
  await expect(updateKnowledgeSession('target', { connectionId: 'c', sessionId: 'session', title: 'Title' })).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('runtime.knowledgeHub.request', {
    serverId: 'target', method: 'knowledgeHub/console/write',
    params: { connectionId: 'c', expectedRevision: 7, workspaceId: 'w', action: 'updateSession',
      operationId: expect.any(String), input: { sessionId: 'session', body: { title: 'Title' } } },
  })
})
