import type { WorkbenchMessage } from '@/types/workbench'
import { isActiveToolCallStatus } from '@wegent/chat-core'
import { isUnsettledRuntimeMessage } from './pane/subagentState'

// During a running turn, history can already contain a completed tool step.
// Its message ID and history cursor differ from the live row's event identity.
// Only a matching prefix with a stable tool-call ID proves they are the same step.
function pendingToolPrefix(
  history: readonly WorkbenchMessage[],
  existing: readonly WorkbenchMessage[]
): WorkbenchMessage | undefined {
  const saved = history.at(-1)
  const live = existing.at(-1)
  if (!saved?.blocks?.length || !live?.blocks?.length || saved.blocks.length > live.blocks.length ||
      saved.role !== 'assistant' || live.role !== 'assistant' ||
      saved.status !== 'done' || live.status !== 'streaming' ||
      saved.runtimeStatus === 'cancelled' || saved.content || saved.contentTruncated ||
      saved.fileChanges || saved.fileChangesCapture || saved.reviewEvidence || saved.error ||
      saved.attachments?.length || saved.references?.length || saved.memoryCitations?.length ||
      !saved.turnId || saved.turnId !== live.turnId || !saved.attemptId ||
      saved.attemptId !== (live.attemptId ?? live.subtaskId) ||
      (saved.taskId && live.taskId && saved.taskId !== live.taskId)) return
  const index = getRuntimeMessageIndex(saved)
  if (index === null || (live.runtimeMessageIndex != null && live.runtimeMessageIndex !== index)) return
  if ([saved, live].some(row => row.peerAgent !== undefined || row.streamSegmentClosed ||
      row.runtimeGuidanceSplitBefore || row.runtimeGuidanceContinuation || row.processPresentationId)) return
  const before = existing.at(-2)
  const previous = history.at(-2)
  if (before && previous && before.id !== previous.id && before.id !== saved.id) return
  let matchedCall = false
  const blocks = live.blocks.slice()
  for (const [position, block] of saved.blocks.entries()) {
    const current = blocks[position]
    if (block.type === 'thinking' && current.type === 'thinking') {
      if (!current.content.startsWith(block.content)) return
      continue
    }
    if (block.type !== 'tool' || current.type !== 'tool' || !block.id ||
        block.id !== current.id || block.toolName !== current.toolName ||
        isActiveToolCallStatus(block.status)) return
    matchedCall = true
    // Keep a receipt that was already durable while the live event was in flight.
    if (isActiveToolCallStatus(current.status) ||
        (current.status === block.status && current.toolOutput === undefined && block.toolOutput !== undefined)) {
      blocks[position] = { ...current, ...block, subtaskId: current.subtaskId }
    } else if (current.status !== block.status) return
  }
  if (!matchedCall) return
  return { ...live, runtimeMessageIndex: index, blocks }
}

export function mergeRuntimeTranscriptMessages(
  transcriptMessages: WorkbenchMessage[],
  existingMessages: WorkbenchMessage[],
  resetHistory = false
): WorkbenchMessage[] {
  if (resetHistory) {
    const turns = new Set(
      existingMessages.filter(isUnsettledRuntimeMessage).flatMap(message => (message.turnId ? [message.turnId] : []))
    )
    existingMessages = existingMessages.filter(
      message => isUnsettledRuntimeMessage(message) || (message.turnId && turns.has(message.turnId))
    )
  }
  const merged = [...transcriptMessages]
  const messageIds = new Set(merged.map(message => message.id))
  const continuation = pendingToolPrefix(transcriptMessages, existingMessages)
  if (continuation && (continuation.id === merged.at(-1)?.id || !messageIds.has(continuation.id))) {
    merged[merged.length - 1] = continuation
    messageIds.add(continuation.id)
  }

  for (const message of existingMessages) {
    if (messageIds.has(message.id)) continue
    messageIds.add(message.id)
    merged.push(message)
  }

  const sortKeys = runtimeMessageSortKeys(merged, existingMessages)
  return merged
    .map((message, order) => ({ message, order, key: sortKeys.get(message.id) }))
    .sort((left, right) => {
      if (!left.key || !right.key) return left.order - right.order
      if (left.key.anchor !== right.key.anchor) return left.key.anchor - right.key.anchor
      if (left.key.position !== right.key.position) return left.key.position - right.key.position
      return left.key.order - right.key.order
    })
    .map(item => item.message)
}

interface RuntimeMessageSortKey {
  anchor: number
  position: -1 | 0 | 1
  order: number
}

function runtimeMessageSortKeys(
  mergedMessages: WorkbenchMessage[],
  existingMessages: WorkbenchMessage[]
): Map<string, RuntimeMessageSortKey> {
  const keys = new Map<string, RuntimeMessageSortKey>()
  for (const [order, message] of mergedMessages.entries()) {
    const index = getRuntimeMessageIndex(message)
    if (index !== null) keys.set(message.id, { anchor: index, position: 0, order })
  }

  // Anchor a whole local run before the next recorded row, or after the last
  // recorded row for a trailing run. Never copy the remaining transcript per row.
  let start = 0
  let previousIndex: number | null = null
  for (let end = 0; end <= existingMessages.length; end++) {
    const atEnd = end === existingMessages.length
    const nextIndex = atEnd ? null : getRuntimeMessageIndex(existingMessages[end])
    if (!atEnd && nextIndex === null) continue
    const anchor = nextIndex ?? previousIndex
    if (anchor !== null) {
      for (let order = start; order < end; order++) {
        const { id } = existingMessages[order]
        if (!keys.has(id)) keys.set(id, { anchor, position: atEnd ? 1 : -1, order })
      }
    }
    previousIndex = nextIndex
    start = end + 1
  }

  for (const [order, message] of mergedMessages.entries()) {
    if (!keys.has(message.id)) {
      keys.set(message.id, { anchor: Number.POSITIVE_INFINITY, position: 0, order })
    }
  }

  return keys
}

export function getRuntimeMessageIndex(message: WorkbenchMessage): number | null {
  return typeof message.runtimeMessageIndex === 'number' &&
    Number.isFinite(message.runtimeMessageIndex)
    ? message.runtimeMessageIndex
    : null
}
