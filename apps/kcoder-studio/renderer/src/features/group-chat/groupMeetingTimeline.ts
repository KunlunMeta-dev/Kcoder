import type {
  AcceptedSubmission,
  GroupPhase,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'
import { consultThread } from './groupConsult'
import { legacyProgressReply } from './chatPreview'
import { activeRecorder } from './groupRoomRecord'
import { groupFeed, type GroupMessageRow } from './groupRoomPresentation'

export const meetingPhases: readonly GroupPhase[] = [
  'configuring',
  'proposing',
  'reviewing',
  'discussing',
  'listing_decisions',
  'voting',
  'user_resolving',
  'drafting',
  'auditing',
  'awaiting_final',
  'finalized',
]

const workPhases: Record<string, GroupPhase> = {
  proposal: 'proposing',
  review: 'reviewing',
  speak: 'discussing',
  list_decisions: 'listing_decisions',
  ballot: 'voting',
  arbitrate: 'user_resolving',
  draft: 'drafting',
  audit: 'auditing',
}

/** Attribute delayed submissions to their call's phase, never to the recorder's arrival. */
export function meetingTimeline(
  events: readonly PublicGroupEvent[],
  rows: readonly GroupMessageRow[]
) {
  const phases = new Map<number, GroupPhase>()
  const calls = new Map<string, GroupPhase>()
  const submissions = new Map<number, AcceptedSubmission>()
  let current: GroupPhase = 'configuring'
  for (const event of events) {
    if ('withheld' in event) continue
    if (event.kind === 'PlanFinalized') current = 'finalized'
    if (event.kind === 'CharterUpdated' && event.payload.discussion) current = event.payload.discussion.phase
    if (event.kind === 'PhaseChanged') current = event.payload.snapshot.phase
    if (event.kind === 'CallStarted') calls.set(event.payload.callId, event.payload.snapshot.phase)
    if (event.kind === 'CallSettled' && event.payload.submission &&
        !['consult_answered', 'recorder_answered'].includes(event.payload.submission.type))
      submissions.set(event.sequence, event.payload.submission)
    phases.set(
      event.sequence,
      event.kind === 'CallSettled'
        ? (calls.get(event.payload.callId) ??
            workPhases[event.payload.purpose?.type ?? ''] ??
            current)
        : current
    )
  }
  const first = new Map<GroupPhase, number>()
  const timeline = rows.map(row => {
    const phase = phases.get(row.sequence) ?? 'configuring'
    if (row.memberId && !first.has(phase)) first.set(phase, row.sequence)
    const submission = submissions.get(row.sequence)
    return {
      ...row,
      phase,
      ...(row.memberId && submission && !row.item
        ? {
            item: {
              kind: row.tag ?? ('message' as const),
              memberId: row.memberId,
              speaker: row.speaker,
              submission,
            },
          }
        : {}),
    }
  })
  return { rows: timeline, first }
}

const suggestionMarker = /(?:^|\n)\[SUGGEST_MEETING\]\s*$/u

export function latestMeetingSuggestion(events: readonly PublicGroupEvent[], room: GroupRoomState) {
  if (room.phase !== 'configuring') return
  const message = consultThread(events, room).filter(row => row.meetingFollowUp).at(-1)
  if (message?.targets.length === 0 && message.question && message.slots.some(slot =>
    slot.memberId === room.author && slot.state === 'answered' && suggestionMarker.test(slot.markdown))) return message
}

export function projectMeeting(events: readonly PublicGroupEvent[], room: GroupRoomState, summarized = !!activeRecorder(room)) {
  const feed = groupFeed(events, room.members, summarized, true)
  const messages = feed.rows.filter(row => row.tag !== 'plan' && (
    row.memberId || row.label === 'you' || row.label === 'correctionAdded' || row.unanswered?.length
  ))
  for (const exchange of consultThread(events, room)) {
    if (exchange.clientRequestId?.startsWith('chair-opening-')) continue
    if (!exchange.question && !exchange.slots.some(slot => slot.state === 'answered')) continue
    if (exchange.question) {
      const statusRequest = exchange.meetingFollowUp && !exchange.targets.length &&
        /^(?:请问|请|想问一下|我想知道|麻烦)?\s*(?:现在|目前|当前)?\s*(?:做到哪|进展如何|进度如何|进度怎么样|进度到哪|查(?:下|一下)?进度|what(?:'s| is) the (?:progress|status)|how(?:'s| is) (?:it|the task) going)/iu.test(exchange.question.trim())
      messages.push({ sequence: exchange.questionSequence, label: 'you', statusRequest, body: [exchange.question, ...(exchange.attachments ?? [])].join('\n') })
    }
    for (const slot of exchange.slots) {
      if (slot.state !== 'answered' && slot.state !== 'failed') continue
      const speaker = room.members.find(member => member.profile.memberId === slot.memberId)?.profile.displayName
      if (exchange.meetingFollowUp && slot.state === 'answered' && !exchange.targets.length && slot.memberId === room.author) {
        if (slot.markdown.trim() === 'ANSWER') continue
        if (slot.markdown.trim() === 'REVISION_LIMIT') {
          messages.push({ sequence: slot.answerSequence, label: 'consult.revisionLimit' })
          continue
        }
        if (slot.markdown.trim() === 'REVISE') {
          messages.push({ sequence: slot.answerSequence, label: 'consult.revising' })
          continue
        }
      }
      if (slot.state === 'failed') {
        messages.push({ sequence: slot.answerSequence, replyTo: exchange.question,
          label: slot.outcome === 'cancelled' ? 'consult.replyCancelled' : 'consult.replyFailed' })
        continue
      }
      const body = exchange.meetingFollowUp && slot.memberId === room.author && !exchange.targets.length
        ? slot.markdown.replace(suggestionMarker, '').trim() : slot.markdown
      messages.push({ sequence: slot.answerSequence, replyTo: exchange.question, label: 'unknownMember',
        body, speaker, memberId: slot.memberId, item: { kind: 'message', speaker, memberId: slot.memberId,
          submission: { type: 'consult_answered', markdown: body } } })
    }
  }
  messages.sort((a,b) => a.sequence - b.sequence)
  const questions = new Set<string>()
  for (const row of messages) {
    if ((row.label === 'you' || row.label === 'correctionAdded') && row.body) questions.add(row.body.trim())
    const sub = row.item?.submission
    if (sub?.type !== 'member_message') continue
    const reply = legacyProgressReply(sub.content)
    if (reply && questions.has(reply.quote)) {
      row.replyTo = reply.quote
      row.previewBody = reply.answer
    }
  }
  return meetingTimeline(events, messages)
}
