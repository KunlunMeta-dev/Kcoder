import { expect, it } from 'vitest'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { decisionArbiter, groupFeed, groupMessageRows } from './groupRoomPresentation'

it('labels only unfinished members of the original phase and suppresses guesses after a withheld row', () => {
  const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const [first, second] = room.members.map(member => member.profile)
  const joined = { ...second, memberId: 'joined-later', displayName: 'Later arrival' }
  const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
  const snapshot = {
    phase: 'proposing' as const,
    charterRevision: 1,
    phaseGeneration: 2,
    inputEventWatermark: 1,
  }
  const events: PublicGroupEvent[] = [
    {
      ...envelope(1),
      kind: 'RoomCreated',
      payload: {
        roomId: room.roomId,
        charter: room.charter,
        charterRevision: room.charterRevision,
        members: [first, second],
        author: first.memberId,
        baseline: room.baseline,
        budget: room.budget,
        policy: room.policy,
        webEnabled: room.webEnabled,
        language: room.language,
      },
    },
    {
      ...envelope(2),
      kind: 'PhaseChanged',
      payload: { from: 'configuring', reason: 'user_advanced', snapshot },
    },
    {
      ...envelope(3),
      kind: 'CallStarted',
      payload: {
        callId: 'proposal',
        memberId: first.memberId,
        purpose: { type: 'proposal' },
        modelSelection: first.modelSelection,
        snapshot,
      },
    },
    {
      ...envelope(4),
      kind: 'CallSettled',
      payload: {
        callId: 'proposal',
        memberId: first.memberId,
        purpose: { type: 'proposal' },
        outcome: 'submitted',
        responseEffect: 'responded',
        usage: { accuracy: 'unknown' },
        submission: {
          type: 'proposal',
          title: 'Proposal',
          summary: '',
          markdown: 'Proposal content',
          assumptions: [],
          risks: [],
        },
      },
    },
    { ...envelope(5), kind: 'MemberRemoved', payload: { memberId: second.memberId } },
    { ...envelope(6), kind: 'MemberJoined', payload: { member: joined } },
    {
      ...envelope(7),
      kind: 'PhaseChanged',
      payload: {
        from: 'proposing',
        reason: 'skipped',
        snapshot: { ...snapshot, phase: 'discussing', phaseGeneration: 3, inputEventWatermark: 6 },
      },
    },
  ]
  const exit = events.at(-1)!
  expect(groupMessageRows(events).at(-1)?.unanswered).toEqual([second.displayName])
  expect(
    groupMessageRows([
      ...events.slice(0, -1),
      { ...envelope(7), withheld: 'unknown_kind' },
      { ...exit, ...envelope(8) },
    ]).at(-1)?.unanswered
  ).toBeUndefined()
})

it('keeps questions to the recorder and its answers out of the members feed', () => {
  const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const recorder = room.members[0].profile
  const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
  const purpose = { type: 'consult_answer' as const, questionSequence: 1 }
  const settled = {
    callId: 'answer',
    memberId: recorder.memberId,
    purpose,
    usage: { accuracy: 'unknown' as const },
  }
  const events: PublicGroupEvent[] = [
    {
      ...envelope(1),
      kind: 'ConsultAsked',
      payload: { clientRequestId: 'ask', question: 'Secret?' },
    },
    {
      ...envelope(2),
      kind: 'CallStarted',
      payload: {
        callId: 'answer',
        memberId: recorder.memberId,
        modelSelection: recorder.modelSelection,
        purpose,
        snapshot: {
          phase: 'discussing',
          charterRevision: 1,
          phaseGeneration: 2,
          inputEventWatermark: 1,
        },
      },
    },
    {
      ...envelope(3),
      kind: 'CallSettled',
      payload: {
        ...settled,
        outcome: 'submitted',
        submission: { type: 'consult_answered', markdown: 'Private answer' },
      },
    },
    // Even a failure that would otherwise be announced for a member stays private.
    {
      ...envelope(4),
      kind: 'CallSettled',
      payload: {
        ...settled,
        outcome: 'provider_error',
        providerFailure: 'context_length_exceeded',
      },
    },
    {
      ...envelope(5),
      kind: 'UserMessage',
      payload: { clientMessageId: 'm', content: 'Public', mentions: [], interrupt: false },
    },
  ]
  expect(groupMessageRows(events, room.members)).toEqual([
    { sequence: 5, label: 'you', body: 'Public' },
  ])
})

it('marks auto arbitration changes as separators and keeps arbitration settlements out of the chat', () => {
  const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const [first, second] = room.members.map(member => member.profile)
  const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
  const events: PublicGroupEvent[] = [
    { ...envelope(1), kind: 'AutoArbitrationChanged', payload: { enabled: true } },
    {
      ...envelope(2),
      kind: 'CallStarted',
      payload: {
        callId: 'arbitrate',
        memberId: second.memberId,
        purpose: { type: 'arbitrate' },
        modelSelection: second.modelSelection,
        snapshot: {
          phase: 'user_resolving',
          charterRevision: 1,
          phaseGeneration: 4,
          inputEventWatermark: 1,
        },
      },
    },
    {
      ...envelope(3),
      kind: 'CallSettled',
      payload: {
        callId: 'arbitrate',
        memberId: second.memberId,
        purpose: { type: 'arbitrate' },
        outcome: 'submitted',
        responseEffect: 'responded',
        usage: { accuracy: 'unknown' },
        submission: {
          type: 'decisions_arbitrated',
          resolutions: [{ decisionId: 'tie', optionRevision: 2, chosen: 'a', rationale: 'Safer' }],
        },
      },
    },
    { ...envelope(4), kind: 'AutoArbitrationChanged', payload: { enabled: false } },
  ]
  expect(groupMessageRows(events, room.members)).toEqual([
    { sequence: 1, label: 'autoArbitration.on' },
    { sequence: 4, label: 'autoArbitration.off' },
  ])
  const decision = (optionRevision: number) => ({
    draft: { decisionId: 'tie', optionRevision, question: 'Tie', options: [] },
    state: 'resolved' as const,
  })
  expect(decisionArbiter(decision(2), events)).toBe(second.memberId)
  // A different revision was not settled by that call.
  expect(decisionArbiter(decision(1), events)).toBeUndefined()
  expect(first.memberId).not.toBe(second.memberId)
})

it('summarizes every kind of meeting item, arbitration and audits included, and keeps the record calls out', () => {
  const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const [first, second] = room.members.map(member => member.profile)
  const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
  const settled = (
    sequence: number,
    memberId: string,
    purpose: Extract<PublicGroupEvent, { kind: 'CallSettled' }>['payload']['purpose'],
    submission: Extract<PublicGroupEvent, { kind: 'CallSettled' }>['payload']['submission']
  ): PublicGroupEvent => ({
    ...envelope(sequence),
    kind: 'CallSettled',
    payload: {
      callId: `c${sequence}`,
      memberId,
      purpose,
      outcome: 'submitted',
      usage: { accuracy: 'unknown' },
      submission,
    },
  })
  const summary = (sequence: number, sourceSequence: number) =>
    settled(
      sequence,
      'recorder',
      { type: 'message_summary', sourceSequence },
      {
        type: 'message_summarized',
        sourceSequence,
        markdown: `Summary of ${sourceSequence}`,
      }
    )
  const events: PublicGroupEvent[] = [
    settled(
      1,
      first.memberId,
      { type: 'proposal' },
      { type: 'proposal', title: 'Plan A', summary: '', markdown: 'A', assumptions: [], risks: [] }
    ),
    settled(
      2,
      second.memberId,
      { type: 'review' },
      {
        type: 'review',
        reviews: [{ proposalCallId: 'c1', strengths: [], problems: [], questions: [] }],
      }
    ),
    settled(
      3,
      first.memberId,
      { type: 'audit', planVersion: 1 },
      {
        type: 'plan_audited',
        faithful: true,
        issues: [],
        planSha256: 'x',
        planVersion: 1,
      }
    ),
    settled(
      4,
      second.memberId,
      { type: 'arbitrate' },
      {
        type: 'decisions_arbitrated',
        resolutions: [{ decisionId: 'd', optionRevision: 1, chosen: 'a', rationale: 'Safer' }],
      }
    ),
    summary(5, 1),
    summary(6, 2),
    summary(7, 3),
    summary(8, 4),
    settled(
      9,
      'recorder',
      { type: 'minutes' },
      {
        type: 'minutes_updated',
        direction: 'A',
        consensus: [],
        openQuestions: [],
        markdown: 'M',
        coversThroughSequence: 4,
      }
    ),
  ]
  const { rows, awaitingSummary } = groupFeed(events, room.members, true)
  expect(awaitingSummary).toBe(0)
  expect(rows.map(row => [row.sequence, row.memberId, row.tag, row.item?.summary])).toEqual([
    [1, first.memberId, 'proposal', 'Summary of 1'],
    [2, second.memberId, 'review', 'Summary of 2'],
    [3, first.memberId, 'audit', 'Summary of 3'],
    [4, second.memberId, 'arbitration', 'Summary of 4'],
  ])
  // A review names the proposal it reviewed by title while that proposal is loaded.
  expect(rows[1].item?.reviewed).toEqual(['Plan A'])
  // The full-text feed keeps its earlier shape: no audit or arbitration rows.
  expect(groupMessageRows(events, room.members).map(row => row.sequence)).toEqual([1])
})

it('shows the host convergence judgment and its reason in the chat and the summarized feed', () => {
  const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
  const host = room.members[0].profile
  const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
  const judged = (sequence: number, close: boolean, reason: string): PublicGroupEvent => ({
    ...envelope(sequence),
    kind: 'CallSettled',
    payload: {
      callId: `converge-${sequence}`,
      memberId: host.memberId,
      purpose: { type: 'converge', afterMessages: 6 },
      outcome: 'submitted',
      responseEffect: 'responded',
      usage: { accuracy: 'unknown' },
      submission: { type: 'convergence_judged', close, reason },
    },
  })
  const events = [
    judged(1, false, 'The cache key is still open.'),
    judged(2, true, 'Positions are clear.'),
  ]
  const expected = [
    { sequence: 1, label: 'convergence.continue', body: 'The cache key is still open.' },
    { sequence: 2, label: 'convergence.close', body: 'Positions are clear.' },
  ]
  expect(groupMessageRows(events, room.members)).toEqual(expected)
  expect(groupFeed(events, room.members, true).rows).toEqual(expected)
})
