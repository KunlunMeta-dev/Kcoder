import type { ProcessingBlock, ToolBlock, WorkbenchMessage } from '@/types/workbench'
import type { AcceptedSubmission, Charter, GroupCallProcessEntry, GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { hasVisibleCallProcess } from './groupCallProcess'

type Start = Extract<PublicGroupEvent, { kind: 'CallStarted' }>
type End = Extract<PublicGroupEvent, { kind: 'CallSettled' }>
export type MemberCall = { start: Start; end?: End }
export type Translate = (key: string, options?: Record<string, string | number>) => string

export function memberCalls(events: readonly PublicGroupEvent[], memberId: string): MemberCall[] {
  const calls = new Map<string, MemberCall>()
  for (const event of events) {
    if (!('kind' in event)) continue
    if (event.kind === 'CallStarted' && event.payload.memberId === memberId && hasVisibleCallProcess(event.payload)) {
      calls.set(event.payload.callId, { start: event })
    } else if (event.kind === 'CallSettled') {
      const call = calls.get(event.payload.callId)
      if (call) call.end = event
    }
  }
  return [...calls.values()]
}

function charterBefore(events: readonly PublicGroupEvent[], sequence: number) {
  const event = events.findLast(event => event.sequence <= sequence && 'kind' in event &&
    (event.kind === 'RoomCreated' || event.kind === 'CharterRevised' || event.kind === 'CharterUpdated'))
  if (!event || !('kind' in event)) return undefined
  const source = { sequence: event.sequence, atMs: event.atMs }
  if (event.kind === 'RoomCreated') return { ...source, charter: event.payload.charter, revision: event.payload.charterRevision }
  if (event.kind === 'CharterRevised') return { ...source, ...event.payload }
  if (event.kind === 'CharterUpdated') return { ...source, ...event.payload.revised }
  return undefined
}

function charterContent(charter: Charter) {
  return [charter.topic, charter.goal, charter.background, ...(charter.corrections ?? [])].filter(Boolean).join('\n\n')
}

/** Keep the user's visible source distinct from the provider's internal request. */
function sourceMessage(call: Start, events: readonly PublicGroupEvent[]) {
  const { purpose, snapshot } = call.payload
  if (purpose.type === 'consult_answer') {
    const asked = events.find(event => event.sequence === purpose.questionSequence)
    if (asked && 'kind' in asked && asked.kind === 'ConsultAsked') {
      // The opening consultation is generated from the charter used by the proposal.
      if (asked.payload.meetingFollowUp &&
          asked.payload.clientRequestId === `chair-opening-${snapshot.phaseGeneration}-${snapshot.charterRevision}`) {
        const charter = charterBefore(events, asked.sequence)
        if (charter?.revision === snapshot.charterRevision) {
          return { ...charter, content: [charterContent(charter.charter), ...(asked.payload.attachments ?? [])].join('\n') }
        }
      }
      return { ...asked, content: [asked.payload.question, ...(asked.payload.attachments ?? [])].join('\n') }
    }
    return undefined
  }
  const charter = charterBefore(events, snapshot.inputEventWatermark)
  return charter ? { ...charter, content: charterContent(charter.charter) } : undefined
}

function resultMarkdown(result: AcceptedSubmission | null | undefined, room: GroupRoomState, t: Translate): string {
  const join = (parts: (string | undefined | null)[]) => parts.filter(Boolean).join('\n\n')
  const items = (label: string, lines: string[]) => lines.length ? `${t(label)}\n\n${lines.map(text => `- ${text}`).join('\n')}` : ''
  switch (result?.type) {
    case 'consult_answered': return result.markdown
    case 'member_message': return result.content
    case 'proposal': return join([`## ${result.title}`, result.summary, result.markdown,
      items('detail.assumptions', result.assumptions), items('detail.risks', result.risks)])
    case 'review': return join(result.reviews.map(review => join([
      t('detail.reviewOfUnknown'), items('detail.strengths', review.strengths), items('detail.problems', review.problems),
      items('detail.questions', review.questions),
    ])))
    case 'decisions_proposed': return join([items('detail.agreed', result.agreed), ...result.decisions.map(decision =>
      join([`### ${decision.question}`, decision.options.map(option => `- ${option.label}${option.detail ? ` · ${option.detail}` : ''}`).join('\n')]))])
    case 'plan_submitted': return join([t('plan.version', { version: result.version }), result.conclusion,
      items('plan.actions', result.actions?.map(action => `${action.step}\n  ${t('plan.verification', { verification: action.verification })}`) ?? []), result.markdown])
    case 'plan_audited': return join([t(result.faithful ? 'plan.auditPassed' : 'plan.auditIssues'),
      items('detail.problems', result.issues.map(issue => issue.problem))])
    case 'decisions_arbitrated': return join(result.resolutions.map(resolution => {
      const decision = room.decisions.find(entry => entry.draft.decisionId === resolution.decisionId &&
        entry.draft.optionRevision === resolution.optionRevision)
      const option = decision?.draft.options.find(entry => entry.optionId === resolution.chosen)
      return join([decision?.draft.question ?? t('detail.unknownDecision'),
        t('decision.resolution', { option: option?.label ?? t('decision.unknownOption') }), resolution.rationale])
    }))
    default: return ''
  }
}

const textId = (request: number, block: number) => `provider-${request}-${block}`

function readInput(serialized: string | null | undefined): ToolBlock['toolInput'] {
  if (!serialized) return undefined
  try {
    const value: unknown = JSON.parse(serialized)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch { /* A shortened argument preview may end within a JSON value. */ }
  return undefined
}

function processBlocks(id: string, entries: readonly GroupCallProcessEntry[], finished: boolean) {
  const blocks = new Map<string, ProcessingBlock>()
  const base = { subtaskId: id, createdAt: 0 }
  for (const entry of entries) {
    switch (entry.type) {
      case 'text': {
        const key = textId(entry.request, entry.block)
        const block = blocks.get(key)
        if (block?.type === 'text' || block?.type === 'thinking') block.content += entry.text
        else blocks.set(key, { ...base, id: `${id}:${key}`, type: entry.thinking ? 'thinking' : 'text',
          content: entry.text, status: finished ? 'unknown' : 'streaming' })
        break
      }
      case 'text_finished': {
        const block = blocks.get(textId(entry.request, entry.block))
        if (block) block.status = entry.interrupted ? 'unknown' : 'done'
        break
      }
      case 'tool_started': {
        if (!blocks.has(entry.toolUseId)) blocks.set(entry.toolUseId, {
          ...base, type: 'tool', id: `${id}:${entry.toolUseId}`, toolName: entry.name,
          toolInput: readInput(entry.input), status: finished ? 'unknown' : 'pending', recordedDetails: true,
        })
        break
      }
      case 'tool_output': {
        const block = blocks.get(entry.toolUseId)
        if (block?.type === 'tool') block.toolOutput = (typeof block.toolOutput === 'string' ? block.toolOutput : '') + entry.text
        break
      }
      case 'tool_finished': {
        const block = blocks.get(entry.toolUseId)
        if (block?.type === 'tool') block.status = entry.isError ? 'error' : 'done'
        break
      }
    }
  }
  return [...blocks.values()]
}

export type CallProcessPage = {
  entries: readonly GroupCallProcessEntry[]
  available: boolean | null
  failed?: boolean
  finalRead?: boolean
}

export function memberTranscript(
  calls: readonly MemberCall[], events: readonly PublicGroupEvent[], room: GroupRoomState,
  traces: ReadonlyMap<string, CallProcessPage>, t: Translate
): WorkbenchMessage[] {
  const messages: WorkbenchMessage[] = []
  const shown = new Set<number>()
  const names = new Map(room.members.map(({ profile }) => [profile.memberId, profile.displayName]))
  const questions = new Map(events.flatMap(event => 'kind' in event && event.kind === 'ConsultAsked'
    ? [[event.sequence, event.payload] as const] : []))
  const instructions = new Map<string, number>()
  const workUpdates = new Map<string, Extract<PublicGroupEvent, { kind: 'CallActivity' }>['payload']>()
  for (const event of events) {
    if ('kind' in event && event.kind === 'CallActivity') {
      const { callId, instructionSequence, plan, caption } = event.payload
      if (instructionSequence) instructions.set(callId, instructionSequence)
      if (plan?.length || caption) workUpdates.set(callId, event.payload)
    }
  }
  for (const { start, end } of calls) {
    const id = start.payload.callId
    const input = sourceMessage(start, events)
    const { memberId, purpose, snapshot } = start.payload
    const consult = purpose.type === 'consult_answer'
    const question = consult ? questions.get(purpose.questionSequence) : undefined
    const applied = instructions.get(id) ?? 0
    const discussion = ['discussing', 'listing_decisions', 'voting', 'user_resolving', 'drafting', 'auditing'].includes(snapshot.phase)
    const add = (event: { sequence: number; atMs: number }, content: string) => {
      if (!content || shown.has(event.sequence)) return
      shown.add(event.sequence)
      messages.push({ id: event.sequence === input?.sequence ? `${id}:source` : `${id}:context:${event.sequence}`,
        role: 'user', content, status: 'done', createdAt: new Date(event.atMs).toISOString() })
    }
    // Public room context may be summarized by the engine. Only an activity receipt
    // establishes that an addressed instruction reached a running call.
    for (const event of events) {
      if (end && event.sequence >= end.sequence) break
      if (!('kind' in event) || shown.has(event.sequence)) continue
      if (event.sequence === input?.sequence) {
        add(input, input.content)
        continue
      }
      if (event.kind === 'CallActivity' && event.payload.callId === id && event.payload.activity === 'chair_check_in') {
        add(event, t('work.chairCheckIn', { name: names.get(memberId) ?? t('unknownMember') }))
        continue
      }
      if (!consult && event.kind === 'UserMessage' && event.sequence > snapshot.inputEventWatermark &&
          event.sequence <= applied && !event.payload.interrupt && event.payload.mentions.includes(memberId)) {
        add(event, t('process.guidance') + '\n\n' + event.payload.content)
        continue
      }
      if (event.sequence > snapshot.inputEventWatermark || event.sequence >= start.sequence) continue
      if (!consult && event.sequence < (input?.sequence ?? 0)) continue
      if (event.kind === 'UserMessage' && !consult) add(event, event.payload.content)
      if (event.kind === 'ConsultAsked' && question?.meetingFollowUp && event.payload.meetingFollowUp &&
          !event.payload.clientRequestId.startsWith('chair-opening-') && consult && event.sequence < purpose.questionSequence) {
        add(event, [event.payload.question, ...(event.payload.attachments ?? [])].join('\n'))
      }
      if (event.kind !== 'CallSettled' || event.payload.outcome !== 'submitted' || event.payload.memberId === memberId) continue
      const { submission, purpose: peer, memberId: speaker } = event.payload
      if (!submission) continue
      const sharedAnswer = consult && question?.meetingFollowUp && peer.type === 'consult_answer' &&
        peer.questionSequence <= purpose.questionSequence && questions.get(peer.questionSequence)?.meetingFollowUp &&
        submission.type === 'consult_answered'
      const meetingItem = submission.type === 'proposal' || submission.type === 'review' || submission.type === 'member_message'
      if (!sharedAnswer && !(meetingItem && (question?.sourceSequence === event.sequence ||
          (!consult && (discussion || (snapshot.phase === 'reviewing' && submission.type === 'proposal')))))) continue
      const text = resultMarkdown(submission, room, t).replace(/(?:^|\n)\[SUGGEST_MEETING\]\s*$/u, '').trim()
      if (!text || (sharedAnswer && speaker === room.author && /^(ANSWER|REVISION_LIMIT|REVISE)$/.test(text))) continue
      add(event, t('process.roomMessage', { name: names.get(speaker) ?? t('unknownMember') }) + '\n\n' + text)
    }
    const capture = traces.get(id)
    const entries = capture?.entries ?? []
    const blocks = processBlocks(id, entries, !!end)
    const work = workUpdates.get(id)
    if (work) {
      const steps = work.plan?.map((step, index) => `${index + 1}. ${step}`).join('\n')
      const report = blocks.findLast(block => block.type === 'tool' && block.toolName === 'ReportWorkPlan')
      if (report?.type === 'tool') report.toolOutput = [steps, work.caption].filter(Boolean).join('\n\n')
      else blocks.unshift({ id: `${id}:work`, subtaskId: id, type: 'text', status: 'done', createdAt: 0,
        content: [steps, work.caption].filter(Boolean).join('\n\n') })
    }
    const outcome = end?.payload.outcome
    const cancelled = outcome === 'cancelled'
    const failed = !!outcome && outcome !== 'submitted' && !cancelled
    const terminal = entries.at(-1)
    const submission = resultMarkdown(end?.payload.submission, room, t)
    const tail = blocks.at(-1)
    // The accepted reply can arrive before the trace's text_finished record.
    const tailIsResult = submission && tail?.type === 'text' && tail.content.trim() === submission.trim()
    // Move the last live text to the normal streaming response. Keep earlier text in its ordered activity blocks.
    const liveText = !end && tail?.type === 'text' && tail.status !== 'unknown' ? tail.content : ''
    if (tailIsResult || liveText) blocks.pop()
    const notices = [
      !cancelled && entries.some(entry => entry.type === 'text_finished' && entry.interrupted) && t('process.partial'),
      terminal?.type === 'capture_finished' && terminal.truncated && t('process.truncated'),
      capture?.finalRead && capture.available === false && t('process.notCaptured'),
      capture?.finalRead && capture.available && terminal?.type !== 'capture_finished' && t('process.incomplete'),
    ].filter(Boolean).join('\n\n')
    messages.push({
      id, role: 'assistant', processPresentationId: id,
      createdAt: new Date(start.atMs).toISOString(), completedAt: end?.atMs,
      status: !end ? 'streaming' : failed ? 'failed' : 'done', runtimeStatus: cancelled ? 'cancelled' : undefined,
      latestModelActivity: tail?.type === 'thinking' ? 'thinking' : tail?.type === 'text' ? 'text' : undefined,
      error: failed ? t(end.payload.providerFailure ? `advanced.providerFailure.${end.payload.providerFailure}` : `advanced.outcome.${outcome}`) : undefined,
      content: [submission || liveText || (outcome === 'submitted' && !blocks.length && !notices ? t('advanced.outcome.submitted') : ''), notices]
        .filter(Boolean).join('\n\n'),
      blocks,
    })
  }
  return messages
}
