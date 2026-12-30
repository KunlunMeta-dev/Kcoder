import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/host/localExecutor'
import {
  updateVerifiedAccountContextScope,
  notifyAccountContextChange,
} from '@/kcoder/accountContextEvents'
import { workspaceStop } from './workspaceStop'

vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
const rpc = vi.mocked(requestLocalExecutor)
const root = {
  threadId: 'thread-owner',
  deviceId: 'host-1',
  workId: 'team-project-c',
  workspacePath: '/private/synthetic-project',
  graphId: 'testgraph',
  graphRevision: 3,
}
const view = {
  hosted: true,
  runId: 'original',
  canStart: false,
  canStop: true,
  state: 'running' as const,
  scheduled: true,
  members: [],
}
beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  updateVerifiedAccountContextScope(root.deviceId, 'verified')
})
afterEach(() => {
  notifyAccountContextChange(root.deviceId)
  sessionStorage.clear()
  vi.useRealTimers()
  vi.resetAllMocks()
})

test('reconnect reconciles only the requested stop and retains the original identity on navigation', async () => {
  const manager = workspaceStop(root)
  const read = vi.fn()
  const unwatch = manager.subscribe(read)
  rpc
    .mockRejectedValueOnce(Error('closed'))
    .mockResolvedValueOnce({ ...view, state: 'stopped', canStop: false })
  expect(manager.confirm('original')).toBe(true)
  expect(manager.pending()).toBe(true)
  expect(manager.confirm('other-run')).toBe(false)
  expect(manager.confirm('original')).toBe(true)
  expect(rpc).toHaveBeenCalledTimes(1)
  const request = rpc.mock.calls[0][1]
  expect(request).toMatchObject({
    ...root,
    action: 'stopExecution',
    confirmed: true,
    runId: 'original',
    requestId: expect.any(String),
  })
  expect(sessionStorage.length).toBe(1)
  const raw = sessionStorage.getItem(sessionStorage.key(0)!)!
  expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['requestId', 'runId'])
  expect(raw).not.toContain(root.workspacePath)
  unwatch()
  await vi.advanceTimersByTimeAsync(10)
  expect(workspaceStop({ ...root, graphRevision: 4 }).pending()).toBe(false)
  expect(workspaceStop({ ...root, workspacePath: '/different' }).pending()).toBe(false)
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(31000)
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(rpc.mock.calls[1][1]).toEqual(request)
  expect(sessionStorage.length).toBe(0)
  expect(workspaceStop(root).pending()).toBe(false)
})

test('a status receipt can resolve a lost stop acknowledgement before retry', async () => {
  rpc.mockRejectedValue(Error('lost'))
  const manager = workspaceStop(root)
  manager.confirm('original')
  await vi.advanceTimersByTimeAsync(1)
  manager.observe({ ...view, state: 'stopping', canStop: false })
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60000)
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(manager.pending()).toBe(false)
})
test('an account change aborts the request, clears only this ticket and never forwards it', async () => {
  rpc.mockRejectedValue(Error('transport'))
  sessionStorage.setItem('other', 'value')
  const manager = workspaceStop(root)
  manager.confirm('original')
  await vi.advanceTimersByTimeAsync(1)
  updateVerifiedAccountContextScope(root.deviceId, 'other-user')
  expect(rpc.mock.calls[0][2]?.signal?.aborted).toBe(true)
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60000)
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(manager.confirm('original')).toBe(false)
  expect(sessionStorage.length).toBe(1)
  expect(sessionStorage.getItem('other')).toBe('value')
})
test('restoration requires the same verified scope, graph revision and observed run', async () => {
  const manager = workspaceStop(root)
  rpc.mockRejectedValueOnce(Error('transport'))
  manager.confirm('original')
  await vi.advanceTimersByTimeAsync(1)
  const key = sessionStorage.key(0)!
  const raw = sessionStorage.getItem(key)!
  const original = rpc.mock.calls[0][1]
  notifyAccountContextChange(root.deviceId)
  sessionStorage.setItem(key, raw)
  updateVerifiedAccountContextScope(root.deviceId, 'different')
  workspaceStop(root).observe(view)
  updateVerifiedAccountContextScope(root.deviceId, 'verified')
  workspaceStop({ ...root, graphRevision: 4 }).observe(view)
  expect(rpc).toHaveBeenCalledTimes(1)
  rpc.mockResolvedValueOnce({ ...view, state: 'stopping', canStop: false })
  workspaceStop(root).observe(view)
  await vi.advanceTimersByTimeAsync(5)
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(rpc.mock.calls[1][1]).toEqual(original)
  sessionStorage.setItem(key, raw)
  workspaceStop(root).observe({ ...view, runId: 'another' })
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(sessionStorage.length).toBe(0)
})

test('a stale revision retires the pending stop and cannot trigger background polling', async () => {
  rpc.mockRejectedValue(Error('TEAM_PROJECT_CHANGED'))
  const manager = workspaceStop(root)
  manager.confirm('original')
  await vi.advanceTimersByTimeAsync(1)
  expect(manager.status()).toBe('review')
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(300000)
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(sessionStorage.length).toBe(0)
})

test('temporary disconnection is bounded and a user recheck keeps the original id', async () => {
  rpc.mockRejectedValue(Error('offline'))
  const manager = workspaceStop(root)
  manager.confirm('original')
  await vi.advanceTimersByTimeAsync(600000)
  expect(manager.status()).toBe('retry')
  expect(rpc).toHaveBeenCalledTimes(8)
  rpc.mockResolvedValueOnce({ ...view, state: 'stopped', canStop: false })
  manager.retry()
  await vi.advanceTimersByTimeAsync(1)
  expect(manager.status()).toBe('idle')
  expect(rpc).toHaveBeenCalledTimes(9)
  expect(new Set(rpc.mock.calls.map(call => call[1]?.requestId)).size).toBe(1)
})

test('a newer summary ends the older revision without applying its stop to the new view', async () => {
  rpc.mockRejectedValue(Error('offline'))
  const manager = workspaceStop(root)
  manager.confirm('original')
  await vi.advanceTimersByTimeAsync(10)
  const next = workspaceStop({ ...root, graphRevision: 4 })
  next.observeSummary({ runId: 'original', state: 'paused', canStop: true })
  expect(next.status()).toBe('review')
  expect(manager.pending()).toBe(false)
  expect(sessionStorage.length).toBe(0)
  await vi.advanceTimersByTimeAsync(180000)
  expect(rpc).toHaveBeenCalledTimes(1)
})
