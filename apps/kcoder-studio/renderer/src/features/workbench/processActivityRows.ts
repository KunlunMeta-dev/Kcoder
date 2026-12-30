import { isActiveToolCallStatus } from '@wegent/chat-core'
import type { ProcessingBlock, WorkbenchMessage } from '@/types/workbench'
import {
  isContextCompactionToolName,
  isGuidanceToolName,
} from '@/components/chat/blocks/toolBlockKinds'
import { isRequestUserInputBlock } from '@/components/chat/requestUserInputMessages'

type Call = Extract<ProcessingBlock, { type: 'tool' }>
type Thought = Extract<ProcessingBlock, { type: 'thinking' }>

// A history cursor and a stream event have different reasoning IDs. Anchor
// reasoning to the following tool call instead of comparing array offsets.
function runs(blocks: readonly ProcessingBlock[]) {
  const calls: { before: Thought[]; call: Call }[] = []
  const ids = new Set<string>()
  let before: Thought[] = []
  for (const block of blocks) {
    if (block.type === 'thinking' || block.type === 'text') {
      if (!block.content.trim()) continue
      if (block.type === 'text') return
      before.push(block)
      continue
    }
    if (
      block.type !== 'tool' ||
      !block.id ||
      ids.has(block.id) ||
      isGuidanceToolName(block.toolName) ||
      isContextCompactionToolName(block.toolName) ||
      isRequestUserInputBlock(block) ||
      block.toolName === 'show_widget' ||
      block.toolName === 'image_generation'
    )
      return
    ids.add(block.id)
    calls.push({ before, call: block })
    before = []
  }
  return { calls, tail: before }
}

function thoughts(before: Thought[], current: Thought[]) {
  if (!before.length) return current
  if (!current.length) return before
  const oldText = before
    .map(block => block.content)
    .join('')
    .trim()
  const newText = current
    .map(block => block.content)
    .join('')
    .trim()
  if (newText.startsWith(oldText)) return current
  if (oldText.startsWith(newText)) return before
  // Unrelated reasoning must not be discarded just because the tool matches.
  const seen = new Set(current.map(b => b.id))
  return [...before.filter(b => !seen.has(b.id)), ...current]
}

function receipt(saved: Call, live: Call): Call | undefined {
  if (saved.toolName !== live.toolName) return
  if (isActiveToolCallStatus(saved.status)) return live
  if (!isActiveToolCallStatus(live.status) && saved.status !== live.status) return
  if (
    !isActiveToolCallStatus(live.status) &&
    (saved.toolOutput === undefined || (live.toolOutput !== undefined && !live.toolOutputTruncated))
  )
    return live
  return {
    ...live,
    ...saved,
    subtaskId: live.subtaskId,
    createdAt: live.createdAt,
    completedAt: saved.completedAt ?? live.completedAt,
    generatedLineProgress: undefined,
    toolInput: saved.toolInput ?? live.toolInput,
    toolOutput: saved.toolOutput ?? live.toolOutput,
    displayText: saved.displayText ?? live.displayText,
    renderPayload: saved.renderPayload ?? live.renderPayload,
    backgroundTiming: saved.backgroundTiming ?? live.backgroundTiming,
  }
}

/** Reconcile only a proven overlap. Repeated commands with different IDs remain separate. */
function reconcileProcessPrefix(
  saved: readonly ProcessingBlock[],
  live: readonly ProcessingBlock[]
) {
  // A later progress note belongs after the overlap. Never match calls
  // across it or remove the boundary between two genuine activity groups.
  const boundary = live.findIndex(block => block.type === 'text' && block.content.trim())
  const earlier = runs(saved)
  const latest = runs(boundary < 0 ? live : live.slice(0, boundary))
  if (!earlier?.calls.length || !latest?.calls.length) return
  const offset = earlier.calls.findIndex(item => item.call.id === latest.calls[0].call.id)
  if (offset < 0 || earlier.calls.length - offset > latest.calls.length) return
  const result: ProcessingBlock[] = []
  for (let i = 0; i < offset; i++) {
    const item = earlier.calls[i]
    result.push(...item.before, item.call)
  }
  for (const [i, item] of latest.calls.entries()) {
    const stored = earlier.calls[offset + i]
    if (!stored) {
      result.push(
        ...(offset + i === earlier.calls.length
          ? thoughts(earlier.tail, item.before)
          : item.before),
        item.call
      )
      continue
    }
    if (stored.call.id !== item.call.id) return
    const call = receipt(stored.call, item.call)
    if (!call) return
    result.push(...thoughts(stored.before, item.before), call)
  }
  result.push(
    ...(earlier.calls.length === offset + latest.calls.length
      ? thoughts(earlier.tail, latest.tail)
      : latest.tail)
  )
  if (
    new Set(result.filter(b => b.type === 'tool').map(b => b.id)).size !==
    offset + latest.calls.length
  )
    return
  return boundary < 0 ? result : result.concat(live.slice(boundary))
}

function standaloneAssistant(row: WorkbenchMessage) {
  return (
    row.role === 'assistant' &&
    !row.runtimeGuidanceContinuation &&
    !row.runtimeGuidanceSplitBefore &&
    !row.streamSegmentClosed &&
    row.peerAgent === undefined &&
    !row.processPresentationId &&
    !row.contentTruncated &&
    row.runtimeStatus !== 'cancelled' &&
    !row.references?.length &&
    !row.attachments?.length &&
    !row.memoryCitations?.length
  )
}

// History and the active row have different message IDs. A turn identifier
// alone is insufficient because retries and peer inputs can share a turn.
export function reconcileActivityRows(
  saved: WorkbenchMessage,
  live: WorkbenchMessage,
  allowAdjacent = false
): WorkbenchMessage | undefined {
  if (live.status !== 'streaming') return
  return joinActivity(saved, live, allowAdjacent)
}

function joinActivity(saved: WorkbenchMessage, live: WorkbenchMessage, allowAdjacent: boolean) {
  if (
    saved.status !== 'done' ||
    !standaloneAssistant(saved) ||
    !standaloneAssistant(live) ||
    saved.error ||
    live.error ||
    !saved.blocks?.length ||
    !live.blocks?.length ||
    // A file card has actions bound to its original history address.
    saved.fileChanges ||
    saved.content.trim() ||
    !saved.turnId ||
    !saved.attemptId ||
    (live.turnId && saved.turnId !== live.turnId) ||
    (live.attemptId ?? live.subtaskId) !== saved.attemptId ||
    (saved.taskId && live.taskId && saved.taskId !== live.taskId) ||
    (saved.runtimeMessageIndex != null &&
      live.runtimeMessageIndex != null &&
      saved.runtimeMessageIndex !== live.runtimeMessageIndex)
  )
    return

  const previous = saved.blocks
  const next = live.blocks
  const ids = new Set(previous.filter(b => b.type === 'tool').map(b => b.id))
  const overlapping = next.some(b => b.type === 'tool' && ids.has(b.id))
  // Without a shared ID only join in forward order with both explicit
  // identities. This is a single disclosure, not de-duplication.
  const blocks = overlapping
    ? reconcileProcessPrefix(previous, next)
    : allowAdjacent && live.turnId && live.attemptId && runs(previous) && runs(next)
      ? [...previous, ...next]
      : undefined
  if (!blocks) return
  // Opening an active team member can attach turn-level observations to the
  // history prefix. They do not represent another invocation or a new segment.
  return {
    ...live,
    blocks,
    fileChangesCapture: live.fileChangesCapture ?? saved.fileChangesCapture,
    reviewEvidence: live.reviewEvidence ?? saved.reviewEvidence,
    createdAt: saved.createdAt,
    turnId: saved.turnId,
    attemptId: saved.attemptId,
  }
}

// A fast turn can already be in the indexed page when the buffered stream
// finishes. Only the original local stream row can supersede its snapshot.
function terminalReplay(saved: WorkbenchMessage, live: WorkbenchMessage) {
  if (
    saved.runtimeMessageIndex == null ||
    live.runtimeMessageIndex != null ||
    !saved.turnId ||
    saved.turnId !== live.turnId ||
    saved.status !== live.status ||
    !live.subtaskId ||
    live.id !== `assistant-${live.subtaskId}` ||
    !saved.subtaskId?.endsWith(`:history:${saved.runtimeMessageIndex}`) ||
    (saved.taskId && live.taskId && saved.taskId !== live.taskId) ||
    !standaloneAssistant(saved) ||
    !standaloneAssistant(live) ||
    saved.fileChanges ||
    saved.continuedByAttemptId ||
    saved.retriedByMessageId ||
    live.continuedByAttemptId ||
    live.retriedByMessageId
  )
    return

  // The same indexed prefix may still be mounted when the local row settles.
  // Preserve the live final answer and use the same overlap rules as streaming.
  if (saved.blocks?.length) {
    if (live.status !== 'done' || !live.attemptId || saved.attemptId !== live.attemptId) return
    return joinActivity(saved, live, true)
  }

  const attempt = live.attemptId ?? live.subtaskId
  // Native turns which failed before persisting an assistant body have a
  // synthetic outcome row with no attempt ID. Never match it to a retry.
  const outcome = saved.status === 'failed' && !saved.content && !saved.attemptId &&
    saved.id.startsWith('turn-outcome-') && attempt === saved.turnId
  const answer = saved.status === 'done' && !saved.error && saved.attemptId === attempt &&
    saved.content.trim() && saved.content === live.content
  if (!outcome && !answer) return
  return {
    ...live,
    runtimeMessageIndex: saved.runtimeMessageIndex,
    reviewEvidence: live.reviewEvidence ?? saved.reviewEvidence,
    fileChangesCapture: live.fileChangesCapture ?? saved.fileChangesCapture,
    error: live.error ?? saved.error,
    errorType: live.errorType ?? saved.errorType,
    providerFailure: live.providerFailure ?? saved.providerFailure,
  }
}

// Buffered stream actions can arrive after history was reconciled. Join
// adjacent activity for display only, leaving the original rows for paging,
// receipt routing, user actions and final transcript replacement.
export function projectActivityRows(messages: WorkbenchMessage[]): WorkbenchMessage[] {
  let output: WorkbenchMessage[] | undefined
  for (let i = 0; i < messages.length; i++) {
    const row = messages[i]
    const next = messages[i + 1]
    const joined =
      next &&
      (row.status === 'streaming'
        ? reconcileActivityRows(next, row)
        : next.status === 'streaming'
          ? reconcileActivityRows(row, next, true)
          : terminalReplay(row, next))
    if (joined) {
      output ??= messages.slice(0, i)
      output.push(joined)
      i++
    } else output?.push(row)
  }
  return output ?? messages
}
