import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import {
  isGroupChatCreateParams,
  isGroupChatCreateResult,
  type GroupChatReadResult,
  type PublicGroupEvent,
} from '../../../shared/generated/contracts'
import examples from '../../../shared/generated/examples.group-chat.json'
import { createGatewayGroupChat } from './gatewayGroupChat'
import type { GatewayClient } from './gatewayRuntimeTypes'
import { GroupRoomFeed } from './groupRoomFeed'
import { GROUP_ROOM_RECONCILE_MS, useGroupRoom } from './useGroupRoom'

const created = examples.GroupChatCreateResult[0].decoded
if (!isGroupChatCreateResult(created)) throw new Error('Invalid group fixture')
const initial = created.room
const eventAt = (sequence: number): PublicGroupEvent => ({
  schemaVersion: 1, sequence, atMs: sequence, kind: 'Paused', payload: { reason: 'user' },
})
const phaseAt = (sequence: number): PublicGroupEvent => ({
  schemaVersion: 1, sequence, atMs: sequence, kind: 'PhaseChanged',
  payload: { from: 'proposing', reason: 'completed', snapshot: {
    phase: 'reviewing', phaseGeneration: 2, charterRevision: 1, inputEventWatermark: 1,
  } },
})
const page = (after: number, events: PublicGroupEvent[], observedThrough: number): GroupChatReadResult => ({
  room: { ...initial, lastSequence: observedThrough },
  events,
  nextAfterSequence: after + events.length,
  observedThrough,
  readOnly: false,
})

function connection(respond: (method: string, params: Record<string, unknown>) => unknown) {
  class Client extends EventTarget implements GatewayClient {
    connect = vi.fn(async () => {})
    supportsExperimental = vi.fn(() => true)
    request = vi.fn(async <T,>(method: string, params: Record<string, unknown> = {}) =>
      await respond(method, params) as T
    )
    close() { this.dispatchEvent(new Event('close')) }
    notify(sequence: number, roomId = initial.roomId) {
      this.notifyEvent(eventAt(sequence), roomId)
    }
    notifyEvent(event: PublicGroupEvent, roomId = initial.roomId) {
      this.dispatchEvent(new CustomEvent('notification', {
        detail: { method: 'group/event', params: { roomId, event } },
      }))
    }
  }
  return new Client()
}

test('validates the negotiated setup contract and leaves creation reconciliation to the caller', async () => {
  const client = connection(() => { throw new Error('lost acknowledgement') })
  const api = createGatewayGroupChat(client)
  const input = examples.GroupChatCreateParams[0].decoded
  if (!isGroupChatCreateParams(input)) throw new Error('Invalid creation fixture')
  await expect(api.create(input)).rejects.toThrow('lost acknowledgement')
  expect(client.request).toHaveBeenCalledTimes(1)
  expect(client.request.mock.calls[0][0]).toBe('group/create')
  expect(client.request.mock.calls[0][1]).toMatchObject({ clientRequestId: input.clientRequestId })
  client.supportsExperimental.mockReturnValue(false)
  await expect(api.read(initial.roomId, 0)).rejects.toThrow('GROUP_CHAT_DISABLED')
  expect(client.request).toHaveBeenCalledTimes(1)
})

test('uses the page cursor independently of the snapshot and rejects gaps', () => {
  const feed = new GroupRoomFeed(initial.roomId)
  feed.apply({ ...page(0, [eventAt(1)], 3), room: { ...initial, lastSequence: 2 }, readOnly: true }, 0)
  expect(feed.snapshot()).toMatchObject({ cursor: 1, observedThrough: 3, room: { lastSequence: 2 } })
  expect(feed.hasMore).toBe(true)
  expect(() => feed.apply(page(1, [eventAt(3)], 3), 1)).toThrow('GROUP_CHAT_INVALID_PAGE')
  expect(feed.cursor).toBe(1)
  const marker: PublicGroupEvent = { sequence: 3, atMs: 3, withheld: 'future_schema_version' }
  feed.apply({ ...page(1, [eventAt(2), marker], 3), room: { ...initial, lastSequence: 2 }, readOnly: true }, 1)
  expect(feed.snapshot()).toMatchObject({ cursor: 3, readOnly: true, events: [eventAt(1), eventAt(2), marker] })
})

test('retains compact plan task receipts after the message window rolls over', () => {
  const feed = new GroupRoomFeed(initial.roomId)
  const converted: PublicGroupEvent = {
    schemaVersion: 1, sequence: 1, atMs: 1, kind: 'PlanConverted',
    payload: { planVersion: 1, planSha256: 'a'.repeat(64), clientRequestId: 'handoff-1', taskThreadId: 'task-1' },
  }
  // This exercises the transport cursor/window, not Native event causality.
  for (let after = 0; after < 4112; after += 16) {
    const events = Array.from({ length: 16 }, (_, index) => {
      const sequence = after + index + 1
      return sequence === 1 ? converted : eventAt(sequence)
    })
    feed.apply(page(after, events, 4112), after)
  }
  const snapshot = feed.snapshot()
  expect(snapshot.cursor).toBe(4112)
  expect(snapshot.hasOlderEvents).toBe(true)
  expect(snapshot.events[0].sequence).toBe(17)
  expect(snapshot.events.some(event => !('withheld' in event) && event.kind === 'PlanConverted')).toBe(false)
  expect(snapshot.planTasks).toEqual([converted.payload])
  feed.apply({ ...page(4112, [], 4112), readOnly: true, pendingQuestion: 'Waiting for an answer' }, 4112)
  const refreshed = feed.snapshot()
  expect(refreshed.readOnly).toBe(true)
  expect(refreshed.pendingQuestion).toBe('Waiting for an answer')
  expect(refreshed.events).toBe(snapshot.events)
  expect(refreshed.planTasks).toBe(snapshot.planTasks)
  expect(Object.isFrozen(refreshed.events)).toBe(true)
  feed.apply(page(4112, [eventAt(4113)], 4113), 4112)
  expect(feed.snapshot().events[0].sequence).toBe(18)
  expect(snapshot.events[0].sequence).toBe(17)
  expect(feed.snapshot().planTasks).toBe(snapshot.planTasks)
})

test('coalesces event hints and catches up after reconnect without duplicating history', async () => {
  let through = 2
  const read = (_method: string, { afterSequence }: Record<string, unknown>) => {
    const after = Number(afterSequence)
    return page(after, after < through ? [eventAt(after + 1)] : [], through)
  }
  const first = connection(read)
  const { result, rerender } = renderHook(
    ({ client }) => useGroupRoom(client, 'target/profile/workspace', initial.roomId),
    { initialProps: { client: first } },
  )
  await waitFor(() => expect(result.current.snapshot?.cursor).toBe(2))
  expect(first.request.mock.calls.map(call => call[1]?.afterSequence)).toEqual([0, 1])
  await act(async () => {
    first.dispatchEvent(new CustomEvent('notification', {
      detail: {
        method: 'group/event',
        params: {
          roomId: initial.roomId,
          event: { sequence: 9, atMs: 9, withheld: 'unknown_kind', payload: 'unexpected body' },
        },
      },
    }))
  })
  expect(first.request).toHaveBeenCalledTimes(2)
  through = 4
  act(() => {
    first.notify(4)
    first.notify(3)
    first.notify(2)
    first.notify(100, 'different-room')
  })
  await waitFor(() => expect(result.current.snapshot?.cursor).toBe(4))
  expect(result.current.status).toBe('ready')
  expect(result.current.snapshot?.events.map(event => event.sequence)).toEqual([1, 2, 3, 4])
  expect(first.request).toHaveBeenCalledTimes(4)
  act(() => first.close())
  expect(result.current.status).toBe('disconnected')
  through = 5
  const second = connection(read)
  rerender({ client: second })
  await waitFor(() => expect(result.current.snapshot?.cursor).toBe(5))
  expect(second.request.mock.calls[0][1]?.afterSequence).toBe(4)
  expect(result.current.snapshot?.events.map(event => event.sequence)).toEqual([1, 2, 3, 4, 5])
})

test('a pending reply covers late event hints without another read, while explicit refresh remains a barrier', async () => {
  let resolve!: (value: GroupChatReadResult) => void
  const client = connection(() => new Promise<GroupChatReadResult>(done => { resolve = done }))
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  await waitFor(() => expect(client.request).toHaveBeenCalledTimes(1))
  await act(async () => {
    client.notify(1)
    resolve(page(0, [eventAt(1)], 1))
  })
  expect(view.result.current.snapshot?.cursor).toBe(1)
  expect(client.request).toHaveBeenCalledTimes(1)
  act(() => view.result.current.refresh())
  await waitFor(() => expect(client.request).toHaveBeenCalledTimes(2))
  await act(async () => {
    view.result.current.refresh()
    client.notify(2)
    resolve(page(1, [eventAt(2)], 2))
  })
  await waitFor(() => expect(client.request).toHaveBeenCalledTimes(3))
  await act(async () => resolve(page(2, [], 2)))
  expect(view.result.current.status).toBe('ready')
  view.unmount()
})

test('coalesces spaced notification wake-ups within one bounded window', async () => {
  vi.useFakeTimers()
  let through = 1
  const client = connection((_method, { afterSequence }) => {
    const after = Number(afterSequence)
    return page(after, Array.from({ length: through - after }, (_, index) => eventAt(after + index + 1)), through)
  })
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(client.request).toHaveBeenCalledTimes(1)
    through = 2
    await act(async () => { client.notify(2) })
    expect(view.result.current.status).toBe('ready')
    expect(client.request).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    through = 3
    await act(async () => { client.notify(3) })
    await act(async () => { await vi.advanceTimersByTimeAsync(149) })
    expect(client.request).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.snapshot?.cursor).toBe(3)
    expect(view.result.current.status).toBe('ready')
  } finally { view.unmount(); vi.useRealTimers() }
})

test('a phase hint preempts an ordinary queued hint but only an authoritative read updates the room', async () => {
  vi.useFakeTimers()
  let through = 1
  const client = connection((_method, { afterSequence }) => {
    const after = Number(afterSequence)
    return page(after, Array.from({ length: through - after }, (_, index) => eventAt(after + index + 1)), through)
  })
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    through = 2
    await act(async () => { client.notify(2) })
    expect(client.request).toHaveBeenCalledTimes(1)
    through = 3
    await act(async () => { client.notifyEvent(phaseAt(3)) })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.snapshot?.cursor).toBe(3)
    expect(view.result.current.snapshot?.room?.phase).toBe(initial.phase)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(client.request).toHaveBeenCalledTimes(2)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('an uncovered phase hint waits for the active read and immediately follows it without overlapping reads', async () => {
  vi.useFakeTimers()
  let resolve!: (value: GroupChatReadResult) => void
  const client = connection(() => new Promise<GroupChatReadResult>(done => { resolve = done }))
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { client.notifyEvent(phaseAt(2)) })
    expect(client.request).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(page(0, [eventAt(1)], 1)) })
    expect(client.request).toHaveBeenCalledTimes(2)
    await act(async () => { resolve(page(1, [phaseAt(2)], 2)) })
    await act(async () => { client.notifyEvent(phaseAt(2)); await vi.advanceTimersByTimeAsync(1000) })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.snapshot?.cursor).toBe(2)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('a phase hint already covered by the pending reply does not request another read', async () => {
  vi.useFakeTimers()
  let resolve!: (value: GroupChatReadResult) => void
  const client = connection(() => new Promise<GroupChatReadResult>(done => { resolve = done }))
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { client.notifyEvent(phaseAt(2)); resolve(page(0, [eventAt(1), phaseAt(2)], 2)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(client.request).toHaveBeenCalledTimes(1)
    expect(view.result.current.snapshot?.cursor).toBe(2)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('paces slow validated reads with a bounded window and recovers after a fast read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  let resolve!: (value: GroupChatReadResult) => void
  let first = true
  let through = 1
  const client = connection((_method, { afterSequence }) => {
    if (first) { first = false; return new Promise<GroupChatReadResult>(done => { resolve = done }) }
    const after = Number(afterSequence)
    return page(after, Array.from({ length: through - after }, (_, index) => eventAt(after + index + 1)), through)
  })
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await act(async () => resolve(page(0, [eventAt(1)], 1)))
    through = 2
    await act(async () => { client.notify(2) })
    await act(async () => { await vi.advanceTimersByTimeAsync(900) })
    expect(client.request).toHaveBeenCalledTimes(1)
    through = 3
    await act(async () => { client.notify(3) })
    await act(async () => { await vi.advanceTimersByTimeAsync(99) })
    expect(client.request).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.snapshot?.cursor).toBe(3)
    through = 4
    await act(async () => { client.notify(4) })
    await act(async () => { await vi.advanceTimersByTimeAsync(249) })
    expect(client.request).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(client.request).toHaveBeenCalledTimes(3)
    expect(view.result.current.snapshot?.cursor).toBe(4)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('keeps controls ready during a slow background poll and disables them on a real disconnect', async () => {
  vi.useFakeTimers()
  let finish!: (result: GroupChatReadResult) => void
  const client = connection(() => new Promise<GroupChatReadResult>(done => { finish = done }))
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(view.result.current.status).toBe('loading')
    await act(async () => finish(page(0, [eventAt(1)], 1)))
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS) })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.status).toBe('ready')
    await act(async () => { client.dispatchEvent(new Event('close')) })
    expect(view.result.current.status).toBe('disconnected')
    await act(async () => finish(page(1, [], 1)))
    expect(view.result.current.status).toBe('disconnected')
  } finally { view.unmount(); vi.useRealTimers() }
})

test('explicit refresh bypasses the slow-read window without leaving a duplicate queued read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  let resolve!: (value: GroupChatReadResult) => void
  let first = true
  const client = connection((_method, { afterSequence }) => {
    if (first) { first = false; return new Promise<GroupChatReadResult>(done => { resolve = done }) }
    const after = Number(afterSequence)
    return page(after, [eventAt(after + 1)], after + 1)
  })
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await act(async () => resolve(page(0, [eventAt(1)], 1)))
    await act(async () => { client.notify(2); view.result.current.refresh() })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.snapshot?.cursor).toBe(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(client.request).toHaveBeenCalledTimes(2)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('keeps the last confirmed room visible until an uncovered wake-up has all its history pages', async () => {
  vi.useFakeTimers()
  const { memberId, modelSelection } = initial.members[0].profile
  const purpose = { type: 'proposal' } as const
  const callId = 'member-proposal'
  const started: PublicGroupEvent = {
    schemaVersion: 1, sequence: 1, atMs: 1, kind: 'CallStarted',
    payload: { callId, memberId, modelSelection, purpose, snapshot: {
      phase: 'proposing', phaseGeneration: 1, charterRevision: 1, inputEventWatermark: 0,
    } },
  }
  const activity: PublicGroupEvent = {
    schemaVersion: 1, sequence: 2, atMs: 2, kind: 'CallActivity',
    payload: { callId, activity: 'streaming', step: 0 },
  }
  const settled: PublicGroupEvent = {
    schemaVersion: 1, sequence: 3, atMs: 3, kind: 'CallSettled',
    payload: { callId, memberId, purpose, outcome: 'submitted', usage: { accuracy: 'unknown' },
      submission: { type: 'proposal', title: 'Repair', summary: 'Keep the original file', markdown: 'Preserve the original.', assumptions: [], risks: [] },
    },
  }
  let resolve!: (value: GroupChatReadResult) => void
  const client = connection(() => new Promise<GroupChatReadResult>(done => { resolve = done }))
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => {
      client.notifyEvent(settled)
      resolve({ ...page(0, [started], 1), room: { ...initial, phase: 'proposing' } })
    })
    expect(client.request).toHaveBeenCalledTimes(1)
    expect(view.result.current.status).toBe('ready')
    const shown = view.result.current.snapshot
    const completedRoom = { ...initial, phase: 'reviewing' as const, phaseGeneration: 2, lastSequence: 4 }
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(client.request).toHaveBeenCalledTimes(2)
    await act(async () => resolve({ ...page(1, [activity], 4), room: completedRoom }))
    expect(view.result.current.status).toBe('loading') // the authoritative page has a real history gap
    expect(view.result.current.snapshot).toBe(shown)
    expect(client.request).toHaveBeenCalledTimes(3)
    await act(async () => resolve({ ...page(2, [settled, phaseAt(4)], 4), room: completedRoom }))
    expect(view.result.current.snapshot?.events).toContainEqual(settled)
    expect(view.result.current.snapshot?.room).toEqual(completedRoom)
    expect(view.result.current.status).toBe('ready')
  } finally { view.unmount(); vi.useRealTimers() }
})

test('explicit refresh preempts queued notification work and keeps its immediate read barrier', async () => {
  vi.useFakeTimers()
  let through = 1
  const client = connection((_method, { afterSequence }) => {
    const after = Number(afterSequence)
    return page(after, through > after ? [eventAt(through)] : [], through)
  })
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    through = 2
    await act(async () => { client.notify(2) })
    expect(client.request).toHaveBeenCalledTimes(1)
    await act(async () => { view.result.current.refresh() })
    expect(client.request).toHaveBeenCalledTimes(2)
    expect(view.result.current.snapshot?.cursor).toBe(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(client.request).toHaveBeenCalledTimes(2)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('cancels queued notification work when its connection closes or account changes', async () => {
  vi.useFakeTimers()
  const first = connection(() => page(0, [eventAt(1)], 1))
  const second = connection(() => page(0, [eventAt(1)], 1))
  const third = connection(() => page(0, [eventAt(1)], 1))
  const view = renderHook(({ client, scope }) => useGroupRoom(client, scope, initial.roomId), {
    initialProps: { client: first, scope: 'first-account' },
  })
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { first.notify(2); first.close() })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(first.request).toHaveBeenCalledTimes(1)
    expect(view.result.current.status).toBe('disconnected')
    view.rerender({ client: second, scope: 'second-account' })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { second.notify(2) })
    view.rerender({ client: third, scope: 'new-account' })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(second.request).toHaveBeenCalledTimes(1)
    expect(third.request).toHaveBeenCalledTimes(1)
    await act(async () => { third.notify(2) })
    view.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(third.request).toHaveBeenCalledTimes(1)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('a late page from the old account cannot enter the replacement room view', async () => {
  let resolveOld!: (value: GroupChatReadResult) => void
  const first = connection(() => new Promise<GroupChatReadResult>(resolve => { resolveOld = resolve }))
  const second = connection(() => page(0, [eventAt(1)], 1))
  const { result, rerender } = renderHook(
    ({ client, scope }) => useGroupRoom(client, scope, initial.roomId),
    { initialProps: { client: first, scope: 'old-account' } },
  )
  await waitFor(() => expect(first.request).toHaveBeenCalledTimes(1))
  rerender({ client: second, scope: 'new-account' })
  await waitFor(() => expect(result.current.snapshot?.cursor).toBe(1))
  await act(async () => resolveOld(page(0, [eventAt(1), eventAt(2)], 2)))
  expect(result.current.snapshot?.cursor).toBe(1)
  expect(result.current.snapshot?.events).toEqual([eventAt(1)])
})

test('reconciles missing wake-ups serially and stops after the confirmed terminal state', async () => {
  vi.useFakeTimers()
  let through = 1
  let hold: ((value: GroupChatReadResult) => void) | undefined
  let block = false
  const client = connection((_method, { afterSequence }) => {
    if (block) return new Promise<GroupChatReadResult>(resolve => { hold = resolve })
    const after = Number(afterSequence)
    return { ...page(after, after < through ? [eventAt(after + 1)] : [], through),
      room: { ...initial, phase: 'discussing', lastSequence: through } }
  })
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(view.result.current.snapshot?.cursor).toBe(1)
    through = 2
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS - 1) })
    expect(client.request).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(view.result.current.snapshot?.cursor).toBe(2)
    block = true
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS * 4) })
    expect(client.request).toHaveBeenCalledTimes(3)
    await act(async () => { hold!({ ...page(2, [eventAt(3)], 3),
      room: { ...initial, phase: 'closed', lastSequence: 3 } }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS * 4) })
    expect(view.result.current.snapshot?.room?.phase).toBe('closed')
    expect(client.request).toHaveBeenCalledTimes(3)
  } finally { view.unmount(); vi.useRealTimers() }
})

test('reconciliation never retries a rejected read or a disconnected owner', async () => {
  vi.useFakeTimers()
  const client = connection(() => page(0, [eventAt(1)], 1))
  const view = renderHook(() => useGroupRoom(client, 'owned', initial.roomId))
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    client.request.mockRejectedValueOnce(new Error('GROUP_CHAT_AUTHORITY_UNAVAILABLE'))
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS) })
    expect(view.result.current.status).toBe('error')
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS * 4) })
    expect(client.request).toHaveBeenCalledTimes(2)
    act(() => client.close())
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_ROOM_RECONCILE_MS * 4) })
    expect(view.result.current.status).toBe('disconnected')
    expect(client.request).toHaveBeenCalledTimes(2)
  } finally { view.unmount(); vi.useRealTimers() }
})
