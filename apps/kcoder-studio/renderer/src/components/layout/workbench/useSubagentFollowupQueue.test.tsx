import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { RuntimeInputRejectedError } from '@/kcoder/rpcOutcome'
import { updateVerifiedAccountContextScope } from '@/kcoder/accountContextEvents'
import { clearRuntimeConversationCacheForTests, getRuntimeConversationQueuedMessagesByKey } from '@/features/workbench/runtimeConversationCache'
import type { RuntimeSubagentSteerResponse } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { useSubagentFollowupQueue, type SubagentFollowupReceipt } from './useSubagentFollowupQueue'

beforeEach(() => updateVerifiedAccountContextScope('target', 'verified-test-account'))
afterEach(clearRuntimeConversationCacheForTests)

function accepted(message: RuntimePaneQueuedMessage): RuntimeSubagentSteerResponse {
  return {
    accepted: true,
    agentId: 'worker',
    clientMessageId: message.subagentClientMessageId ?? message.id,
    queued: true,
    status: 'resuming',
  }
}

test('dispatches after the original run finishes and follows only a receipted continuation', async () => {
  const key = 'target:subagent:owned-worker'
  const send = vi.fn(async (item: RuntimePaneQueuedMessage) => accepted(item))
  const { result, rerender } = renderHook((state: {
    runId: string; canDispatch: boolean; receipts: SubagentFollowupReceipt[]
  }) => useSubagentFollowupQueue({
    key, canQueue: true, capacity: 256, commandEpoch: 2, send, ...state,
  }), { initialProps: { runId: 'first-run', canDispatch: false, receipts: [] } })
  act(() => {
    expect(result.current.enqueue('first follow-up')).toBe(true)
    expect(result.current.enqueue('second follow-up')).toBe(true)
  })
  expect(send).not.toHaveBeenCalled()
  const [first, second] = result.current.items
  rerender({ runId: 'first-run', canDispatch: true, receipts: [] })
  await waitFor(() => expect(result.current.items[0].status).toBe('accepted'))
  const firstSubmission = send.mock.calls[0][0]
  expect(send).toHaveBeenCalledTimes(1)
  expect(firstSubmission).toMatchObject({ id: first.id, turnId: 'first-run', status: 'sending' })
  rerender({ runId: 'second-run', canDispatch: true, receipts: [] })
  expect(send).toHaveBeenCalledTimes(1)
  rerender({ runId: 'second-run', canDispatch: false, receipts: [{
    clientMessageId: firstSubmission.subagentClientMessageId!,
    status: 'applied',
    admittedRunId: 'first-run',
    appliedRunId: 'second-run',
  }] })
  await waitFor(() => expect(result.current.items[0]).toMatchObject({
    id: second.id, turnId: 'second-run',
  }))
  expect(send).toHaveBeenCalledTimes(1)
  rerender({ runId: 'second-run', canDispatch: true, receipts: [] })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send.mock.calls[1][0]).toMatchObject({ id: second.id, turnId: 'second-run' })
})

test.each(['guide', 'interrupt'] as const)('promotes only the selected unsent row with %s', async mode => {
  const send = vi.fn(async (row: RuntimePaneQueuedMessage) => accepted(row))
  const { result, rerender } = renderHook((state: { runId: string; receipts: SubagentFollowupReceipt[] }) =>
    useSubagentFollowupQueue({
      key: 'target:subagent:promote', canQueue: true, canDispatch: false,
      canGuide: true, canInterrupt: true, commandEpoch: 3, capacity: 16, send, ...state,
    }), { initialProps: { runId: 'live', receipts: [] } })
  act(() => {
    result.current.enqueue('leave this for later')
    result.current.enqueue('process this now')
  })
  const [first, selected] = result.current.items
  act(() => {
    result.current.sendNow(selected.id, mode)
    result.current.sendNow(selected.id, mode)
  })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    id: selected.id, content: selected.content, turnId: 'live', status: 'sending',
    subagentClientMessageId: 'cmd:3:' + selected.id,
  }), mode)
  await waitFor(() => expect(result.current.items.find(item => item.id === selected.id)?.status).toBe('accepted'))
  rerender({ runId: 'live', receipts: [{
    clientMessageId: 'cmd:3:' + selected.id,
    admittedRunId: 'live', appliedRunId: 'live', status: 'applied',
  }] })
  await waitFor(() => expect(result.current.items).toEqual([first]))
  rerender({ runId: 'replacement', receipts: [] })
  act(() => { result.current.sendNow(first.id, mode) })
  expect(send).toHaveBeenCalledTimes(1)
  expect(result.current.items).toEqual([first])
})

test('an unknown result never replays or releases a later queued message', async () => {
  const send = vi.fn(async () => { throw new Error('connection lost') })
  const { result, rerender } = renderHook((canDispatch: boolean) => useSubagentFollowupQueue({
    key: 'target:subagent:unknown',
    canQueue: true,
    canDispatch,
    runId: 'only-run',
    capacity: 10,
    commandEpoch: 0,
    send,
  }), { initialProps: false })
  act(() => {
    result.current.enqueue('original')
    result.current.enqueue('not submitted')
  })
  rerender(true)
  await waitFor(() => expect(result.current.items[0].status).toBe('unknown'))
  expect(result.current.paused).toBe(true)
  const [unconfirmed, unsent] = result.current.items
  act(() => {
    expect(result.current.remove(unconfirmed.id)).toBeUndefined()
    expect(result.current.remove(unsent.id)).toBe('not submitted')
    result.current.resume()
  })
  expect(send).toHaveBeenCalledTimes(1)
})

test('an authoritative queued receipt replaces an unknown result without replay', async () => {
  const send = vi.fn<(item: RuntimePaneQueuedMessage) => Promise<RuntimeSubagentSteerResponse>>()
    .mockRejectedValue(new Error('connection lost'))
  const { result, rerender } = renderHook((receipts: SubagentFollowupReceipt[]) => useSubagentFollowupQueue({
    key: 'target:subagent:lookup',
    canQueue: true, canDispatch: true, runId: 'run', commandEpoch: 0, capacity: 16, send, receipts,
  }), { initialProps: [] as SubagentFollowupReceipt[] })
  act(() => {
    result.current.enqueue('submitted')
    result.current.enqueue('wait for the first')
  })
  await waitFor(() => expect(result.current.items[0].status).toBe('unknown'))
  rerender([{
    clientMessageId: send.mock.calls[0][0].subagentClientMessageId!,
    admittedRunId: 'run',
    status: 'queued',
  }])
  expect(result.current.items.map(item => item.status)).toEqual(['accepted', 'queued'])
  expect(send).toHaveBeenCalledTimes(1)
})

test('a pending send to a different child does not block or change this child', async () => {
  let finishFirst: (() => void) | undefined
  const send = vi.fn((item: RuntimePaneQueuedMessage) =>
    item.content === 'first child'
      ? new Promise<RuntimeSubagentSteerResponse>(resolve => {
          finishFirst = () => resolve(accepted(item))
        })
      : Promise.resolve(accepted(item))
  )
  const { result, rerender } = renderHook((childId: string) => useSubagentFollowupQueue({
    key: `target:subagent:${childId}`, canQueue: true, canDispatch: true,
    runId: `run-${childId}`, capacity: 10, commandEpoch: 0, send,
  }), { initialProps: 'first' })
  act(() => { result.current.enqueue('first child') })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  rerender('second')
  act(() => { result.current.enqueue('second child') })
  await waitFor(() => expect(result.current.items[0]).toMatchObject({
    content: 'second child', status: 'accepted',
  }))
  await act(async () => { finishFirst?.() })
  expect(result.current.items).toHaveLength(1)
  expect(result.current.items[0].content).toBe('second child')
  rerender('first')
  expect(result.current.items[0]).toMatchObject({ content: 'first child', status: 'accepted' })
  expect(result.current.paused).toBe(false)
  expect(send).toHaveBeenCalledTimes(2)
})

test('switching child views retains a confirmed pre-dispatch failure in the original queue', async () => {
  let reject!: (reason: unknown) => void
  const send = vi.fn(() => new Promise<RuntimeSubagentSteerResponse>((_, rejectRequest) => {
    reject = rejectRequest
  }))
  const { result, rerender } = renderHook((childId: string) => useSubagentFollowupQueue({
    key: `target:subagent:${childId}`, canQueue: true, canDispatch: true,
    runId: `run-${childId}`, commandEpoch: 0, capacity: 16, send,
  }), { initialProps: 'first' })
  act(() => { result.current.enqueue('first child') })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  rerender('second')
  await act(async () => { reject(new RuntimeInputRejectedError('confirmed unsent')) })
  expect(result.current.items).toEqual([])
  rerender('first')
  expect(result.current.items[0]).toMatchObject({ content: 'first child', status: 'failed' })
  expect(result.current.paused).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
})

test('a reopened original queue receives a pending result from its previous controller', async () => {
  let reject!: (reason: unknown) => void
  const send = vi.fn(() => new Promise<RuntimeSubagentSteerResponse>((_, rejectRequest) => {
    reject = rejectRequest
  }))
  const key = 'target:subagent:reopened'
  const options = {
    key, canQueue: true, canDispatch: true, runId: 'run', commandEpoch: 0, capacity: 16, send,
  }
  const original = renderHook(() => useSubagentFollowupQueue(options))
  act(() => { original.result.current.enqueue('pending') })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  original.unmount()
  const reopened = renderHook(() => useSubagentFollowupQueue(options))
  expect(reopened.result.current.items[0].status).toBe('unknown')
  await act(async () => { reject(new RuntimeInputRejectedError('confirmed unsent')) })
  expect(reopened.result.current.items[0].status).toBe('failed')
  expect(reopened.result.current.paused).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
})

test('allocates the RPC identity in the current receipt epoch at dispatch', async () => {
  const send = vi.fn(async (item: RuntimePaneQueuedMessage) => accepted(item))
  const key = 'target:subagent:archived'
  const { result, rerender } = renderHook((state: { commandEpoch: number; canDispatch: boolean }) =>
    useSubagentFollowupQueue({
      key, canQueue: true, runId: 'run', capacity: 16, send, ...state,
    }), { initialProps: { commandEpoch: 3, canDispatch: false } })
  act(() => { result.current.enqueue('finish first') })
  const [unsent] = getRuntimeConversationQueuedMessagesByKey(key)
  expect(unsent.subagentClientMessageId).toBeUndefined()
  rerender({ commandEpoch: 4, canDispatch: true })
  await waitFor(() => expect(result.current.items[0].status).toBe('accepted'))
  expect(send.mock.calls[0][0]).toMatchObject({
    id: unsent.id,
    subagentClientMessageId: `cmd:4:${unsent.id}`,
  })
})
