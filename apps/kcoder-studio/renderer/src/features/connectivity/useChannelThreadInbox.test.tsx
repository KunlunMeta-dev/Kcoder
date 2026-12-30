import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { invalidateChannelBindings } from '@/kcoder/channelBindingEvents'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type { WorkbenchMessage } from '@/types/workbench'
import { useChannelThreadInbox } from './useChannelThreadInbox'

vi.mock('@/kcoder/gatewayRpc', () => ({ isKCoderGatewayPage: () => true }))

const address = { deviceId: 'fixture-target', taskId: 'ordinary', workspacePath: '/fixture', threadId: 'thread' }
const deliveredId = `channel-${'a'.repeat(64)}`
const pendingId = `channel-${'b'.repeat(64)}`
const messages: WorkbenchMessage[] = [
  { id: deliveredId, role: 'user', content: 'delivered', createdAt: 'now', status: 'done' },
  { id: 'app-id', role: 'user', content: 'typed here', createdAt: 'now', status: 'done' },
]
const result = (state: 'queued' | 'running' | 'unknown' = 'queued') => Response.json({
  version: 1,
  hasMore: false,
  items: [
    { id: deliveredId, platform: 'feishu', preview: 'delivered', receivedAtMs: 1, state: 'running' },
    { id: pendingId, platform: 'feishu', preview: 'pending', receivedAtMs: 2, state },
  ],
  sources: [{ id: deliveredId, platform: 'feishu' }],
  active: { id: deliveredId, turnId: 'owned-turn' },
})

afterEach(() => vi.restoreAllMocks())

test('shows only undelivered inbox previews and marks exact authorized user receipts', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(result())
  const view = renderHook(() => useChannelThreadInbox(address, messages, 'owned-turn', true))
  await waitFor(() => expect(view.result.current.pending?.items.map(item => item.id)).toEqual([pendingId]))
  expect(view.result.current.active).toEqual({ id: deliveredId, turnId: 'owned-turn' })
  expect(view.result.current.messages[0].source).toEqual({ source: 'im', channel_type: 'feishu' })
  expect(view.result.current.messages[1]).toBe(messages[1])
  const url = new URL(String(fetch.mock.calls[0][0]), 'http://fixture')
  expect(Object.fromEntries(url.searchParams)).toEqual({
    serverId: address.deviceId, workspacePath: address.workspacePath, threadId: address.threadId,
    clientMessageId: deliveredId,
  })

  fetch.mockResolvedValueOnce(result('unknown'))
  act(() => invalidateChannelBindings('gateway-channels'))
  await waitFor(() => expect(view.result.current.pending?.items[0].state).toBe('unknown'))
})

test('scope change clears old previews and discards a stale response even when transport returns it', async () => {
  let finish!: (response: Response) => void
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  const view = renderHook(({ address }) => useChannelThreadInbox(address, messages, null, true), {
    initialProps: { address },
  })
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  view.rerender({ address: { ...address, workspacePath: '/other' } })
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  await act(async () => finish(result()))
  expect(view.result.current.pending).toBeNull()
  expect(view.result.current.messages).toEqual(messages)
})

test('account invalidation retires the previous projection immediately', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(result())
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  const view = renderHook(() => useChannelThreadInbox(address, messages, 'owned-turn', true))
  await waitFor(() => expect(view.result.current.active).toBeTruthy())
  act(() => notifyAccountContextChange(address.deviceId))
  expect(view.result.current.active).toBeNull()
  expect(view.result.current.messages).toEqual(messages)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
})

test('a denied target reread clears the previously authorized preview and source badge', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(result())
    .mockResolvedValueOnce(Response.json({ code: 'CHANNEL_TASK_TARGET_UNAVAILABLE' }, { status: 409 }))
  const view = renderHook(() => useChannelThreadInbox(address, messages, 'owned-turn', true))
  await waitFor(() => expect(view.result.current.pending?.items).toHaveLength(1))
  act(() => invalidateChannelBindings('gateway-channels'))
  await waitFor(() => expect(view.result.current.pending).toBeNull())
  expect(view.result.current.active).toBeNull()
  expect(view.result.current.messages).toEqual(messages)
})

test('publishes the current inbox while older history receipts are read in bounded pages', async () => {
  const history = Array.from({ length: 41 }, (_, index) => ({
    ...messages[0], id: `channel-${index.toString(16).padStart(64, '0')}`,
  }))
  let finishOlder!: (response: Response) => void
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({
      version: 1, hasMore: false, active: null, sources: [],
      items: [{ id: pendingId, platform: 'feishu', preview: 'current queue', receivedAtMs: null, state: 'queued' }],
    }))
    .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
  const view = renderHook(() => useChannelThreadInbox(address, history, null, true))
  await waitFor(() => expect(view.result.current.pending?.items[0].preview).toBe('current queue'))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls.map(([url]) =>
    new URL(String(url), 'http://fixture').searchParams.getAll('clientMessageId').length
  )).toEqual([40, 1])
  await act(async () => finishOlder(Response.json({
    version: 1, hasMore: false, active: null, items: [],
    sources: [{ id: history[0].id, platform: 'feishu' }],
  })))
  expect(view.result.current.messages[0].source).toEqual({ source: 'im', channel_type: 'feishu' })
  expect(view.result.current.pending?.items).toEqual([])
})
