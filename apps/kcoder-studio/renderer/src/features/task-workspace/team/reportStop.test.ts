import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/host/localExecutor'
import {
  notifyAccountContextChange,
  updateVerifiedAccountContextScope,
} from '@/kcoder/accountContextEvents'
import type { TeamGraph } from '@/kcoder/gateway/runtime/teamWork'
import { createPendingOperations } from './pendingOperations'
import { reportStop, reportTarget, type ReportStopEvent } from './reportStop'

vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
const rpc = vi.mocked(requestLocalExecutor)
const root = {
  deviceId: 'demo',
  workspacePath: '/private/path',
  threadId: 'owner',
  workId: 'team-project-a',
}
const graph: TeamGraph = {
  ...root,
  graphId: 'graph',
  graphRevision: 4,
  title: 'private text',
  nodes: [],
  attempts: [],
  state: 'running',
}
const source = { method: 'team/start' as const, requestId: 'd4fdcbc1-8b74-4b3a-9df3-3b483e94fc9d' }
const operation = { ...source, state: 'accepted', graphId: graph.graphId }
const known = reportTarget(graph, operation)
const events: ReportStopEvent[] = []
let unsubscribe: () => void
beforeEach(() => {
  vi.useFakeTimers()
  updateVerifiedAccountContextScope(root.deviceId, 'private-account')
  events.length = 0
  unsubscribe = reportStop(root, 'test').subscribe(event => events.push(event))
})
afterEach(() => {
  unsubscribe()
  notifyAccountContextChange(root.deviceId)
  sessionStorage.clear()
  vi.resetAllMocks()
  vi.useRealTimers()
})
type Request = {
  method: string
  body: { requestId: string; action?: string; graphRevision?: number }
}
const requests = () => rpc.mock.calls.map(c => c[1] as unknown as Request)
const writes = () => requests().filter(v => v.method === 'team/control')
const accepted = (requestId: string) => ({
  operation: { graphId: graph.graphId, method: 'team/control', requestId, state: 'accepted' },
})
async function disconnect() {
  rpc.mockRejectedValueOnce(Error('disconnected'))
  const stops = reportStop(root, 'test')
  expect(stops.confirm(known)).toBe(true)
  expect(stops.confirm(known)).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(events.at(-1)?.stage).toBe('offline')
  return writes()[0].body.requestId
}

test('a lost response is reconciled by the exact stop receipt without replay or another launch', async () => {
  const original = createPendingOperations(root, 'test')
  expect(original.put(source)).toBe(true)
  const requestId = await disconnect()
  expect(requestId).not.toBe(source.requestId)
  rpc.mockResolvedValueOnce(accepted(requestId))
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(30000)
  expect(events.at(-1)).toMatchObject({ stage: 'accepted', requestId })
  expect(requests().map(v => v.method)).toEqual(['team/control', 'team/operation/read'])
  expect(requests()[1].body).toEqual({ method: 'team/control', requestId })
  expect(original.get()).toEqual(source)
  expect(sessionStorage.length).toBe(1)
})

test('offline delivery can follow progress of the exact same launch with a stable stop ID', async () => {
  const requestId = await disconnect()
  const current = { ...graph, graphRevision: 9 }
  rpc
    .mockResolvedValueOnce({ operation: null })
    .mockResolvedValueOnce({ graph: current, operation })
    .mockResolvedValueOnce(accepted(requestId))
  await vi.advanceTimersByTimeAsync(60000)
  expect(events.at(-1)?.stage).toBe('accepted')
  expect(writes().map(v => v.body)).toEqual(
    [4, 9].map(graphRevision => ({
      action: 'stop',
      graphId: graph.graphId,
      graphRevision,
      requestId,
    }))
  )
  expect(sessionStorage.length).toBe(0)
})

test.each([
  { graph: { ...graph, graphRevision: 3 }, operation },
  { graph: { ...graph, graphRevision: 5 }, operation: { ...operation, method: 'team/retry' } },
  { graph: { ...graph, graphRevision: 5 }, operation: { ...operation, requestId: 'different' } },
  { graph: { ...graph, graphRevision: 5 } },
  { graph: { ...graph, graphId: 'different' }, operation },
  { graph: { ...graph, threadId: 'different' }, operation },
  { graph: { ...graph, workId: 'different' }, operation },
  { graph: { ...graph, state: 'draft' }, operation },
])('an unrelated or changed report is never stopped %#', async latest => {
  await disconnect()
  rpc.mockResolvedValueOnce({ operation: null }).mockResolvedValueOnce(latest)
  await vi.advanceTimersByTimeAsync(60000)
  expect(events.at(-1)?.stage).toBe('review')
  expect(writes()).toHaveLength(1)
  expect(sessionStorage.length).toBe(0)
})

test('a missing startup receipt cannot authorize stopping a later run', async () => {
  rpc.mockResolvedValueOnce({ operation: null })
  const stops = reportStop(root, 'test')
  expect(stops.confirm({ pending: source })).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(events.at(-1)?.stage).toBe('missing')
  rpc.mockResolvedValueOnce({ operation })
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(60000)
  expect(requests().map(v => v.method)).toEqual(['team/operation/read'])
  expect(requests()[0].body).toEqual(source)
  expect(sessionStorage.length).toBe(0)
})

test('an accepted start that was superseded is not a stop permit for the new operation', async () => {
  rpc
    .mockResolvedValueOnce({ operation })
    .mockResolvedValueOnce({ operation: null })
    .mockResolvedValueOnce({ graph, operation: { ...operation, requestId: 'different' } })
  reportStop(root, 'test').confirm({ pending: source })
  await vi.advanceTimersByTimeAsync(10000)
  expect(events.at(-1)?.stage).toBe('review')
  expect(writes()).toHaveLength(0)
})

test('only the original verified owner restores a minimal stop after reload', async () => {
  const requestId = await disconnect()
  const key = sessionStorage.key(0)!
  const raw = sessionStorage.getItem(key)!
  expect(key).toMatch(/^kcoder\.team-report-stop\.v1:[0-9a-f]{64}$/)
  expect(raw).not.toContain('private')
  expect(raw).not.toContain(operation.requestId)
  expect(JSON.parse(raw)).toEqual({ ...known, requestId })
  updateVerifiedAccountContextScope(root.deviceId, 'other-account')
  expect(rpc.mock.calls[0][2]?.signal?.aborted).toBe(true)
  sessionStorage.setItem(key, raw)
  reportStop(root, 'another-view').restore()
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(rpc).toHaveBeenCalledTimes(1)
  updateVerifiedAccountContextScope(root.deviceId, 'private-account')
  reportStop({ ...root, workId: 'other-project' }, 'another-view').restore()
  expect(rpc).toHaveBeenCalledTimes(1)
  rpc.mockResolvedValueOnce(accepted(requestId))
  reportStop(root, 'another-view').restore()
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests()[1].body).toEqual({ method: 'team/control', requestId })
  expect(writes()).toHaveLength(1)
  expect(sessionStorage.length).toBe(0)
})

test.each([{}, { refused: true }, { operation }, accepted('different')])(
  'an ambiguous stop lookup cannot cause another submission %#',
  async reply => {
    await disconnect()
    rpc.mockResolvedValueOnce(reply)
    await vi.advanceTimersByTimeAsync(5000)
    expect(events.at(-1)?.stage).toBe('review')
    expect(writes()).toHaveLength(1)
  }
)

test('a racing revision needs an absent stop receipt and the exact same execution before retry', async () => {
  rpc
    .mockResolvedValueOnce({ refused: true })
    .mockResolvedValueOnce({ operation: null })
    .mockResolvedValueOnce({ graph: { ...graph, graphRevision: 5 }, operation })
    .mockImplementationOnce(async (_, params) =>
      accepted((params as unknown as Request).body.requestId)
    )
  reportStop(root, 'test').confirm(known)
  await vi.advanceTimersByTimeAsync(60000)
  expect(events.at(-1)?.stage).toBe('accepted')
  expect(requests().map(r => r.method)).toEqual([
    'team/control',
    'team/operation/read',
    'team/read',
    'team/control',
  ])
  expect(writes()[1].body).toEqual({ ...writes()[0].body, graphRevision: 5 })
})

test('a denied stop is never replayed against an unchanged revision', async () => {
  rpc
    .mockResolvedValueOnce({ refused: true })
    .mockResolvedValueOnce({ operation: null })
    .mockResolvedValueOnce({ graph, operation })
  reportStop(root, 'test').confirm(known)
  await vi.advanceTimersByTimeAsync(60000)
  expect(events.at(-1)?.stage).toBe('review')
  expect(writes()).toHaveLength(1)
})

test('an old graph with no accepted execution witness cannot authorize a new revision', async () => {
  rpc
    .mockRejectedValueOnce(Error('lost'))
    .mockResolvedValueOnce({ operation: null })
    .mockResolvedValueOnce({ graph: { ...graph, graphRevision: 5 }, operation })
  reportStop(root, 'test').confirm(reportTarget(graph))
  await vi.advanceTimersByTimeAsync(60000)
  expect(events.at(-1)?.stage).toBe('review')
  expect(writes()).toHaveLength(1)
})

test('a verified stop elsewhere ends this local intent without inventing a receipt', async () => {
  await disconnect()
  rpc.mockResolvedValueOnce({ operation: null }).mockResolvedValueOnce({
    graph: { ...graph, state: 'needs_reconciliation', stopRequested: true, graphRevision: 7 },
  })
  await vi.advanceTimersByTimeAsync(60000)
  expect(events.at(-1)?.stage).toBe('ended')
  expect(events.at(-1)?.operation).toBeUndefined()
  expect(writes()).toHaveLength(1)
  expect(sessionStorage.length).toBe(0)
})
