import { describe, expect, test, vi } from 'vitest'
import fixtures from '../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState } from '../../../shared/generated/contracts'
import type { GatewayClient } from './gatewayRuntimeTypes'
import { createGatewayGroupChat } from './gatewayGroupChat'

const room = { ...fixtures.GroupChatCreateResult[0].value.room, phase: 'discussing' } as GroupRoomState
const fresh = { ...room, lastSequence: room.lastSequence + 1 }
const stale = new Error('GROUP_CHAT_STALE')
const page = (current = fresh, readOnly = false) => ({
  ...fixtures.GroupChatReadResult[0].value,
  room: current, observedThrough: current.lastSequence, readOnly,
})
const api = (request: ReturnType<typeof vi.fn>) => createGatewayGroupChat({
  request, connect: async () => {}, supportsExperimental: () => true,
} as unknown as GatewayClient)

describe('advancing a phase during member activity', () => {
  test('reconciles a rejected sequence once without advancing a different step', async () => {
    const request = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(page())
      .mockResolvedValueOnce({ room: fresh })
    await api(request).advance(room)
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ['group/advance', { roomId: room.roomId, expectedSequence: room.lastSequence }],
      ['group/read', { roomId: room.roomId, afterSequence: room.lastSequence, limit: 16 }],
      ['group/advance', { roomId: room.roomId, expectedSequence: fresh.lastSequence }],
    ])
  })
  test.each(['GROUP_CHAT_COMMAND_UNCONFIRMED', 'GROUP_CHAT_AUTHORITY_UNAVAILABLE'])(
    'does not replay %s', async reason => {
      const error = new Error(reason)
      const request = vi.fn().mockRejectedValue(error)
      await expect(api(request).advance(room)).rejects.toBe(error)
      expect(request).toHaveBeenCalledOnce()
    }
  )
  test('bounds consecutive stale rejections', async () => {
    const newer = { ...fresh, lastSequence: fresh.lastSequence + 1 }
    const request = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(page())
      .mockRejectedValueOnce(stale).mockResolvedValueOnce(page(newer))
      .mockRejectedValueOnce(stale)
    await expect(api(request).advance(room)).rejects.toBe(stale)
    expect(request).toHaveBeenCalledTimes(5)
  })
  test('reconciles a baseline and call starts racing the same step', async () => {
    const newer = { ...fresh, lastSequence: fresh.lastSequence + 1 }
    const request = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(page())
      .mockRejectedValueOnce(stale).mockResolvedValueOnce(page(newer))
      .mockResolvedValueOnce({ room: newer })
    await api(request).advance(room)
    expect(request.mock.calls[4].slice(0, 2)).toEqual(['group/advance', {
      roomId: room.roomId, expectedSequence: newer.lastSequence,
    }])
  })
  test('never repeats an ambiguous result after reconciliation', async () => {
    const unknown = new Error('GROUP_CHAT_COMMAND_UNCONFIRMED')
    const request = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(page())
      .mockRejectedValueOnce(unknown)
    await expect(api(request).advance(room)).rejects.toBe(unknown)
    expect(request).toHaveBeenCalledTimes(3)
  })
  test.each([
    { ...fresh, phase: 'listing_decisions' },
    { ...fresh, phaseGeneration: room.phaseGeneration + 1 },
    { ...fresh, charterRevision: room.charterRevision + 1 },
    { ...fresh, paused: 'user' },
    { ...fresh, author: room.members[1].profile.memberId },
    { ...fresh, policy: { ...room.policy, autoAdoptDecisions: !room.policy.autoAdoptDecisions } },
    { ...fresh, members: room.members.map((member, index) => index ? member : {
      ...member, profile: { ...member.profile, displayName: 'Changed member' },
    }) },
    { ...fresh, roomId: 'different-room' },
    room,
  ] as GroupRoomState[])('preserves a changed intent or scope: %j', async current => {
    const request = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(page(current))
    await expect(api(request).advance(room)).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(2)
  })
  test('does not act on a read-only projection', async () => {
    const request = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(page(fresh, true))
    await expect(api(request).advance(room)).rejects.toBe(stale)
    expect(request).toHaveBeenCalledTimes(2)
  })
  test('does not retry after its owner cancels the read', async () => {
    const controller = new AbortController()
    const request = vi.fn().mockRejectedValueOnce(stale).mockImplementationOnce(async () => {
      controller.abort()
      return page()
    })
    await expect(api(request).advance(room, controller.signal)).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(2)
  })
})
