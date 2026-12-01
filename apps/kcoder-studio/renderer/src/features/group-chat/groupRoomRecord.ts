import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type {
  Decision,
  GroupChatCharterDraft,
  GroupMember,
  GroupRoomState,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'

/** The host accepts at most this many corrections on one charter. */
export const MAX_CHARTER_CORRECTIONS = 16

const TERMINAL_PHASES: readonly string[] = ['closed', 'finalized']

export function isTerminalPhase(room: GroupRoomState) {
  return TERMINAL_PHASES.includes(room.phase)
}

export function isRecorder(member: GroupMember) {
  return member.profile.role === 'recorder'
}

/** The room's recorder, unless it has none or it was removed. */
export function activeRecorder(room: GroupRoomState) {
  if (room.policy.decisionPolicyVersion !== 2 && room.policy.displaySummaries !== true)
    return undefined
  return room.members.find(member => isRecorder(member) && member.status.state !== 'removed')
}

/** Preserve the earlier Windows resolution source without rewriting its event. */
export function resolutionSource(resolution: NonNullable<Decision['resolution']>) {
  return resolution.adjudicator ? 'arbiter' : resolution.adoptedWithoutUser ? 'tally' : resolution.source ?? 'user'
}

/** Decisions the host could not adopt from the tally and that only the user can settle. */
export function pendingUserDecisions(room: GroupRoomState): Decision[] {
  if (room.phase !== 'user_resolving') return []
  return room.decisions.filter(decision => decision.state === 'tallied' && !decision.resolution)
}

export function decisionsWaitingForUser(room: GroupRoomState): Decision[] {
  const hostArbitrates = room.policy.autoAdoptDecisions &&
    (room.policy.decisionPolicyVersion === 2 || room.policy.displaySummaries === true)
  return !room.paused && !hostArbitrates ? pendingUserDecisions(room) : []
}

/**
 * The charter resent with one more correction. Existing corrections are repeated
 * unchanged as a prefix, which is what the host requires of a charter update.
 */
/**
 * The charter after one intervention: an optional correction appended, and any newly
 * attached workspace files added after the existing ones.
 */
export function correctionCharter(
  room: GroupRoomState,
  correction: string,
  added: readonly string[] = []
): GroupChatCharterDraft {
  const { topic, goal, background, attachments, corrections } = room.charter
  return {
    topic,
    goal,
    background,
    attachments: [...new Set([...attachments.map(item => item.path), ...added])],
    corrections: correction ? [...(corrections ?? []), correction] : [...(corrections ?? [])],
  }
}

export function latestSharedSummary(events: readonly PublicGroupEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (
      !('withheld' in event) &&
      event.kind === 'CallSettled' &&
      event.payload.outcome === 'submitted' &&
      event.payload.submission?.type === 'summary_created'
    ) {
      return { sequence: event.sequence, markdown: event.payload.submission.markdown }
    }
  }
  return undefined
}

/**
 * Sequence of the charter update that introduced each correction, by index.
 * An index stays undefined when its update is outside the retained events.
 */
export function correctionSources(events: readonly PublicGroupEvent[]): (number | undefined)[] {
  const sources: (number | undefined)[] = []
  let known: number | undefined
  for (const event of events) {
    if ('withheld' in event) continue
    let next: number
    if (event.kind === 'RoomCreated') next = event.payload.charter.corrections?.length ?? 0
    else if (event.kind === 'CharterRevised') next = event.payload.charter.corrections?.length ?? 0
    else if (event.kind === 'CharterUpdated')
      next = event.payload.revised.charter.corrections?.length ?? 0
    else continue
    if (known !== undefined && event.kind !== 'RoomCreated') {
      for (let index = known; index < next; index++) sources[index] = event.sequence
    }
    known = next
  }
  return sources
}

/** Sequence of the reveal that produced the decision's current tally. */
export function decisionSource(decision: Decision, events: readonly PublicGroupEvent[]) {
  if (!decision.tally) return undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if ('withheld' in event || event.kind !== 'BallotsRevealed') continue
    if (
      event.payload.decisions.some(
        item =>
          item.decisionId === decision.draft.decisionId &&
          item.optionRevision === decision.draft.optionRevision
      )
    )
      return event.sequence
  }
  return undefined
}

/** Sequence of the submission that delivered the given plan version. */
export function planSource(version: number, events: readonly PublicGroupEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (
      !('withheld' in event) &&
      event.kind === 'CallSettled' &&
      event.payload.outcome === 'submitted' &&
      event.payload.submission?.type === 'plan_submitted' &&
      event.payload.submission.version === version
    )
      return event.sequence
  }
  return undefined
}

/** Only an item with a limit can be extended; an unlimited one has nothing to raise. */
export function hasExtendableBudget(room: GroupRoomState): boolean {
  return room.budget.totalTokens != null || room.budget.discussionMessages != null
}

export function finalPlanForRecord(room: GroupRoomState, snapshot: GroupRoomFeedSnapshot) {
  const plan = room.plan
  if (!plan) return undefined
  if (room.phase === 'finalized') return plan
  if (room.phase !== 'closed') return undefined
  const matches = (p: { version: number; sha256: string }) =>
    p.version === plan.version && p.sha256 === plan.sha256
  const receipt = snapshot.lastFinalizedPlan
  return (receipt && matches(receipt)) ||
    snapshot.events.some(e => 'kind' in e && e.kind === 'PlanFinalized' && matches(e.payload))
    ? plan
    : undefined
}
