import { expect, it } from 'vitest'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { AcceptedSubmission, GroupCallPurpose, GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { consultThread } from './groupConsult'
import { groupFeed, itemSummaries, latestMinutes } from './groupRoomPresentation'
import { resolutionSource } from './groupRoomRecord'

const room = fixtures.GroupChatCreateResult[0].value.room as GroupRoomState
const [first, second] = room.members.map(member => member.profile)
const frame = (sequence: number) => ({ schemaVersion: 1 as const, sequence, atMs: sequence })
const asked = (sequence: number, task?: { type: 'display_summary'; sourceSequence: number } | {
  type: 'adjudication'; decision: { decisionId: string; optionRevision: number }
}): PublicGroupEvent => ({
  ...frame(sequence), kind: 'RecorderAsked',
  payload: { clientRequestId: `old-${sequence}`, question: `Question ${sequence}`, ...(task ? { task } : {}) },
})
const settled = (sequence: number, memberId: string, purpose: GroupCallPurpose,
  submission: AcceptedSubmission): PublicGroupEvent => ({
  ...frame(sequence), kind: 'CallSettled', payload: {
    callId: `old-call-${sequence}`, memberId, purpose, outcome: 'submitted',
    responseEffect: 'responded', usage: { accuracy: 'unknown' }, submission,
  },
})
const speech = (sequence: number, memberId: string) => settled(sequence, memberId,
  { type: 'speak', floorToken: `floor-${sequence}` },
  { type: 'member_message', content: `Full speech ${sequence}`, evidence: [], mentions: [], questionForUser: false })
const summary = (sequence: number, questionSequence: number, sourceSequence: number) => settled(
  sequence, 'old-recorder', { type: 'recorder_answer', questionSequence }, {
    type: 'recorder_answered', markdown: `Summary ${sourceSequence}`,
    displaySummary: { sourceSequence, direction: 'Current direction', consensus: ['A'], unresolved: ['B'] },
  })

it('restores old summary bubbles in speech order with the original speakers and full text', () => {
  const events = [speech(1, first.memberId), speech(2, second.memberId),
    asked(3, { type: 'display_summary', sourceSequence: 1 }),
    asked(4, { type: 'display_summary', sourceSequence: 2 }), summary(5, 4, 2), summary(6, 3, 1)]
  const feed = groupFeed(events, room.members, true)
  expect(feed.awaitingSummary).toBe(0)
  expect(feed.rows.map(row => [row.sequence, row.memberId, row.item?.summary, row.item?.submission])).toEqual([
    [1, first.memberId, 'Summary 1', { type: 'member_message', content: 'Full speech 1', evidence: [], mentions: [], questionForUser: false }],
    [2, second.memberId, 'Summary 2', { type: 'member_message', content: 'Full speech 2', evidence: [], mentions: [], questionForUser: false }],
  ])
  expect(consultThread(events, room)).toEqual([])
})

it('requires a matching host task before attaching a historical summary or minutes', () => {
  const orphan = summary(5, 3, 1)
  expect(itemSummaries([orphan]).size).toBe(0)
  expect(latestMinutes([orphan])).toBeUndefined()
  const mismatched = [asked(3, { type: 'display_summary', sourceSequence: 2 }), orphan]
  expect(itemSummaries(mismatched).size).toBe(0)
  expect(latestMinutes(mismatched)).toBeUndefined()
  expect(consultThread(mismatched, room)).toEqual([])
})

it('does not claim that old minutes cover events newer than their source', () => {
  const events = [asked(3, { type: 'display_summary', sourceSequence: 1 }), summary(5, 3, 1)]
  expect(latestMinutes(events)).toEqual({ sequence: 5, direction: 'Current direction',
    consensus: ['A'], openQuestions: ['B'], markdown: 'Summary 1', coversThroughSequence: 1 })
  events.push(settled(6, 'recorder', { type: 'minutes' }, { type: 'minutes_updated', direction: 'New',
    consensus: [], openQuestions: [], markdown: 'New minutes', coversThroughSequence: 2 }))
  expect(latestMinutes(events)?.markdown).toBe('New minutes')
})

it('keeps old user questions separate and uses the actual answerer after an author handoff', () => {
  const events = [asked(3), settled(4, first.memberId, { type: 'recorder_answer', questionSequence: 3 },
    { type: 'recorder_answered', markdown: 'Private answer' }),
    asked(5, { type: 'adjudication', decision: { decisionId: 'd', optionRevision: 1 } }),
    settled(6, second.memberId, { type: 'recorder_answer', questionSequence: 5 },
      { type: 'recorder_answered', markdown: 'Automatic adjudication' })]
  const thread = consultThread(events, { ...room, author: second.memberId })
  expect(thread).toHaveLength(1)
  expect(thread[0].slots).toEqual([{ memberId: first.memberId, state: 'answered', answerSequence: 4,
    markdown: 'Private answer' }])
  expect(groupFeed(events, room.members, false).rows).toEqual([])
})

it('preserves old tally and adjudicator attribution without changing the saved resolution', () => {
  const base = { chosen: 'a', decisionId: 'd', optionRevision: 1, overrideTally: false }
  expect(resolutionSource(base)).toBe('user')
  expect(resolutionSource({ ...base, adoptedWithoutUser: true })).toBe('tally')
  const resolution = { ...base, adjudicator: first.memberId }
  expect(resolutionSource(resolution)).toBe('arbiter')
  expect(resolution).toEqual({ ...base, adjudicator: first.memberId })
})
