import { describe, expect, it } from 'vitest'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type {
  GroupMember,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'
import { consultBlocker, consultThread, defaultConsultAnswerer } from './groupConsult'

const base = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const [architect, reviewer] = base.members
const recorder: GroupMember = {
  ...architect,
  profile: { ...architect.profile, memberId: '9', displayName: 'Scribe', role: 'recorder' },
}
const room = { ...base, phase: 'discussing', paused: null, members: [...base.members, recorder] } as GroupRoomState

const snapshot = { phase: 'discussing' as const, charterRevision: 1, phaseGeneration: 2, inputEventWatermark: 1 }
const envelope = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
const asked = (sequence: number, question: string, targets?: string[]): PublicGroupEvent => ({
  ...envelope(sequence),
  kind: 'ConsultAsked',
  payload: { clientRequestId: `request-${sequence}`, question, ...(targets ? { targets } : {}) },
})
const purpose = (questionSequence: number) => ({ type: 'consult_answer' as const, questionSequence })
const started = (sequence: number, questionSequence: number, memberId: string): PublicGroupEvent => ({
  ...envelope(sequence),
  kind: 'CallStarted',
  payload: {
    callId: `call-${questionSequence}-${memberId}`,
    memberId,
    modelSelection: architect.profile.modelSelection,
    purpose: purpose(questionSequence),
    snapshot,
  },
})
const settled = (
  sequence: number,
  questionSequence: number,
  memberId: string,
  outcome: 'submitted' | 'timeout' | 'provider_error',
  markdown?: string
): PublicGroupEvent => ({
  ...envelope(sequence),
  kind: 'CallSettled',
  payload: {
    callId: `call-${questionSequence}-${memberId}`,
    memberId,
    purpose: purpose(questionSequence),
    outcome,
    usage: { accuracy: 'unknown' },
    ...(outcome === 'provider_error' ? { providerFailure: 'rate_limit' as const } : {}),
    submission: markdown === undefined ? null : { type: 'consult_answered', markdown },
  },
})

describe('consultation thread', () => {
  it('gives each named member one answer slot in the order the user named them', () => {
    const thread = consultThread(
      [
        asked(3, 'Which risk matters most?', [reviewer.profile.memberId, architect.profile.memberId]),
        started(4, 3, architect.profile.memberId),
        settled(5, 3, architect.profile.memberId, 'submitted', 'Rollback'),
        started(6, 3, reviewer.profile.memberId),
      ],
      room
    )
    expect(thread).toEqual([
      {
        questionSequence: 3,
        question: 'Which risk matters most?',
        clientRequestId: 'request-3',
        targets: [reviewer.profile.memberId, architect.profile.memberId],
        slots: [
          { memberId: reviewer.profile.memberId, state: 'pending' },
          { memberId: architect.profile.memberId, state: 'answered', answerSequence: 5, markdown: 'Rollback' },
        ],
      },
    ])
  })

  it('sends an unnamed question to the recorder, else to the arbiter', () => {
    expect(defaultConsultAnswerer(room)).toBe(recorder.profile.memberId)
    expect(defaultConsultAnswerer(base)).toBe(base.author)
    const removed = {
      ...room,
      members: [...base.members, { ...recorder, status: { state: 'removed' as const } }],
    }
    expect(defaultConsultAnswerer(removed)).toBe(base.author)
    const [pending] = consultThread([asked(3, 'Status?')], room)
    expect(pending.slots).toEqual([{ memberId: recorder.profile.memberId, state: 'pending' }])
    // The host's actual answerer replaces the expectation once its call starts.
    const [answered] = consultThread(
      [asked(3, 'Status?'), settled(4, 3, architect.profile.memberId, 'submitted', 'On track')],
      room
    )
    expect(answered.slots.map(slot => [slot.memberId, slot.state])).toEqual([
      [architect.profile.memberId, 'answered'],
    ])
  })

  it('reports failures with their reason, including a submission that is not an answer', () => {
    const [failed] = consultThread(
      [
        asked(3, 'Q', [architect.profile.memberId, reviewer.profile.memberId]),
        settled(4, 3, architect.profile.memberId, 'provider_error'),
        settled(5, 3, reviewer.profile.memberId, 'submitted'),
      ],
      room
    )
    expect(failed.slots).toEqual([
      {
        memberId: architect.profile.memberId,
        state: 'failed',
        answerSequence: 4,
        outcome: 'provider_error',
        providerFailure: 'rate_limit',
      },
      { memberId: reviewer.profile.memberId, state: 'failed', answerSequence: 5, outcome: 'no_submission' },
    ])
  })

  it('marks answers that cannot start for an offline member or an ended room', () => {
    const offline = {
      ...room,
      members: [
        { ...architect, status: { state: 'offline' as const, reason: 'model_unavailable' as const } },
        reviewer,
        recorder,
      ],
    }
    const events = [asked(3, 'Q', [architect.profile.memberId, reviewer.profile.memberId])]
    expect(consultThread(events, offline)[0].slots.map(slot => slot.state)).toEqual([
      'unavailable',
      'pending',
    ])
    const ended = consultThread(events, { ...room, phase: 'closed' })[0].slots
    expect(ended).toEqual([
      { memberId: architect.profile.memberId, state: 'pending' },
      { memberId: reviewer.profile.memberId, state: 'pending' },
    ])
  })

  it('lists questions oldest first and keeps answers whose question is no longer loaded', () => {
    const thread = consultThread(
      [
        settled(21, 2, recorder.profile.memberId, 'submitted', 'Answer'),
        asked(22, 'Next'),
        { ...envelope(23), withheld: 'unknown_kind' },
      ],
      room
    )
    expect(thread.map(({ questionSequence, question, slots }) => ({ questionSequence, question, states: slots.map(slot => slot.state) }))).toEqual([
      { questionSequence: 2, question: undefined, states: ['answered'] },
      { questionSequence: 22, question: 'Next', states: ['pending'] },
    ])
  })

  it('allows independent questions while paused and respects configuration and budget', () => {
    expect(consultBlocker(room)).toBeUndefined()
    expect(consultBlocker({ ...room, paused: 'user' })).toBeUndefined()
    expect(consultBlocker({ ...room, paused: 'budget_reached' })).toBe('paused')
    expect(consultBlocker({ ...room, phase: 'configuring' })).toBe('configuring')
    expect(consultBlocker({ ...room, phase: 'finalized' })).toBeUndefined()
    expect(consultBlocker({ ...room, phase: 'closed' })).toBeUndefined()
  })
})
