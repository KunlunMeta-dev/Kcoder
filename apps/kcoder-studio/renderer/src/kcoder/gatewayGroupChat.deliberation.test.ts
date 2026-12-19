import { describe, expect, test, vi } from 'vitest'
import fixtures from '../../../shared/generated/examples.group-chat.json'
import type { GroupChatControlParams, GroupRoomState } from '../../../shared/generated/contracts'
import type { GatewayClient } from './gatewayRuntimeTypes'
import { createGatewayGroupChat } from './gatewayGroupChat'

const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const newer = { ...room, lastSequence: room.lastSequence + 1,
  usage: { ...room.usage, measuredTokens: room.usage.measuredTokens + 1 } }
const stale = new Error('GROUP_CHAT_STALE')
const page = (current = newer, readOnly = false) => ({
  ...fixtures.GroupChatReadResult[0].value, room: current, observedThrough: current.lastSequence, readOnly,
})
const api = (request: ReturnType<typeof vi.fn>) => createGatewayGroupChat({
  request, connect: async () => {}, supportsExperimental: () => true,
} as unknown as GatewayClient)

describe('a deliberation edit racing recorder settlements', () => {
  test.each(['withCurrentBudget', 'withCurrentCharter'] as const)(
    '%s keeps the pending edit when a member completes a turn', async method => {
      const active = { ...newer, members: newer.members.map(member => ({
        ...member, speakCount: member.speakCount + 1,
      })) }
      const request = vi.fn().mockResolvedValue(page(active))
      const submit = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce({ room: active })
      await api(request)[method](room, submit)
      expect(submit.mock.calls.map(([location]) => location.expectedSequence)).toEqual([
        room.lastSequence, active.lastSequence,
      ])
    }
  )
  test.each(['withCurrentBudget', 'withCurrentCharter'] as const)(
    '%s stops when the agenda changes', async method => {
      const changed = { ...newer, charterRevision: room.charterRevision + 1 }
      const submit = vi.fn().mockRejectedValue(stale)
      await expect(api(vi.fn().mockResolvedValue(page(changed)))[method](room, submit)).rejects.toBe(stale)
      expect(submit).toHaveBeenCalledOnce()
    }
  )
  test('reconciles usage-only movement after a definite rejection', async () => {
    const request = vi.fn().mockResolvedValue(page())
    const submit = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce({ room: newer })
    await api(request).withCurrentSequence(room, submit)
    expect(submit.mock.calls.map(([value]) => value)).toEqual([
      { roomId: room.roomId, expectedSequence: room.lastSequence },
      { roomId: room.roomId, expectedSequence: newer.lastSequence },
    ])
    expect(request).toHaveBeenCalledOnce()
  })
  test.each([
    { ...newer, phaseGeneration: room.phaseGeneration + 1 },
    { ...newer, charterRevision: room.charterRevision + 1 },
    { ...newer, paused: 'user' },
    { ...newer, baseline: { kind: 'git', branch: 'main', head: 'a'.repeat(40), dirtyDiffSha256: 'b'.repeat(64), dirtyFileCount: 1 } },
    { ...newer, decisions: [{ state: 'draft', draft: { decisionId: 'd1', optionRevision: 1,
      question: 'Changed question', options: [{ optionId: 'o1', label: 'First', detail: '' }] } }] },
    { ...newer, plan: { version: 1, sha256: 'a'.repeat(64), markdown: 'Changed plan', audits: [], editedByUserAfterAudit: false } },
    { ...newer, policy: { ...room.policy, autoAdoptDecisions: !room.policy.autoAdoptDecisions } },
    { ...newer, budget: { ...room.budget, totalTokens: 1 } },
    { ...newer, author: 'other' },
  ] satisfies GroupRoomState[])('does not carry an edit across changed context: %j', async current => {
    const request = vi.fn().mockResolvedValue(page(current))
    const submit = vi.fn().mockRejectedValue(stale)
    await expect(api(request).withCurrentSequence(room, submit)).rejects.toBe(stale)
    expect(submit).toHaveBeenCalledOnce()
  })
  test.each(['GROUP_CHAT_COMMAND_UNCONFIRMED', 'GROUP_CHAT_INVALID_COMMAND'])(
    'never replays %s', async label => {
      const request = vi.fn()
      const error = new Error(label)
      const submit = vi.fn().mockRejectedValue(error)
      await expect(api(request).withCurrentSequence(room, submit)).rejects.toBe(error)
      expect(request).not.toHaveBeenCalled()
      expect(submit).toHaveBeenCalledOnce()
    }
  )
  test('cancellation after the read prevents another submission', async () => {
    const controller = new AbortController()
    const request = vi.fn().mockImplementation(async () => { controller.abort(); return page() })
    const submit = vi.fn<(location: GroupChatControlParams) => Promise<never>>().mockRejectedValue(stale)
    await expect(api(request).withCurrentSequence(room, submit, controller.signal)).rejects.toThrow()
    expect(submit).toHaveBeenCalledOnce()
  })
})
