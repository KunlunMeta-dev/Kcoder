import { isActiveToolCallStatus } from '@wegent/chat-core'
import type { ProcessingBlock, WorkbenchMessage } from '@/types/workbench'
import {
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
} from './requestUserInputMessages'
import { isContextCompactionToolName, isGuidanceToolName } from './blocks/toolBlockKinds'

export type TurnProcessStatus =
  | 'running'
  | 'waiting'
  | 'pending'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'stopped'

export interface TurnProcessPresentation {
  key: string
  ownerMessageId: string
  finalMessageId?: string
  status: TurnProcessStatus
  canUseSummary: boolean
  canGroupActivity?: boolean
  canCollapse: boolean
  hasThinking: boolean
  hasTools: boolean
  blocks: ProcessingBlock[]
  describing?: boolean
  afterInsertion?: boolean
  startedAt?: number
  completedAt?: number
  terminalOutcome?: 'stopped' | 'failed' | 'unknown'
  terminalAt?: number
}

interface ProcessMessage {
  message: WorkbenchMessage
  blocks: ProcessingBlock[]
}

interface ProcessSegment {
  identity: string
  recordedInputAt?: number
  insertionAt?: number
  nextGuidanceAt?: number
  messages: WorkbenchMessage[]
  processMessages: ProcessMessage[]
}

export function buildTurnProcessPresentations(
  messages: WorkbenchMessage[],
  conversationKey: string | number | null | undefined,
  isWaitingForAssistant: boolean,
  processingWindowEnabled: boolean,
  processRunId?: string
): Map<string, TurnProcessPresentation> {
  const presentations = new Map<string, TurnProcessPresentation>()

  let current: ProcessSegment | null = null
  let insertionAt: number | undefined
  const finishSegment = (waiting = false, followedByGuidance = false) => {
    const segment = current
    current = null
    if (!segment) return
    const hasPartialReply = segment.messages.some(message =>
      Boolean(message.content.trim()) &&
      (followedByGuidance || message.runtimeGuidanceSplitBefore ||
        (message.runtimeStatus === 'cancelled' && !isCancelledPlaceholderContent(message.content)))
    )
    if (!segment.processMessages.length && !hasPartialReply &&
      segment.messages.filter(message => message.status === 'failed').length < 2) return

    const presentation = createPresentation(segment, conversationKey, waiting, followedByGuidance, processRunId)
    if (processingWindowEnabled) {
      presentation.canGroupActivity = false
      presentation.canUseSummary = false
      presentation.canCollapse = false
    }
    for (const message of segment.messages) {
      presentations.set(message.id, presentation)
    }
  }

  messages.forEach((message, index) => {
    const identity = getMessageIdentity(message, processRunId, current)
    if (!identity) {
      const previous = current?.messages.at(-1)
      // History can retain the turn IDs without the renderer's local guidance flags.
      const sameTurnInput = message.turnId && message.turnId === previous?.turnId &&
        (!message.attemptId || !previous?.attemptId || message.attemptId === previous.attemptId)
      const next = messages[index + 1]
      const marker = next?.role === 'assistant' && next.blocks?.[0]
      const guidance = message.role === 'user' && Boolean(message.runtimeGuidance || sameTurnInput ||
        next?.runtimeGuidanceContinuation || marker && marker.type === 'tool' && isGuidanceToolName(marker.toolName))
      if (message.role === 'user') {
        const inputAt = asTimestamp(message.createdAt)
        const stopped = current?.messages.findLast(item => item.runtimeStatus === 'cancelled')
        if (current && guidance) {
          current.nextGuidanceAt = inputAt
          // Prefer the same Native input boundaries used when restoring history.
          const previous = asTimestamp(message.previousInputAtMs)
          if (previous !== undefined && inputAt !== undefined && previous <= inputAt)
            current.recordedInputAt = previous
        }
        // Queued input can predate the actual interruption. Never charge that
        // queue wait to the new process or reuse the prior attempt's start.
        insertionAt = guidance ? inputAt : stopped
          ? asTimestamp(stopped.completedAt) ?? inputAt
          : processRunId && previous ? inputAt : undefined
      }
      finishSegment(false, guidance)
      return
    }

    if (current && (current.identity !== identity || message.runtimeGuidanceContinuation)) finishSegment()
    if (!current) {
      const input = messages[index - 1]
      const recordedInputAt = message.runtimeMessageIndex != null && input?.role === 'user' &&
        input.turnId && input.turnId === message.turnId && input.attemptId === message.attemptId
        ? asTimestamp(input.createdAt) : undefined
      current = { identity, insertionAt, recordedInputAt, messages: [], processMessages: [] }
      insertionAt = undefined
    }

    current.messages.push(message)
    const blocks = getVisibleProcessBlocks(message.blocks)
    if (blocks.length > 0) current.processMessages.push({ message, blocks })
  })

  finishSegment(isWaitingForAssistant)
  return presentations
}

function createPresentation(
  segment: ProcessSegment,
  conversationKey: string | number | null | undefined,
  isWaitingForAssistant: boolean,
  followedByGuidance: boolean,
  processRunId?: string
): TurnProcessPresentation {
  const processMessages = segment.processMessages
  const blocks = processMessages.flatMap(item => item.blocks)
  const first = segment.messages[0]
  const terminal = segment.messages.findLast(message =>
    message.runtimeStatus === 'cancelled' || message.status === 'failed' || message.status === 'unknown'
  )
  const terminalOutcome = terminal?.runtimeStatus === 'cancelled' ? 'stopped'
    : terminal?.status === 'failed' ? 'failed'
      : terminal?.status === 'unknown' ? 'unknown' : undefined
  const terminalAt = terminal ? asTimestamp(terminal.completedAt) ??
    (terminal.runtimeStatus === 'cancelled' ? asTimestamp(terminal.createdAt) : undefined) : undefined
  const needsUserAction = blocks.some(
    block =>
      block.type === 'plan' ||
      (isRequestUserInputBlock(block) && isPendingRequestUserInputBlock(block))
  )
  const hasActiveBlock = blocks.some(block => isActiveToolCallStatus(block.status))
  const hasUnknownBlock = blocks.some(block => block.status === 'unknown')
  const hasCompaction = blocks.some(block =>
    block.type === 'tool' && isContextCompactionToolName(block.toolName)
  )
  const hasFailedMessage = segment.messages.some(
    message => message.status === 'failed' || Boolean(message.error)
  )
  const hasUnknownMessage = segment.messages.some(message => message.status === 'unknown')
  const closesAtGuidance = followedByGuidance || segment.messages.some(message => message.runtimeGuidanceSplitBefore)
  const hasGuidanceContinuation = first.runtimeGuidanceContinuation || blocks.some(block =>
    block.type === 'tool' && isGuidanceToolName(block.toolName)
  )
  const hasPendingMessage = segment.messages.some(message => message.status === 'pending')
  const hasStoppedMessage = segment.messages.some(message => message.runtimeStatus === 'cancelled')
  const isRunning =
    isWaitingForAssistant ||
    segment.messages.some(message => message.status === 'streaming') ||
    hasActiveBlock
  const status: TurnProcessStatus = hasStoppedMessage
    ? 'stopped'
    : hasFailedMessage
      ? 'failed'
      : needsUserAction
        ? 'waiting'
        : hasUnknownMessage || hasUnknownBlock
          ? 'unknown'
          : hasPendingMessage
            ? 'pending'
            : isRunning
              ? 'running'
              : 'completed'
  const hasStableIdentity = Boolean(processRunId || first.processPresentationId || first.turnId && first.attemptId ||
    closesAtGuidance || hasGuidanceContinuation || hasStoppedMessage)
  const canGroupActivity = !blocks.some(block => block.type === 'plan') && !hasCompaction && status !== 'pending'
  const canUseSummary = hasStableIdentity && canGroupActivity
  const canCollapse =
    canUseSummary &&
    (Boolean(terminalOutcome) ||
      (!isRunning && !hasPendingMessage && segment.messages.every(message => message.status === 'done')))
  const timestamps = getTimestamps(segment, blocks, status)
  const visibleMessages = segment.messages.filter(message => message.content.trim() || message.error || message.status === 'failed' ||
    message.status === 'unknown' || message.runtimeStatus === 'cancelled' ||
    getVisibleProcessBlocks(message.blocks).length > 0)
  const ownerId = visibleMessages[0].id
  // Only a settled successful attempt has a final tail. Earlier text belongs to its process.
  const tail = visibleMessages.at(-1)
  const liveMessage = segment.messages.findLast(message => message.status === 'streaming')
  const finalMessageId = canCollapse && !closesAtGuidance && !terminalOutcome && !hasFailedMessage && !hasUnknownMessage && tail?.status === 'done' &&
    !tail.streamSegmentClosed && tail.content.trim() ? tail.id : undefined
  const turnId = first.turnId ?? null
  const attemptId = first.attemptId ?? null
  const conversationId = conversationKey == null ? 'default' : String(conversationKey)

  return {
    key: processRunId
      ? JSON.stringify([conversationId, 'subagent-process', processRunId, segment.identity, ownerId])
      : JSON.stringify([conversationId, 'turn-process', turnId, attemptId, ownerId]),
    ownerMessageId: ownerId,
    ...(finalMessageId ? { finalMessageId } : {}),
    status,
    canUseSummary,
    canGroupActivity,
    canCollapse,
    hasThinking: blocks.some(block => block.type === 'thinking' || block.type === 'text'),
    hasTools: blocks.some(block => block.type !== 'thinking' && block.type !== 'text'),
    blocks,
    describing: liveMessage?.latestModelActivity !== 'thinking' && Boolean(liveMessage?.content.trim()),
    ...(terminalOutcome ? { terminalOutcome } : {}),
    ...(terminalAt !== undefined ? { terminalAt } : {}),
    ...timestamps,
  }
}

export function isCancelledPlaceholderContent(content: string): boolean {
  return ['interrupted', 'cancelled', 'canceled', 'aborted', 'cancelled by user', 'canceled by user'].includes(content.trim().toLowerCase())
}

/** Separate live and settled choices so completion folds synchronously, before mounting rows. */
export function turnProcessDisclosureKey(presentation: TurnProcessPresentation): string {
  return `${presentation.key}:${presentation.canCollapse ? 'settled' : 'live'}`
}

/** A terminal attempt cannot keep a tool running; missing receipts remain unknown. */
export function projectTerminalProcessBlocks(
  blocks: ProcessingBlock[] | undefined,
  presentation?: TurnProcessPresentation
): ProcessingBlock[] | undefined {
  if (!blocks || !presentation?.terminalOutcome) return blocks
  const terminalAt = presentation.terminalAt
  return blocks.map(block => {
    const active = isActiveToolCallStatus(block.status)
    const needsEnd = (active || block.status === 'unknown') && block.completedAt === undefined &&
      terminalAt !== undefined
    if (!active && !needsEnd) return block
    return {
      ...block,
      ...(active ? block.type === 'tool' || block.type === 'file_changes'
        ? { status: 'unknown' as const, rawStatus: 'result_unrecorded' }
        : { status: 'done' as const } : {}),
      ...(needsEnd ? { completedAt: Math.max(block.createdAt, terminalAt) } : {}),
    }
  })
}

function getMessageIdentity(
  message: WorkbenchMessage,
  processRunId?: string,
  current?: ProcessSegment | null
): string | null {
  if (message.role !== 'assistant' || message.peerAgent !== undefined) return null
  if (message.processPresentationId) return JSON.stringify(['observed-process', message.processPresentationId])
  if (message.turnId && message.attemptId) return JSON.stringify([message.turnId, message.attemptId])
  const first = current?.messages[0]
  // A live tail can follow a history row whose subtask ID is a history cursor.
  // Link only the adjacent tail whose stream ID matches the known attempt.
  if (current && first?.turnId && first.attemptId &&
    (!first.taskId || !message.taskId || first.taskId === message.taskId) &&
    (!message.turnId || message.turnId === first.turnId) &&
    (message.attemptId ?? message.subtaskId) === first.attemptId &&
    !message.runtimeGuidanceSplitBefore && !message.runtimeGuidanceContinuation) {
    return current.identity
  }
  return processRunId ? JSON.stringify(['subagent-run', processRunId]) : `message:${message.id}`
}

function getVisibleProcessBlocks(blocks: ProcessingBlock[] | undefined): ProcessingBlock[] {
  return (blocks ?? []).filter(block => {
    if (block.type !== 'text' && block.type !== 'thinking') return true
    return Boolean(block.content.trim())
  })
}

function getTimestamps(segment: ProcessSegment, blocks: ProcessingBlock[], status: TurnProcessStatus): {
  afterInsertion?: boolean
  startedAt?: number
  completedAt?: number
} {
  let startedAt: number | undefined
  let completedAt: number | undefined
  for (const item of [...segment.messages, ...blocks]) {
    const start = asTimestamp(item.createdAt)
    const end = asTimestamp(item.completedAt)
    if (start !== undefined) startedAt = Math.min(startedAt ?? start, start)
    if (end !== undefined) completedAt = Math.max(completedAt ?? end, end)
  }
  // A replayed tool can retain the original attempt's timestamp. Clamp the
  // fold only, leaving the tool's real start and finish untouched.
  const first = segment.messages[0]
  const guidance = blocks.find(block => block.type === 'tool' && isGuidanceToolName(block.toolName))
  const boundary = asTimestamp(guidance?.createdAt) ?? segment.insertionAt
  if (boundary !== undefined) {
    startedAt = Math.max(boundary, asTimestamp(first.createdAt) ?? boundary)
  }
  // In Native history, a coalesced assistant row can be stamped with its last
  // input or its cancellation. The matching user row owns the segment start.
  if (segment.recordedInputAt !== undefined && (boundary !== undefined || segment.nextGuidanceAt !== undefined)) {
    startedAt = segment.recordedInputAt
    if (status === 'stopped') {
      const stop = segment.messages.findLast(item => item.runtimeStatus === 'cancelled')
      completedAt = asTimestamp(stop?.completedAt) ?? asTimestamp(stop?.createdAt) ?? completedAt
    } else if (status === 'completed' && completedAt === undefined) {
      // Old servers omit a successful turn's completion time. Use only a
      // committed output timestamp, never the time the page was opened.
      const output = blocks.findLast(block =>
        (block.type === 'thinking' || block.type === 'text') && block.status === 'done')
      completedAt = asTimestamp(output?.createdAt)
    }
  }
  if (segment.nextGuidanceAt !== undefined && segment.nextGuidanceAt >= (startedAt ?? 0)) {
    completedAt = segment.nextGuidanceAt
  }
  return {
    ...(boundary !== undefined ? { afterInsertion: true } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined && completedAt >= (startedAt ?? 0) ? { completedAt } : {}),
  }
}

function asTimestamp(value: string | number | null | undefined): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    if (value > 1_000_000_000_000) return value
    if (value > 1_000_000_000) return value * 1000
    return undefined
  }
  if (typeof value !== 'string' || !value.trim()) return undefined
  const numericValue = Number(value)
  if (Number.isFinite(numericValue)) return asTimestamp(numericValue)
  const timestamp = new Date(value).getTime()
  return Number.isFinite(timestamp) ? timestamp : undefined
}
