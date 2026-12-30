import type {
  AcceptedSubmission,
  Decision,
  GroupEvidenceCheck,
  GroupMember,
  GroupPhase,
  PublicGroupEvent,
} from '../../../../shared/generated/contracts'

/** What a meeting item is, as the user reads it. */
export type GroupItemKind =
  'message' | 'proposal' | 'review' | 'decisions' | 'plan' | 'audit' | 'arbitration'

/**
 * One accepted meeting item: the work the recorder summarizes. The detail view shows the
 * original submission in full.
 */
export type GroupMeetingItem = {
  kind: GroupItemKind
  memberId: string
  speaker?: string
  submission: AcceptedSubmission
  /** The recorder's two or three sentences, once they exist. */
  summary?: string
  /** For a review, the reviewed proposals' titles in review order, when still loaded. */
  reviewed?: (string | undefined)[]
}

export type GroupMessageRow = {
  sequence: number
  label: string
  speaker?: string
  /** Present on rows a member authored; resolves the model shown beside the name. */
  memberId?: string
  tag?: Exclude<GroupItemKind, 'message'>
  body?: string
  evidence?: GroupEvidenceCheck[]
  question?: boolean
  statusRequest?: boolean
  replyTo?: string
  previewBody?: string
  unanswered?: string[]
  /** Present on accepted meeting items. */
  item?: GroupMeetingItem
}

export type GroupFeed = {
  rows: GroupMessageRow[]
  /** Meeting items the summarized feed holds back until the recorder has summarized them. */
  awaitingSummary: number
}

const itemKinds: Partial<Record<AcceptedSubmission['type'], GroupItemKind>> = {
  member_message: 'message',
  proposal: 'proposal',
  review: 'review',
  decisions_proposed: 'decisions',
  plan_submitted: 'plan',
  plan_audited: 'audit',
  decisions_arbitrated: 'arbitration',
}

/** The recorder's summary of each meeting item, by the item's sequence. */
export function itemSummaries(events: readonly PublicGroupEvent[]) {
  const summaries = new Map<number, string>()
  for (const record of legacyDisplayRecords(events)) {
    summaries.set(record.sourceSequence, record.answer.markdown)
  }
  for (const event of events) {
    if (
      !('withheld' in event) &&
      event.kind === 'CallSettled' &&
      event.payload.outcome === 'submitted' &&
      event.payload.submission?.type === 'message_summarized'
    ) {
      const { sourceSequence, markdown } = event.payload.submission
      summaries.set(sourceSequence, markdown)
    }
  }
  return summaries
}

/** The recorder's newest minutes among the loaded events. */
export function latestMinutes(events: readonly PublicGroupEvent[]) {
  const legacy = legacyDisplayRecords(events).filter(record => record.answer.displaySummary).at(-1)
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (legacy && event.sequence <= legacy.sequence) break
    if (
      !('withheld' in event) &&
      event.kind === 'CallSettled' &&
      event.payload.outcome === 'submitted' &&
      event.payload.submission?.type === 'minutes_updated'
    ) {
      const { direction, consensus, openQuestions, markdown, coversThroughSequence } =
        event.payload.submission
      return {
        sequence: event.sequence,
        direction,
        consensus,
        openQuestions,
        markdown,
        coversThroughSequence,
      }
    }
  }
  if (legacy?.answer.displaySummary) {
    const { direction, consensus, unresolved } = legacy.answer.displaySummary
    return {
      sequence: legacy.sequence,
      direction,
      consensus,
      openQuestions: unresolved,
      markdown: legacy.answer.markdown,
      coversThroughSequence: legacy.sourceSequence,
    }
  }
  return undefined
}

/** Old summaries are bound by the host's task, never by a model-supplied source alone. */
function legacyDisplayRecords(events: readonly PublicGroupEvent[]) {
  const tasks = new Map<number, number>()
  const records: {
    sequence: number
    sourceSequence: number
    answer: Extract<AcceptedSubmission, { type: 'recorder_answered' }>
  }[] = []
  for (const event of events) {
    if ('withheld' in event) continue
    if (event.kind === 'RecorderAsked' && event.payload.task?.type === 'display_summary') {
      const source = event.payload.task.sourceSequence
      if (source > 0 && source < event.sequence) tasks.set(event.sequence, source)
    }
    if (event.kind !== 'CallSettled' || event.payload.outcome !== 'submitted' ||
      event.payload.purpose?.type !== 'recorder_answer' ||
      event.payload.submission?.type !== 'recorder_answered') continue
    const sourceSequence = tasks.get(event.payload.purpose.questionSequence)
    const answer = event.payload.submission
    if (sourceSequence === undefined ||
      (answer.displaySummary && answer.displaySummary.sourceSequence !== sourceSequence)) continue
    records.push({ sequence: event.sequence, sourceSequence, answer })
  }
  return records
}

const phaseWork = {
  proposing: 'proposal',
  reviewing: 'review',
  auditing: 'audit',
} as const
type ParallelPhase = keyof typeof phaseWork
type Participation = {
  phase: ParallelPhase
  generation: number
  unanswered: Set<string>
  calls: Set<string>
}

function tracksParticipation(phase: GroupPhase): phase is ParallelPhase {
  return Object.hasOwn(phaseWork, phase)
}

export function modelKey(model: { provider: string; model: string }) {
  return JSON.stringify([model.provider, model.model])
}

/** The feed in full text, as a room without a recorder shows it. */
export function groupMessageRows(
  events: readonly PublicGroupEvent[],
  members: readonly GroupMember[] = []
): GroupMessageRow[] {
  return groupFeed(events, members, false).rows
}

/**
 * The meeting as the user reads it. A summarized feed shows each meeting item as the
 * recorder's summary, under its original member, only once that summary exists; a room
 * without a recorder shows what members said in full.
 */
/** When each loaded event was recorded, by sequence. */
export function groupEventTimes(events: readonly PublicGroupEvent[]) {
  const times = new Map<number, number>()
  for (const event of events) {
    if ('atMs' in event && typeof event.atMs === 'number') times.set(event.sequence, event.atMs)
  }
  return times
}

export function groupFeed(
  events: readonly PublicGroupEvent[],
  members: readonly GroupMember[],
  summarized: boolean,
  showBeforeSummary = false
): GroupFeed {
  const names = new Map(
    members.map(member => [member.profile.memberId, member.profile.displayName])
  )
  const summaries = summarized ? itemSummaries(events) : new Map<number, string>()
  const proposals = new Map<string, string>()
  const authors = new Map<string, string>()
  const userMessages = new Map<number, string>()
  const answered = new Set<string>()
  const rows: GroupMessageRow[] = []
  let awaitingSummary = 0
  // Unknown until an event that states the full charter has been observed.
  let corrections: number | undefined
  let online: Set<string> | undefined
  let participation: Participation | undefined
  let planAuthor: string | undefined
  let previous = 0
  for (const event of events) {
    if (event.sequence !== previous + 1 || 'withheld' in event) {
      online = undefined
      participation = undefined
    }
    previous = event.sequence
    if ('withheld' in event) {
      rows.push({ sequence: event.sequence, label: 'withheld' })
      continue
    }
    const sequence = event.sequence
    // Consultations, their answers, item summaries and minutes are the user's record beside
    // the meeting: members never see them, so they are never part of the discussion feed.
    if (event.kind === 'ConsultAsked' || event.kind === 'RecorderAsked') continue
    if (
      (event.kind === 'CallStarted' || event.kind === 'CallSettled') &&
      (event.payload.purpose?.type === 'consult_answer' ||
        event.payload.purpose?.type === 'recorder_answer' ||
        event.payload.purpose?.type === 'message_summary' ||
        event.payload.purpose?.type === 'minutes')
    )
      continue
    if (event.kind === 'UserMessage') userMessages.set(sequence, event.payload.content)
    switch (event.kind) {
      case 'CallActivity': {
        const { callId, directAnswer, instructionSequence } = event.payload
        const memberId = authors.get(callId)
        const replyKey = JSON.stringify([memberId, instructionSequence])
        if (memberId && directAnswer && instructionSequence && !answered.has(replyKey)) {
          answered.add(replyKey)
          rows.push({ sequence, memberId, speaker: names.get(memberId), label: 'message',
            replyTo: userMessages.get(instructionSequence), body: directAnswer })
        }
        break
      }
      case 'RoomCreated':
        online = new Set(event.payload.members.map(member => member.memberId))
        for (const member of event.payload.members) names.set(member.memberId, member.displayName)
        corrections = event.payload.charter.corrections?.length ?? 0
        rows.push({ sequence, label: 'phase.configuring' })
        break
      case 'MemberJoined':
        rows.push({ sequence, label: 'memberJoined', body: event.payload.member.displayName })
        names.set(event.payload.member.memberId, event.payload.member.displayName)
        online?.add(event.payload.member.memberId)
        break
      case 'MemberAdded':
        names.set(event.payload.member.memberId, event.payload.member.displayName)
        online?.add(event.payload.member.memberId)
        break
      case 'MemberOffline':
      case 'MemberRemoved':
        online?.delete(event.payload.memberId)
        break
      case 'MemberRestored':
        online?.add(event.payload.memberId)
        break
      case 'PhaseChanged': {
        const { from, reason, snapshot } = event.payload
        const { phase, phaseGeneration } = snapshot
        const unanswered =
          participation?.phase === from &&
          participation.generation + 1 === phaseGeneration &&
          (reason === 'user_advanced' || reason === 'skipped')
            ? [...participation.unanswered].flatMap(id => names.get(id) ?? [])
            : undefined
        rows.push({ sequence, label: `phase.${phase}`, unanswered })
        participation =
          online && tracksParticipation(phase) && (phase !== 'auditing' || planAuthor)
            ? {
                phase,
                generation: phaseGeneration,
                unanswered: new Set(
                  [...online].filter(id => phase !== 'auditing' || id !== planAuthor)
                ),
                calls: new Set(),
              }
            : undefined
        break
      }
      case 'CallStarted': {
        const { callId, purpose, memberId, snapshot } = event.payload
        authors.set(callId, memberId)
        if (
          participation?.generation === snapshot.phaseGeneration &&
          phaseWork[participation.phase] === purpose.type &&
          participation.unanswered.has(memberId)
        )
          participation.calls.add(callId)
        break
      }
      case 'PlanVoided':
        planAuthor = undefined
        break
      case 'BaselineChanged':
        rows.push({ sequence, label: 'workspaceBaselineChanged' })
        break
      case 'CharterRevised':
        corrections = event.payload.charter.corrections?.length ?? 0
        break
      case 'CharterUpdated': {
        participation = undefined
        const next = event.payload.revised.charter.corrections ?? []
        const added = corrections === undefined ? [] : next.slice(corrections)
        corrections = next.length
        if (event.payload.from === 'closed' || event.payload.from === 'finalized') break
        rows.push(
          added.length
            ? { sequence, label: 'correctionAdded', body: added.join('\n\n') }
            : { sequence, label: 'charterUpdated' }
        )
        break
      }
      case 'BallotsRevealed':
        rows.push({ sequence, label: 'votesRevealed' })
        break
      case 'RoomEnded':
        rows.push({ sequence, label: 'roomEnded' })
        break
      case 'StepAbandoned':
        participation = undefined
        rows.push({ sequence, label: 'stepAbandoned' })
        break
      case 'AuthorHandoff':
        rows.push({
          sequence,
          label: 'groupAuthorChanged',
          body: names.get(event.payload.memberId),
        })
        break
      case 'Paused':
        rows.push({ sequence, label: `pause.${event.payload.reason}` })
        break
      case 'Resumed':
        rows.push({ sequence, label: 'resumed' })
        break
      case 'AutoArbitrationChanged':
        rows.push({
          sequence,
          label: event.payload.enabled ? 'autoArbitration.on' : 'autoArbitration.off',
        })
        break
      case 'UserMessage':
        rows.push({ sequence, label: 'you', body: event.payload.content })
        break
      case 'CallSettled': {
        if (event.payload.providerFailure === 'context_length_exceeded') {
          rows.push({
            sequence,
            label: 'memberContextLimit',
            body: names.get(event.payload.memberId),
          })
        }
        if (event.payload.outcome !== 'submitted') break
        if (participation?.calls.has(event.payload.callId)) {
          participation.unanswered.delete(event.payload.memberId)
        }
        const submission = event.payload.submission
        if (submission?.type === 'plan_submitted') planAuthor = event.payload.memberId
        if (submission?.type === 'proposal') proposals.set(event.payload.callId, submission.title)
        const kind = submission && itemKinds[submission.type]
        if (!submission || !kind) {
          if (submission?.type === 'summary_created')
            rows.push({ sequence, label: 'sharedSummary', body: submission.markdown })
          // The host's judgment of an open-ended discussion, with its reason.
          if (submission?.type === 'convergence_judged')
            rows.push({
              sequence,
              label: submission.close ? 'convergence.close' : 'convergence.continue',
              body: submission.reason,
            })
          break
        }
        const { memberId } = event.payload
        const speaker = names.get(memberId)
        const evidence = event.payload.evidenceChecks
        if (summarized) {
          const summary = summaries.get(sequence)
          if (summary === undefined) {
            awaitingSummary++
            if (!showBeforeSummary) break
          }
          const item: GroupMeetingItem = { kind, memberId, speaker, submission, summary }
          if (submission.type === 'review')
            item.reviewed = submission.reviews.map(review => proposals.get(review.proposalCallId))
          rows.push({
            sequence,
            label: 'unknownMember',
            speaker,
            memberId,
            ...(kind === 'message' ? {} : { tag: kind }),
            ...(evidence?.length ? { evidence } : {}),
            ...(submission.type === 'member_message' && submission.questionForUser
              ? { question: true }
              : {}),
            item,
          })
          break
        }
        const label = 'unknownMember'
        if (submission.type === 'member_message') {
          rows.push({
            sequence,
            label,
            speaker,
            memberId,
            body: submission.content,
            evidence,
            question: submission.questionForUser,
          })
        } else if (submission.type === 'proposal') {
          rows.push({
            sequence,
            label,
            speaker,
            memberId,
            tag: 'proposal',
            body: [submission.title, submission.summary, submission.markdown]
              .filter(Boolean)
              .join('\n\n'),
          })
        } else if (submission.type === 'plan_submitted') {
          // The plan itself lives on the record page; the feed only marks its arrival.
          rows.push({ sequence, label: 'planDrafted', body: speaker })
        } else if (submission.type === 'review') {
          const body = submission.reviews
            .flatMap(review => [...review.strengths, ...review.problems, ...review.questions])
            .join('\n')
          if (body) rows.push({ sequence, label, speaker, memberId, tag: 'review', body })
        }
        break
      }
    }
  }
  return { rows, awaitingSummary }
}

export function currentDecisionReveal(decision: Decision, events: readonly PublicGroupEvent[]) {
  if (!decision.tally || (decision.state !== 'tallied' && decision.state !== 'resolved'))
    return undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if ('withheld' in event || event.kind !== 'BallotsRevealed') continue
    const match = event.payload.decisions.find(
      item =>
        item.decisionId === decision.draft.decisionId &&
        item.optionRevision === decision.draft.optionRevision
    )
    if (match) return match
  }
  return undefined
}

/**
 * The member whose arbitration settled this decision revision, when the
 * settling call is still among the loaded events.
 */
export function decisionArbiter(decision: Decision, events: readonly PublicGroupEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if ('withheld' in event || event.kind !== 'CallSettled') continue
    const { submission, memberId } = event.payload
    if (
      submission?.type === 'decisions_arbitrated' &&
      submission.resolutions.some(
        item =>
          item.decisionId === decision.draft.decisionId &&
          item.optionRevision === decision.draft.optionRevision
      )
    )
      return memberId
  }
  return undefined
}

export function openGroupQuestions(events: readonly PublicGroupEvent[]) {
  const questions = new Map<number, string>()
  for (const event of events) {
    if ('withheld' in event) continue
    if (event.kind === 'UserMessage') questions.clear()
    else if (event.kind === 'QuestionSkipped') questions.delete(event.payload.messageSequence)
    else if (
      event.kind === 'CallSettled' &&
      event.payload.outcome === 'submitted' &&
      event.payload.submission?.type === 'member_message' &&
      event.payload.submission.questionForUser
    ) {
      questions.set(event.sequence, event.payload.submission.content)
    }
  }
  return [...questions]
}
