import type {
  GroupCallOutcome,
  GroupMember,
  GroupRoomState,
  ProviderFailureCategory,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'
import { isRecorder } from './groupRoomRecord'

/** The host accepts a consultation question of at most this many characters. */
export const MAX_CONSULT_QUESTION_CHARS = 4000

/** A consultation names at most this many members. */
export const MAX_CONSULT_TARGETS = 6

/** Why the host would refuse a consultation now, or undefined when one can be asked. */
export function consultBlocker(
  room: GroupRoomState
): 'paused' | 'configuring' | 'ended' | undefined {
  if (room.phase === 'configuring') return 'configuring'
  if (room.paused === 'budget_reached') return 'paused'
  return undefined
}

/** Who answers a consultation that names nobody: the recorder, else the arbiter. */
export function defaultConsultAnswerer(room: GroupRoomState) {
  return room.members.find(member => isRecorder(member) && member.status.state !== 'removed')
    ?.profile.memberId ?? room.author
}

/** Members a consultation can name: the host accepts only online members. */
export function consultCandidates(room: GroupRoomState): GroupMember[] {
  return room.members.filter(member => member.status.state === 'online')
}

/** One answerer's reply to a consultation and where it stands. */
export type ConsultSlot = { memberId: string } & (
  | { state: 'pending' }
  | { state: 'answered'; answerSequence: number; markdown: string }
  | {
      state: 'failed'
      answerSequence: number
      outcome: GroupCallOutcome
      providerFailure?: ProviderFailureCategory
    }
  /** No attempt was made and none can start while the member or room stays this way. */
  | { state: 'unavailable'; reason: 'offline' | 'removed' | 'ended' }
)

/**
 * One consultation with an answer slot per answerer, in the order the user named them.
 * `question` is undefined when the question itself is older than the retained events.
 */
export type ConsultExchange = {
  questionSequence: number
  meetingFollowUp?: boolean
  attachments?: string[]
  question?: string
  clientRequestId?: string
  /** The members the user named; empty asks the default answerer. */
  targets: string[]
  slots: ConsultSlot[]
}

type Attempt = Exclude<ConsultSlot, { state: 'unavailable' }>

/**
 * The user's consultations, oldest first. Each answerer gets one attempt per question; the
 * host does not retry a failed answer, so a failure stays until the user asks again.
 */
export function consultThread(
  events: readonly PublicGroupEvent[],
  room: GroupRoomState
): ConsultExchange[] {
  const asked = new Map<number, { question: string; clientRequestId: string; targets: string[]; meetingFollowUp?: boolean; attachments?: string[] }>()
  const legacyQuestions = new Set<number>()
  const attempts = new Map<number, Map<string, Attempt>>()
  for (const event of events) {
    if ('withheld' in event) continue
    if (event.kind === 'ConsultAsked') {
      const { question, clientRequestId, targets } = event.payload
      asked.set(event.sequence, { question, clientRequestId, targets: targets ?? [], meetingFollowUp: event.payload.meetingFollowUp, attachments: event.payload.attachments })
      continue
    }
    if (event.kind === 'RecorderAsked') {
      // Automatic summary/adjudication jobs are not user consultations.
      if (!event.payload.task) {
        const { question, clientRequestId, recipients } = event.payload
        asked.set(event.sequence, { question, clientRequestId, targets: recipients ?? [] })
        legacyQuestions.add(event.sequence)
      }
      continue
    }
    if (event.kind !== 'CallStarted' && event.kind !== 'CallSettled') continue
    const { purpose, memberId } = event.payload
    const legacy = purpose?.type === 'recorder_answer' && legacyQuestions.has(purpose.questionSequence)
    if (purpose?.type !== 'consult_answer' && !legacy) continue
    if (!purpose || !('questionSequence' in purpose)) continue
    const slots = attempts.get(purpose.questionSequence) ?? new Map<string, Attempt>()
    attempts.set(purpose.questionSequence, slots)
    if (event.kind === 'CallStarted') {
      slots.set(memberId, { memberId, state: 'pending' })
      continue
    }
    const { outcome, submission, providerFailure } = event.payload
    slots.set(
      memberId,
      outcome === 'submitted' &&
        (submission?.type === 'consult_answered' || (legacy && submission?.type === 'recorder_answered'))
        ? { memberId, state: 'answered', answerSequence: event.sequence, markdown: submission.markdown }
        : {
            memberId,
            state: 'failed',
            answerSequence: event.sequence,
            // A submission of any other kind is not an answer.
            outcome: outcome === 'submitted' ? 'no_submission' : outcome,
            ...(providerFailure ? { providerFailure } : {}),
          }
    )
  }
  const status = new Map(room.members.map(member => [member.profile.memberId, member.status]))
  const waiting = (memberId: string): ConsultSlot => {
    const state = status.get(memberId)?.state
    if (state === 'removed') return { memberId, state: 'unavailable', reason: 'removed' }
    if (state === 'offline') return { memberId, state: 'unavailable', reason: 'offline' }
    return { memberId, state: 'pending' }
  }
  const sequences = new Set([...asked.keys(), ...attempts.keys()])
  return [...sequences]
    .sort((a, b) => a - b)
    .map(questionSequence => {
      const question = asked.get(questionSequence)
      const made = attempts.get(questionSequence) ?? new Map<string, Attempt>()
      const targets = question?.targets ?? []
      // An unnamed question goes to whoever the host chose; before it starts, the current
      // default answerer is the best expectation.
      const expected = targets.length
        ? targets
        : made.size
          ? []
          : question
            ? [question.meetingFollowUp ? room.author : defaultConsultAnswerer(room)]
            : []
      const members = [...expected, ...[...made.keys()].filter(id => !expected.includes(id))]
      return {
        questionSequence,
        ...(question ? { ...question } : {}),
        targets,
        slots: members.map(memberId => made.get(memberId) ?? waiting(memberId)),
      }
    })
}
