import type { CallActivity, CallStarted, GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'

export type MemberWork = {
  call: CallStarted
  chairCheckIn?: boolean
  advanced?: boolean
  updatedAt?: number
  startedAt: number
  sequence: number
  result?: string
  outcome?: string
  providerFailure?: string
  threadId: string
  previousPlan?: CallActivity
  name: string
  canSteer: boolean
  update?: CallActivity
  instruction?: { sequence: number; content: string }
}

const steerable = new Set(['proposal', 'review', 'speak', 'list_decisions', 'draft', 'audit', 'arbitrate', 'converge'])

export function thinkingMembers(events: readonly PublicGroupEvent[], room: GroupRoomState, includeHistory = false): MemberWork[] {
  const followUps = new Set<number>()
  const calls = new Map<string, MemberWork>()
  const finished = new Map<string, MemberWork>()
  const retryable = new Map<string, MemberWork>()
  const names = new Map(room.members.map(({ profile }) => [profile.memberId, profile.displayName]))
  for (const event of events) {
    if ('withheld' in event) continue
    if (event.kind === 'ConsultAsked' && (!room.paused || !event.payload.meetingFollowUp)) followUps.add(event.sequence)
    if (event.kind === 'CallStarted') {
      const call = event.payload
      if (!includeHistory && call.snapshot.phaseGeneration !== room.phaseGeneration && call.purpose.type !== 'consult_answer') continue
      const purpose = call.purpose
      if (purpose.type === 'consult_answer' ? !followUps.has(purpose.questionSequence)
        : (!includeHistory && (!!room.paused || ['closed', 'finalized'].includes(room.phase))) || ['summary', 'minutes', 'message_summary', 'recorder_answer'].includes(purpose.type)) continue
      const name = names.get(call.memberId)
      const prior = call.retryOf ? retryable.get(call.retryOf) : undefined
      if (prior) finished.delete(prior.threadId)
      if (name) calls.set(call.callId, {
        call, name, sequence: prior?.sequence ?? event.sequence, startedAt: event.atMs, canSteer: steerable.has(purpose.type), threadId: prior?.threadId ?? call.callId,
        previousPlan: prior?.update?.plan?.length ? prior.update : prior?.previousPlan,
      })
    } else if (event.kind === 'CallActivity') {
      const work = calls.get(event.payload.callId)
      if (work) {
        const next = event.payload
        if (next.activity === 'chair_check_in') {
          work.chairCheckIn = true
          continue
        }
        work.updatedAt = event.atMs
        const previous = work.update
        if (next.activity === 'streaming' && previous && previous.instructionSequence === next.instructionSequence) {
          work.update = { ...previous, activity: next.activity }
          continue
        }
        const sameTask = previous && previous.instructionSequence === next.instructionSequence
        work.update = sameTask ? {
          ...next, caption: next.caption || ((!next.plan?.length || next.step === previous.step) ? previous.caption : undefined),
          ...(!next.plan?.length && previous.plan?.length ? {plan: previous.plan, step: previous.step} : {}),
        } : next

      }
    } else if (event.kind === 'UserMessage' && !event.payload.interrupt) {
      for (const work of calls.values()) {
        if (work.canSteer && event.payload.mentions.includes(work.call.memberId)) {
          work.instruction = { sequence: event.sequence, content: event.payload.content }
        }
      }
    } else if (event.kind === 'CallSettled') {
      const work = calls.get(event.payload.callId)
      if (work && event.payload.outcome !== 'submitted') retryable.set(event.payload.callId, work)
      if (work && includeHistory && (work.chairCheckIn || work.previousPlan || work.update?.caption || work.update?.plan?.length ||
          (work.call.purpose.type !== 'consult_answer' && work.call.purpose.type !== 'floor_bid' && event.atMs - work.startedAt >= 1500))) {
        const sub = event.payload.submission
        const result = sub?.type === 'consult_answered' ? sub.markdown.trim().slice(0, 220) : undefined
        finished.set(work.threadId, {...work, result, sequence:event.sequence, canSteer:false, advanced: event.payload.cancelReason === 'step_advanced', outcome:event.payload.outcome, providerFailure:event.payload.providerFailure ?? undefined})
      }
      calls.delete(event.payload.callId)
    }
  }
  const current = [...calls.values()].filter(work => work.call.purpose.type === 'consult_answer' ||
    (!room.paused && !['closed','finalized'].includes(room.phase) && work.call.snapshot.phaseGeneration === room.phaseGeneration))
  // A read page may carry the newer room state before its settlement event arrives.
  // Keep the last plan visible until the durable event supplies the actual outcome.
  const retiring = includeHistory ? [...calls.values()].filter(work =>
    !current.includes(work) && (work.chairCheckIn || work.update?.caption || work.update?.plan?.length || work.previousPlan)
  ).map(work => ({...work, canSteer:false, advanced:true})) : []
  return [...finished.values(), ...retiring, ...current]
}
