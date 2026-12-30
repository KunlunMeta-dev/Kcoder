import { afterEach, expect, test, vi } from 'vitest'
import fixtures from '../../../shared/generated/examples.group-chat.json'
import type { GroupChatReadResult } from '../../../shared/generated/contracts'
import { createGatewayGroupChat } from './gatewayGroupChat'
import { GroupWorkspaceConnections } from './groupWorkspaceConnections'
import type { GatewayClient } from './gatewayRuntimeTypes'

const original = fixtures.GroupChatReadResult[0].value as unknown as GroupChatReadResult
const live = { ...original, readOnly: false, room: { ...original.room, phase: 'proposing' as const, paused: null } }
const room = live.room.roomId
const selected = { key: 'working', deviceId: 'device', workspacePath: '/work', configurationScope: 'original', token: 'session' }
const other = { ...selected, key: 'another', workspacePath: '/another' }

class Client extends EventTarget implements GatewayClient {
  connect = vi.fn(async () => {})
  close = vi.fn(() => this.dispatchEvent(new Event('close')))
  supportsExperimental = () => true
  request = vi.fn(async () => live) as unknown as GatewayClient['request']
}

async function ready(connections: GroupWorkspaceConnections, key = selected.key) {
  await vi.waitFor(() => expect(connections.snapshot(key, true).status).toBe('ready'))
}

afterEach(() => vi.useRealTimers())

test('a hidden local workspace can inspect negotiated capabilities without opening a group socket', async () => {
  vi.useFakeTimers()
  const client = new Client()
  const open = vi.fn(() => client)
  const review = vi.fn(async () => true)
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, false, review)
    connections.select(selected, false, review)
    await vi.runAllTimersAsync()
    expect(review).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
    expect(connections.snapshot(selected.key, false)).toEqual({ status: 'ready', client: null })
    connections.select(selected, true)
    await vi.runAllTimersAsync()
    expect(connections.snapshot(selected.key, true)).toEqual({ status: 'ready', client })
    await createGatewayGroupChat(client).read(room, 0)
    connections.select(other, false, review)
    await vi.runAllTimersAsync()
    expect(open).toHaveBeenCalledTimes(1)
    expect(client.close).not.toHaveBeenCalled()
  } finally { connections.dispose() }
})

test('retirement and foreground selection invalidate hidden capability reads', async () => {
  vi.useFakeTimers()
  const open = vi.fn(() => new Client())
  const pending: { signal: AbortSignal; finish: (value: boolean) => void }[] = []
  const review = (signal: AbortSignal) => new Promise<boolean>(finish => pending.push({ signal, finish }))
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, false, review)
    await vi.runAllTimersAsync()
    connections.select(other, false, review)
    await vi.runAllTimersAsync()
    connections.select(other, true)
    await vi.runAllTimersAsync()
    expect(pending).toHaveLength(2)
    for (const read of pending) {
      expect(read.signal.aborted).toBe(true)
      read.finish(false)
    }
    await vi.runAllTimersAsync()
    expect(connections.snapshot(other.key, true).status).toBe('ready')
    expect(open).toHaveBeenCalledTimes(1)
  } finally { connections.dispose() }
})

test('an unavailable negotiated capability stays unavailable and a failed inspection can fall back', async () => {
  vi.useFakeTimers()
  const open = vi.fn(() => new Client())
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, false, async () => false)
    await vi.runAllTimersAsync()
    expect(connections.snapshot(selected.key, false).status).toBe('unavailable')
    expect(connections.snapshot(selected.key, true).status).toBe('loading')
    expect(open).not.toHaveBeenCalled()
    connections.select(other, false, async () => { throw new Error('unsupported transport') })
    await vi.runAllTimersAsync()
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.results[0].value.close).toHaveBeenCalledTimes(1)
  } finally { connections.dispose() }
})

test('leaving a room and choosing another workspace keeps its original transport', async () => {
  const first = new Client(), second = new Client()
  const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second)
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, true)
    await ready(connections)
    await createGatewayGroupChat(first).read(room, 0)
    connections.select(selected, false)
    expect(connections.snapshot(selected.key, false).client).toBeNull()
    connections.select(other, false)
    await ready(connections, other.key)
    expect(second.close).toHaveBeenCalledOnce()
    expect(first.close).not.toHaveBeenCalled()
    expect(first.request).toHaveBeenCalledTimes(1)
    connections.select(selected, true)
    expect(connections.snapshot(selected.key, true).client).toBe(first)
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    connections.dispose()
  }
  expect(first.close).toHaveBeenCalledOnce()
})

test('retries a failed reconnect in the background and reattaches the same room', async () => {
  vi.useFakeTimers()
  const first = new Client(), failed = new Client(), replacement = new Client()
  failed.connect.mockRejectedValueOnce(new Error('transport was still unavailable'))
  const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(failed).mockReturnValueOnce(replacement)
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, true)
    await ready(connections)
    await createGatewayGroupChat(first).read(room, 0)
    connections.select(selected, false)
    first.dispatchEvent(new Event('close'))
    await vi.advanceTimersByTimeAsync(250)
    await ready(connections)
    expect(open.mock.calls).toEqual([[selected], [selected], [selected]])
    expect(replacement.request).toHaveBeenCalledOnce()
    expect(replacement.request).toHaveBeenCalledWith('group/read', {
      roomId: room, afterSequence: live.room.lastSequence, limit: 16,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(replacement.close).not.toHaveBeenCalled()
    expect(connections.snapshot(selected.key, false).client).toBeNull()
  } finally {
    connections.dispose()
  }
})

test('retires a background workspace when its target changes and cancels pending retries', async () => {
  vi.useFakeTimers()
  const first = new Client()
  const open = vi.fn(() => first)
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, true)
    await ready(connections)
    await createGatewayGroupChat(first).read(room, 0)
    connections.select(undefined, false)
    connections.reconcileConfigurations(new Map([[selected.deviceId, selected.configurationScope]]))
    expect(first.close).not.toHaveBeenCalled()
    first.dispatchEvent(new Event('close'))
    connections.reconcileConfigurations(new Map([[selected.deviceId, 'replaced']]))
    await vi.runAllTimersAsync()
    expect(open).toHaveBeenCalledOnce()
    expect(first.close).toHaveBeenCalledOnce()
  } finally {
    connections.dispose()
  }
})

test('a retired selected workspace reports failure until the configuration is read back', async () => {
  const client = new Client()
  const replacement = new Client()
  const open = vi.fn().mockReturnValueOnce(client).mockReturnValueOnce(replacement)
  const connections = new GroupWorkspaceConnections(() => {}, open)
  try {
    connections.select(selected, true)
    await ready(connections)
    connections.reconcileConfigurations(new Map([[selected.deviceId, 'replacement']]))
    expect(client.close).toHaveBeenCalledOnce()
    expect(connections.snapshot(selected.key, true)).toEqual({ client: null, status: 'error' })
    expect(connections.reconnect(selected.key)).toBe(false)
    const refreshed = { ...selected, key: 'refreshed', configurationScope: 'replacement' }
    connections.select(refreshed, true)
    await ready(connections, refreshed.key)
    expect(connections.snapshot(refreshed.key, true).client).toBe(replacement)
    expect(open.mock.calls).toEqual([[selected], [refreshed]])
  } finally { connections.dispose() }
})

test('releases a hidden connection after a read confirms the last room paused', async () => {
  const client = new Client()
  const connections = new GroupWorkspaceConnections(() => {}, () => client)
  try {
    connections.select(selected, true)
    await ready(connections)
    await createGatewayGroupChat(client).read(room, 0)
    connections.select(undefined, false)
    const notification = fixtures.GroupChatEventParams[0].value
    vi.mocked(client.request).mockResolvedValueOnce({
      ...live, room: { ...live.room, paused: 'user', lastSequence: notification.event.sequence },
    })
    client.dispatchEvent(new CustomEvent('notification', {
      detail: { method: 'group/event', params: notification },
    }))
    await vi.waitFor(() => expect(client.close).toHaveBeenCalledOnce())
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(connections.hasWorkspaces).toBe(false)
  } finally {
    connections.dispose()
  }
})
