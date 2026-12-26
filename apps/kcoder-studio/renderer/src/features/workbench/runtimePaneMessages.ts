import { isPeerAgentMessage, peerAgentMetadata } from '../../../../shared/peerAgentMessage'
import { isAutomaticPeerTurn } from '../../../../shared/peerTurnFailure'
import { normalizeWebSources } from '../../../../shared/webSources'
import { normalizeReviewEvidence } from '../../../../shared/reviewEvidence'
import { decodeTurnMessageStatus } from '../../../../shared/turnMessageStatus'
import { normalizeTurnFileCapture } from '../../../../shared/turnFileCapture'
import { decodeProviderFailure } from '@wegent/chat-core'
import type { ChatStreamHandlers, RuntimeTransportReplacedPayload } from '@/stream/chatStream'
import type {
  Attachment,
  ChatBlock,
  ChatChunkPayload,
  ChatDonePayload,
  ChatErrorPayload,
  ChatStartPayload,
  ChatBlockCreatedPayload,
  ChatBlockUpdatedPayload,
  RuntimeContextUsage,
  RuntimeGoalEventPayload,
  RuntimeGoalContinuationPayload,
  RuntimePlanEventPayload,
  RuntimeGuidanceAppliedPayload,
  RuntimeSubagentActivityPayload,
  NormalizedRuntimeMessage,
  RuntimeTaskAddress,
  TurnFileChangesSummary,
} from '@/types/api'
import type { MessageSource, ProcessingBlock, WorkbenchMessage } from '@/types/workbench'
import { normalizeToolDisplayText } from '../../../../shared/toolDisplayText'
import { stripCodexUiDirectives } from '@/lib/codex-directives'
import { mergeTurnFileChanges, normalizeTurnFileChanges } from './turnFileChanges'
import {
  decodeWorkbenchBlockStatus,
  isActiveToolCallStatus,
  normalizeGeneratedLineProgress,
  type WorkbenchMessageAction,
} from '@wegent/chat-core'

const RUNTIME_MESSAGE_CONTENT_TRUNCATION_THRESHOLD_CHARS = 200_000

export type RuntimePaneMessageAction = WorkbenchMessageAction<Attachment, TurnFileChangesSummary>

export interface RuntimeTaskStreamHandlers {
  onMessageAction: (action: RuntimePaneMessageAction) => void
  onCommittedUserInput?: (input: { clientMessageId: string; turnId: string }) => void
  onInputTurnTerminated?: (turn: { turnId: string; status: 'failed' | 'interrupted' }) => void
  onAssistantStart?: (turnId?: string) => void
  onAssistantActivity?: (turnId: string) => void
  onAssistantSettled?: (turnId?: string, completed?: boolean) => void
  onRefreshWorkLists?: () => void
  onContextUsageUpdated?: (usage: RuntimeContextUsage) => void
  onSubagentActivity?: (payload: RuntimeSubagentActivityPayload) => void
  onRuntimeGoalUpdated?: (payload: RuntimeGoalEventPayload) => void
  onRuntimeGoalCleared?: (payload: RuntimeGoalEventPayload) => void
  onRuntimeGoalContinuation?: (payload: RuntimeGoalContinuationPayload) => void
  onRuntimePlanUpdated?: (payload: RuntimePlanEventPayload) => void
  onGuidanceApplied?: (payload: RuntimeGuidanceAppliedPayload) => void
  onRuntimeTransportReplaced?: (payload: RuntimeTransportReplacedPayload) => void
  onStreamGap?: () => void
}

export function createRuntimeTaskStreamHandlers(
  address: RuntimeTaskAddress,
  handlers: RuntimeTaskStreamHandlers
): ChatStreamHandlers {
  const streamedFileChanges = new Map<string, Map<string, TurnFileChangesSummary>>()
  const appInteractionMessages = new Set<string>()

  return {
    scope: {
      deviceId: address.deviceId,
      taskId: address.taskId,
    },
    onUserMessage: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      if (isPeerAgentMessage(payload.message)) {
        handlers.onMessageAction({
          type: 'peer_added',
          message: { ...runtimeMessageToWorkbenchMessage(payload.message), taskId: address.taskId },
          subtaskId: payload.subtaskId,
        })
        return
      }
      const clientMessageId = payload.message.clientMessageId ?? payload.message.client_message_id
      const turnId = payload.message.turnId ?? payload.message.turn_id
      if (payload.message.role === 'user' && clientMessageId && turnId) {
        handlers.onCommittedUserInput?.({ clientMessageId, turnId })
      }
      handlers.onMessageAction({
        type: 'user_added',
        message: { ...runtimeMessageToWorkbenchMessage(payload.message), taskId: address.taskId },
      })
    },
    onChatStart: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      const identity = runtimeStreamTaskSubtaskIdentity(payload)
      if (!identity) {
        warnAndDropRuntimeStreamEvent('chat:start', address, payload)
        return
      }
      debugRuntimeStreamEvent('chat:start', address, payload, true)
      handlers.onAssistantStart?.(identity.subtaskId)
      handlers.onMessageAction({
        type: 'assistant_started',
        ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
        taskId: payload.taskId,
        subtaskId: identity.subtaskId,
        shellType: payload.shellType,
        turnId: payload.turnId,
        attemptId: payload.attemptId,
      })
    },
    onChatChunk: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      const contextUsage = payload.result?.contextUsage
      const identity = runtimeStreamTaskSubtaskIdentity(payload)
      const reasoningChunk = getReasoningChunk(payload.result)
      if (!identity) {
        if (contextUsage && !payload.content && !reasoningChunk) {
          handlers.onContextUsageUpdated?.(contextUsage)
          return
        }
        warnAndDropRuntimeStreamEvent('chat:chunk', address, payload, {
          hasContent: Boolean(payload.content),
          hasReasoningChunk: Boolean(reasoningChunk),
        })
        return
      }
      const blocks = getResultBlocks(identity.subtaskId, payload.result)
      if (!payload.content && !reasoningChunk && (!blocks || blocks.length === 0)) {
        if (contextUsage) {
          handlers.onContextUsageUpdated?.(contextUsage)
          return
        }
        warnAndDropEmptyRuntimeChunk(address, payload, {
          reason: 'empty_chunk',
          resultKeys: isRecord(payload.result) ? Object.keys(payload.result) : [],
        })
        return
      }
      if (contextUsage) {
        handlers.onContextUsageUpdated?.(contextUsage)
      }
      handlers.onAssistantActivity?.(identity.subtaskId)
      debugRuntimeStreamEvent('chat:chunk', address, payload, true, {
        hasContent: Boolean(payload.content),
        hasReasoningChunk: Boolean(reasoningChunk),
        blockCount: blocks?.length ?? 0,
      })
      handlers.onMessageAction({
        type: 'assistant_chunk',
        ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
        subtaskId: identity.subtaskId,
        ...(payload.turnId && { turnId: payload.turnId }),
        ...(payload.attemptId && { attemptId: payload.attemptId }),
        content: payload.content,
        offset: payload.offset,
        reasoningChunk,
        blocks,
      })
    },
    onChatDone: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) {
        warnAndDropMismatchedRuntimeTerminalEvent('chat:done', address, payload)
        return
      }
      const identity = runtimeStreamTaskSubtaskIdentity(payload)
      if (!identity) {
        warnAndDropRuntimeStreamEvent('chat:done', address, payload)
        return
      }
      const blocks = getResultBlocks(identity.subtaskId, payload.result)
      const fileCapture = normalizeTurnFileCapture(payload.result.fileChangesCapture, {
        attemptId: identity.subtaskId,
      })
      const fileChanges =
        normalizeTurnFileChanges(payload.result.fileChanges) ??
        fileChangesFromBlocks(blocks) ??
        mergeTurnFileChanges([...(streamedFileChanges.get(identity.subtaskId)?.values() ?? [])])
      streamedFileChanges.delete(identity.subtaskId)
      debugRuntimeStreamEvent('chat:done', address, payload, true, {
        hasFileChanges: Boolean(fileChanges),
        blockCount: blocks?.length ?? 0,
      })
      logAcceptedRuntimeTerminalEvent('chat:done', address, payload, {
        hasFileChanges: Boolean(fileChanges),
        blockCount: blocks?.length ?? 0,
      })
      handlers.onAssistantSettled?.(identity.subtaskId, true)
      if (payload.result.contextUsage) {
        handlers.onContextUsageUpdated?.(payload.result.contextUsage)
      }
      handlers.onMessageAction({
        type: 'assistant_done',
        ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
        subtaskId: identity.subtaskId,
        turnId: payload.turnId ?? (
          typeof payload.result.turnId === 'string'
            ? payload.result.turnId
            : typeof payload.result.turn_id === 'string'
              ? payload.result.turn_id
              : undefined),
        ...(payload.attemptId && { attemptId: payload.attemptId }),
        content: doneContent(payload.result),
        blocks,
        fileChanges,
        ...(fileCapture && { fileChangesCapture: fileCapture }),
        reviewEvidence: normalizeReviewEvidence(payload.result.reviewEvidence, { attemptId: identity.subtaskId }),
      })
      if (payload.result.turnActivityProjected !== true || !handlers.onAssistantSettled)
        handlers.onRefreshWorkLists?.()
    },
    onChatError: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) {
        warnAndDropMismatchedRuntimeTerminalEvent('chat:error', address, payload)
        return
      }
      const identity = runtimeStreamTaskSubtaskIdentity(payload)
      if (!identity) {
        warnAndDropRuntimeStreamEvent('chat:error', address, payload, {
          errorType: payload.type,
        })
        return
      }
      debugRuntimeStreamEvent('chat:error', address, payload, true, {
        error: payload.error,
        errorType: payload.type,
      })
      logAcceptedRuntimeTerminalEvent('chat:error', address, payload, {
        errorType: payload.type ?? null,
      })
      if (payload.terminalTurn) handlers.onInputTurnTerminated?.(payload.terminalTurn)
      handlers.onAssistantSettled?.(identity.subtaskId)
      if (isCancelledRuntimeError(payload)) {
        handlers.onMessageAction({
          type: 'assistant_cancelled',
          ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
          subtaskId: identity.subtaskId,
        })
      } else {
        const turnId = payload.terminalTurn?.turnId ?? payload.turnId
        handlers.onMessageAction({
          type: 'assistant_error',
          ...(turnId && { turnId }),
          ...(payload.attemptId && { attemptId: payload.attemptId }),
          ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
          subtaskId: identity.subtaskId,
          error: payload.error,
          errorType: payload.type,
          providerFailure: decodeProviderFailure(payload.providerFailure),
        })
      }
      const review = normalizeReviewEvidence(payload.reviewEvidence, { attemptId: identity.subtaskId })
      if (review) handlers.onMessageAction({ type: 'review_evidence_updated', subtaskId: identity.subtaskId, evidence: review })
      streamedFileChanges.delete(identity.subtaskId)
      const fileCapture = normalizeTurnFileCapture(payload.fileChangesCapture, {
        attemptId: identity.subtaskId,
      })
      if (fileCapture)
        handlers.onMessageAction({
          type: 'file_capture_updated',
          subtaskId: identity.subtaskId,
          capture: fileCapture,
        })
      handlers.onRefreshWorkLists?.()
    },
    onBlockCreated: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      const identity = runtimeStreamTaskSubtaskIdentity(payload)
      if (!identity) {
        warnAndDropRuntimeStreamEvent('block:created', address, payload, {
          rawBlockType: isRecord(payload.block) ? payload.block.type : null,
        })
        return
      }
      const block = normalizeChatBlock(identity.subtaskId, payload.block, payload.occurredAtMs)
      debugRuntimeStreamEvent('block:created', address, payload, true, {
        rawBlockType: isRecord(payload.block) ? payload.block.type : null,
        normalizedBlockType: block?.type ?? null,
      })
      if (!block) return
      if (
        block.type === 'tool' &&
        isRecord(block.renderPayload) &&
        block.renderPayload.kind === 'request_user_input'
      ) {
        handlers.onRefreshWorkLists?.()
      }
      if (block.type === 'file_changes') {
        rememberStreamedFileChanges(
          streamedFileChanges,
          identity.subtaskId,
          block.id,
          block.fileChanges
        )
      }
      handlers.onMessageAction({
        type: 'block_created',
        subtaskId: identity.subtaskId,
        ...(payload.turnId && { turnId: payload.turnId }),
        ...(payload.attemptId && { attemptId: payload.attemptId }),
        block,
      })
      if (
        block.type === 'tool' &&
        block.toolName === 'request_user_input' &&
        isRecord(block.renderPayload) &&
        block.renderPayload.operationOrigin === 'mcp_app'
      )
        appInteractionMessages.add(identity.subtaskId)
      if (isStandaloneCompletedContextCompaction(identity.subtaskId, block)) {
        handlers.onMessageAction({
          type: 'assistant_done',
          ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
          subtaskId: identity.subtaskId,
          content: '',
        })
        handlers.onAssistantSettled?.(identity.subtaskId)
        handlers.onRefreshWorkLists?.()
      }
    },
    onBlockUpdated: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      const identity = runtimeStreamTaskSubtaskIdentity(payload)
      if (!identity) {
        warnAndDropRuntimeStreamEvent('block:updated', address, payload, {
          blockId: payload.blockId,
          status: payload.status ?? null,
        })
        return
      }
      if (isLegacyReconnectBlockId(identity.subtaskId, payload.blockId)) return
      debugRuntimeStreamEvent('block:updated', address, payload, true, {
        blockId: payload.blockId,
        status: payload.status ?? null,
        hasContent: payload.content !== undefined,
        hasToolInput: payload.toolInput !== undefined,
        hasToolOutput: payload.toolOutput !== undefined,
        hasToolOutputDelta: payload.toolOutputDelta !== undefined,
        hasToolOutputTruncated: payload.toolOutputTruncated !== undefined,
        hasRenderPayload: payload.renderPayload !== undefined,
        hasFileChanges: payload.fileChanges !== undefined,
      })
      const fileChanges = normalizeTurnFileChanges(payload.fileChanges)
      if (fileChanges) {
        rememberStreamedFileChanges(
          streamedFileChanges,
          identity.subtaskId,
          payload.blockId,
          fileChanges
        )
      }
      const blockStatus = payload.status !== undefined ? decodeWorkbenchBlockStatus(payload.status) : undefined
      handlers.onMessageAction({
        type: 'block_updated',
        taskId: payload.taskId,
        turnId: payload.turnId,
        attemptId: payload.attemptId,
        subtaskId: identity.subtaskId,
        blockId: payload.blockId,
        updates: {
          ...(payload.backgroundTiming && { backgroundTiming: payload.backgroundTiming }),
          ...(payload.content !== undefined && { content: payload.content }),
          ...(payload.toolInput !== undefined && { toolInput: payload.toolInput }),
          ...(payload.toolOutput !== undefined && { toolOutput: payload.toolOutput }),
          ...(payload.webSources !== undefined && {
            webSources: normalizeWebSources(payload.webSources, { toolCallId: payload.blockId }),
          }),
          ...(payload.toolOutputDelta !== undefined && {
            toolOutputDelta: payload.toolOutputDelta,
          }),
          ...(payload.toolOutputTruncated !== undefined && {
            toolOutputTruncated: payload.toolOutputTruncated,
          }),
          ...(payload.renderPayload !== undefined && {
            renderPayload: payload.renderPayload,
          }),
          ...(payload.fileChanges !== undefined && {
            fileChanges: normalizeTurnFileChanges(payload.fileChanges),
          }),
          ...blockStatus,
          ...((blockStatus?.status === 'done' || blockStatus?.status === 'error') &&
            payload.occurredAtMs !== undefined && { completedAt: payload.occurredAtMs }),
        },
      })
      if (
        payload.blockId.startsWith('approval-') ||
        payload.blockId.startsWith('request-user-input-') ||
        payload.blockId.startsWith('question-')
      ) {
        handlers.onRefreshWorkLists?.()
      }
      if (
        appInteractionMessages.has(identity.subtaskId) &&
        (payload.status === 'done' || payload.status === 'error')
      ) {
        appInteractionMessages.delete(identity.subtaskId)
        // Approval is complete; the independent App action has its own receipt.
        // Do not settle the task's main model turn or change its busy state.
        handlers.onMessageAction({
          type: 'assistant_done',
          ...(payload.occurredAtMs !== undefined && { occurredAtMs: payload.occurredAtMs }),
          subtaskId: identity.subtaskId,
          content: '',
        })
      }
    },
    onSubagentActivity: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      debugRuntimeStreamEvent('subagent:activity', address, payload, true, {
        agentPath: payload.agentPath,
        status: payload.status ?? null,
        kind: payload.kind ?? null,
      })
      handlers.onSubagentActivity?.(payload)
      if (
        payload.kind === 'background' &&
        ['completed', 'failed', 'interrupted', 'cancelled'].includes(payload.status ?? '')
      )
        handlers.onRefreshWorkLists?.()
    },
    onRuntimeGoalUpdated: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      handlers.onRuntimeGoalUpdated?.(payload)
    },
    onRuntimeGoalCleared: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      handlers.onRuntimeGoalCleared?.(payload)
    },
    onRuntimeGoalContinuation: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      handlers.onRuntimeGoalContinuation?.(payload)
    },
    onRuntimePlanUpdated: payload => {
      const matched = isRuntimeTaskStreamPayload(address, payload)
      debugRuntimeStreamEvent('plan:updated', address, payload, matched, {
        threadId: payload.threadId ?? null,
        turnId: payload.turnId ?? null,
        stepCount: payload.plan.length,
      })
      if (import.meta.env.DEV) {
        console.info('[KCoder Studio] Runtime task plan scoped', {
          matched,
          currentTaskId: address.taskId,
          eventTaskId: payload.taskId ?? null,
          stepCount: payload.plan.length,
        })
      }
      if (!matched) return
      handlers.onRuntimePlanUpdated?.(payload)
    },
    onGuidanceApplied: payload => {
      if (!isRuntimeTaskStreamPayload(address, payload)) return
      handlers.onGuidanceApplied?.(payload)
    },
    onStreamGap: handlers.onStreamGap,
    onRuntimeTransportReplaced: payload => {
      handlers.onRuntimeTransportReplaced?.(payload)
    },
  }
}

function isStandaloneCompletedContextCompaction(
  subtaskId: string,
  block: ProcessingBlock
): boolean {
  return isStandaloneContextCompactionSubtask(subtaskId) && isCompletedContextCompactionBlock(block)
}

function isStandaloneContextCompactionSubtask(subtaskId: string): boolean {
  return subtaskId.endsWith('-context-compact')
}

function isCompletedContextCompactionBlock(block: ProcessingBlock): boolean {
  if (block.type !== 'tool' || block.status !== 'done') return false
  return normalizeToolName(block.toolName) === 'contextcompaction'
}

function normalizeToolName(toolName: string): string {
  return toolName.replace(/[\s_-]+/g, '').toLowerCase()
}

export function runtimeMessagesToWorkbenchMessages(
  messages: NormalizedRuntimeMessage[]
): WorkbenchMessage[] {
  const collapsed: WorkbenchMessage[] = []
  const submitted = new Map<string, number>()
  let peerBoundary = 0
  let latestUserId: string | null = null
  let latestAttemptStart = 0
  let retryFailures: number[] = []

  for (const row of messages) {
    const message = runtimeMessageToWorkbenchMessage(row)
    if (message.peerAgent !== undefined || isAutomaticPeerTurn(message)) {
      // A peer turn cannot be a retry of a preceding user submission, or
      // evidence that an earlier failed attempt has since been retried.
      latestUserId = null
      retryFailures = []
      peerBoundary = collapsed.length + 1
    }
    if (message.role !== 'user') {
      for (const index of retryFailures) {
        collapsed[index] = { ...collapsed[index], retriedByMessageId: message.id }
      }
      retryFailures = []
      collapsed.push(message)
      continue
    }

    const retriesLatestFailedTurn =
      latestUserId === message.id &&
      collapsed.slice(latestAttemptStart).some(
        candidate => candidate.role === 'assistant' && candidate.status === 'failed'
      )
    if (retriesLatestFailedTurn) {
      // Coalesce the duplicate submission identity, never the failed evidence.
      retryFailures = collapsed.flatMap((candidate, index) =>
        index >= latestAttemptStart &&
        candidate.role === 'assistant' &&
        candidate.status === 'failed' &&
        !candidate.retriedByMessageId
          ? [index]
          : []
      )
      latestAttemptStart = collapsed.length
      continue
    }

    retryFailures = []
    latestUserId = message.id
    latestAttemptStart = collapsed.length + 1
    const earlier = submitted.get(message.id)
    submitted.set(message.id, collapsed.length)
    if (earlier !== undefined && earlier < peerBoundary) {
      // Older Studio builds reused a client ID across these boundaries.
      // Preserve the second persisted row through the reducer's ID merge.
      message.id = row.id !== message.id ? row.id :
        `${message.id}:history:${message.runtimeMessageIndex ?? message.turnId ?? collapsed.length}`
    }
    collapsed.push(message)
  }

  return collapsed
}

export function findFileChangesBySubtaskId(
  messages: WorkbenchMessage[],
  subtaskId: string
): TurnFileChangesSummary | undefined {
  return messages.find(message => message.subtaskId === subtaskId)?.fileChanges
}

export function runtimeAddressDebug(address: RuntimeTaskAddress): Record<string, unknown> {
  return {
    deviceId: address.deviceId,
    taskId: address.taskId,
    workspacePath: address.workspacePath ?? null,
  }
}

export function runtimeTranscriptDebug(response: unknown): Record<string, unknown> {
  if (!isRecord(response)) {
    return { responseType: Array.isArray(response) ? 'array' : typeof response }
  }
  const messages = response.messages
  return {
    keys: Object.keys(response).filter(key =>
      [
        'messages',
        'success',
        'error',
        'runtime',
        'turnNavigation',
        'rangeStart',
        'rangeEnd',
        'hasMoreBefore',
        'beforeCursor',
        'hasMoreAfter',
        'afterCursor',
      ].includes(key)
    ),
    success: typeof response.success === 'boolean' ? response.success : undefined,
    hasError: Boolean(response.error),
    runtime:
      typeof response.runtime === 'string' &&
      ['local', 'kcoder', 'codex', 'claude'].includes(response.runtime)
        ? response.runtime
        : 'unknown',
    hasMessages: 'messages' in response,
    messagesType: Array.isArray(messages) ? 'array' : typeof messages,
    messageCount: Array.isArray(messages) ? messages.length : null,
    turnNavigationCount: Array.isArray(response.turnNavigation)
      ? response.turnNavigation.length
      : null,
    rangeStart: typeof response.rangeStart === 'number' ? response.rangeStart : undefined,
    rangeEnd: typeof response.rangeEnd === 'number' ? response.rangeEnd : undefined,
    hasMoreBefore: response.hasMoreBefore === true,
    hasBeforeCursor: typeof response.beforeCursor === 'string',
    hasMoreAfter: response.hasMoreAfter === true,
    hasAfterCursor: typeof response.afterCursor === 'string',
  }
}

function isRuntimeTaskStreamPayload(
  address: RuntimeTaskAddress,
  payload:
    | ChatStartPayload
    | ChatChunkPayload
    | ChatDonePayload
    | ChatErrorPayload
    | ChatBlockCreatedPayload
    | ChatBlockUpdatedPayload
    | RuntimeGoalEventPayload
    | RuntimeSubagentActivityPayload
): boolean {
  if (typeof payload.taskId !== 'string' || !payload.taskId.trim()) return false
  return (
    (!payload.deviceId || payload.deviceId === address.deviceId) &&
    payload.taskId === address.taskId
  )
}

function runtimeStreamTaskSubtaskIdentity(
  payload:
    | ChatStartPayload
    | ChatChunkPayload
    | ChatDonePayload
    | ChatErrorPayload
    | ChatBlockCreatedPayload
    | ChatBlockUpdatedPayload
    | RuntimeSubagentActivityPayload
): { taskId: string; subtaskId: string } | null {
  const taskId = payload.taskId
  if (typeof taskId !== 'string' || !taskId.trim()) return null

  const subtaskId = payload.subtaskId
  if (typeof subtaskId !== 'string' || !subtaskId.trim()) {
    return null
  }

  return { taskId, subtaskId }
}

function runtimeMessageToWorkbenchMessage(message: NormalizedRuntimeMessage): WorkbenchMessage {
  const peer = isPeerAgentMessage(message)
  const role = peer ? 'system' : message.role.toLowerCase() === 'user' ? 'user' : 'assistant'
  const clientMessageId = message.clientMessageId ?? message.client_message_id ?? undefined
  const subtaskId = runtimeMessageSubtaskId(message)
  const decodedStatus = decodeTurnMessageStatus(message.status)
  const runtimeStatus = decodedStatus.status
  const status: WorkbenchMessage['status'] = runtimeStatus === 'cancelled' ? 'done' : runtimeStatus

  const source =
    role === 'user' && message.source?.source === 'im'
      ? ({ ...message.source, source: 'im' } as MessageSource)
      : undefined
  const createdAt = message.createdAt ?? new Date().toISOString()
  const completedAt = message.completedAt ?? message.completed_at ?? undefined
  const stoppedNotice = message.stoppedNotice ?? message.stopped_notice ?? undefined
  const runtimeMessageIndex =
    typeof message.messageIndex === 'number'
      ? message.messageIndex
      : typeof message.message_index === 'number'
        ? message.message_index
        : undefined
  const messageCreatedAtMs = getBlockTimestamp(createdAt)
  if (role !== 'system') warnInvalidRuntimeTranscriptIdentity(message, role, status, subtaskId)
  const blocks =
    typeof subtaskId === 'string'
      ? normalizeProcessingBlocks(subtaskId, message.blocks, messageCreatedAtMs)
      : []
  const contentTruncated = hasTruncatedRuntimeContent(message)
  return {
    id: role === 'user' && clientMessageId ? clientMessageId : message.id,
    role,
    ...(peer ? { peerAgent: peerAgentMetadata(message) } : {}),
    subtaskId,
    turnId: message.turnId ?? message.turn_id ?? undefined,
    content: role === 'assistant' ? stripCodexUiDirectives(message.content) : message.content,
    contentTruncated: contentTruncated || undefined,
    contentOriginalChars: contentTruncated ? runtimeMessageOriginalChars(message) : undefined,
    runtimeMessageIndex,
    status,
    ...(decodedStatus.status === 'unknown' && { rawStatus: decodedStatus.rawStatus }),
    runtimeStatus,
    // Persisted interruptions may carry a reason. Project the stop like its live event.
    ...(runtimeStatus === 'cancelled' ? {} : {
      error: message.error ?? undefined,
      errorType: message.errorType ?? message.error_type ?? undefined,
      providerFailure: decodeProviderFailure(message.providerFailure ?? message.provider_failure),
    }),
    attemptId: typeof message.attemptId === 'string' ? message.attemptId : undefined,
    continuedByAttemptId:
      typeof message.continuedByAttemptId === 'string' ? message.continuedByAttemptId : undefined,
    continuationAccepted: Boolean(message.continuedByAttemptId) || undefined,
    source,
    attachments: message.attachments,
    runtimeGoalRequest: normalizeRuntimeGoalRequest(message),
    blocks: blocks.length > 0 ? blocks : undefined,
    fileChanges:
      normalizeTurnFileChanges(message.fileChanges ?? message.file_changes) ??
      fileChangesFromBlocks(blocks),
    reviewEvidence: normalizeReviewEvidence(message.reviewEvidence, { turnId: message.turnId ?? message.turn_id ?? undefined, attemptId: message.attemptId ?? undefined }),
    fileChangesCapture: normalizeTurnFileCapture(message.fileChangesCapture, {
      turnId: message.turnId ?? message.turn_id ?? undefined,
      attemptId: message.attemptId ?? undefined,
    }),
    references: normalizeRuntimeReferences(message.references),
    memoryCitations: normalizeRuntimeMemoryCitations(message),
    createdAt,
    completedAt,
    stoppedNotice,
  }
}

function hasTruncatedRuntimeContent(message: NormalizedRuntimeMessage): boolean {
  if (message.contentTruncated !== true && message.content_truncated !== true) return false

  const originalChars = runtimeMessageOriginalChars(message)
  return (
    originalChars !== undefined &&
    originalChars > RUNTIME_MESSAGE_CONTENT_TRUNCATION_THRESHOLD_CHARS &&
    originalChars > runtimeContentCharacterCount(message.content)
  )
}

function runtimeMessageOriginalChars(message: NormalizedRuntimeMessage): number | undefined {
  const originalChars =
    typeof message.contentOriginalChars === 'number'
      ? message.contentOriginalChars
      : typeof message.content_original_chars === 'number'
        ? message.content_original_chars
        : undefined

  return originalChars !== undefined && Number.isFinite(originalChars) && originalChars >= 0
    ? originalChars
    : undefined
}

function runtimeContentCharacterCount(content: string): number {
  return Array.from(content).length
}

function warnAndDropRuntimeStreamEvent(
  event: string,
  address: RuntimeTaskAddress,
  payload: { taskId?: string; deviceId?: string; subtaskId?: string },
  details: Record<string, unknown> = {}
): void {
  console.warn('[KCoder Studio] Dropped runtime stream event without task identity', {
    event,
    address: runtimeAddressDebug(address),
    taskId: payload.taskId,
    deviceId: payload.deviceId,
    subtaskId: payload.subtaskId,
    ...details,
  })
}

function warnAndDropMismatchedRuntimeTerminalEvent(
  event: 'chat:done' | 'chat:error',
  address: RuntimeTaskAddress,
  payload: { taskId?: string; deviceId?: string; subtaskId?: string }
): void {
  console.warn('[KCoder Studio] Dropped mismatched runtime terminal event', {
    event,
    currentRuntimeTask: runtimeAddressDebug(address),
    payloadTaskId: payload.taskId ?? null,
    payloadDeviceId: payload.deviceId ?? null,
    payloadSubtaskId: payload.subtaskId ?? null,
  })
}

function logAcceptedRuntimeTerminalEvent(
  event: 'chat:done' | 'chat:error',
  address: RuntimeTaskAddress,
  payload: { taskId?: string; deviceId?: string; subtaskId?: string },
  details: Record<string, unknown>
): void {
  console.info('[KCoder Studio] Runtime terminal event accepted', {
    event,
    currentRuntimeTask: runtimeAddressDebug(address),
    payloadTaskId: payload.taskId ?? null,
    payloadDeviceId: payload.deviceId ?? null,
    payloadSubtaskId: payload.subtaskId ?? null,
    ...details,
  })
}

function warnAndDropEmptyRuntimeChunk(
  address: RuntimeTaskAddress,
  payload: ChatChunkPayload,
  details: Record<string, unknown> = {}
): void {
  console.warn('[KCoder Studio] Dropped empty runtime stream chunk', {
    event: 'chat:chunk',
    address: runtimeAddressDebug(address),
    taskId: payload.taskId,
    deviceId: payload.deviceId,
    subtaskId: payload.subtaskId,
    hasContent: Boolean(payload.content),
    hasReasoningChunk: Boolean(getReasoningChunk(payload.result)),
    ...details,
  })
}

function normalizeRuntimeGoalRequest(message: NormalizedRuntimeMessage): boolean | undefined {
  return message.runtimeGoalRequest === true || message.runtime_goal_request === true
    ? true
    : undefined
}

function runtimeMessageSubtaskId(message: NormalizedRuntimeMessage): string | undefined {
  const subtaskId = message.subtaskId
  if (typeof subtaskId === 'number') return String(subtaskId)
  return typeof subtaskId === 'string' && subtaskId.trim() ? subtaskId : undefined
}

function warnInvalidRuntimeTranscriptIdentity(
  message: NormalizedRuntimeMessage,
  role: WorkbenchMessage['role'],
  status: WorkbenchMessage['status'],
  subtaskId: string | undefined
): void {
  const hasBlocks = Array.isArray(message.blocks) && message.blocks.length > 0
  const needsSubtaskId = role === 'assistant' && (status === 'streaming' || hasBlocks)
  if (!needsSubtaskId || typeof subtaskId === 'string') return

  console.warn('[KCoder Studio] Runtime transcript message missing valid subtask identity', {
    messageId: message.id,
    role,
    status,
    subtaskId: message.subtaskId,
    blockCount: hasBlocks ? message.blocks?.length : 0,
  })
}

function normalizeRuntimeReferences(
  references: NormalizedRuntimeMessage['references']
): WorkbenchMessage['references'] {
  if (!Array.isArray(references)) return undefined
  const normalized = references.filter(
    reference => reference && typeof reference.path === 'string' && reference.path.trim()
  )
  return normalized.length > 0 ? normalized : undefined
}

function normalizeRuntimeMemoryCitations(
  message: NormalizedRuntimeMessage
): WorkbenchMessage['memoryCitations'] {
  const citations: NonNullable<WorkbenchMessage['memoryCitations']> = []
  const addCitation = (value: unknown) => {
    if (isRecord(value) && Array.isArray(value.entries)) {
      citations.push(value as NonNullable<WorkbenchMessage['memoryCitations']>[number])
    }
  }

  if (Array.isArray(message.memoryCitations)) {
    message.memoryCitations.forEach(addCitation)
  }
  if (Array.isArray(message.memory_citations)) {
    message.memory_citations.forEach(addCitation)
  }
  addCitation(message.memoryCitation)
  addCitation(message.memory_citation)

  return citations.length > 0 ? citations : undefined
}

function isCancelledRuntimeError(payload: ChatErrorPayload): boolean {
  if (decodeProviderFailure(payload.providerFailure)) return false
  const error = payload.error.trim().toLowerCase()
  const type = payload.type?.trim().toLowerCase()
  const cancellationValues = new Set([
    'interrupted',
    'cancelled',
    'canceled',
    'aborted',
    'interrupted by user',
    'cancelled by user',
    'canceled by user',
    'aborted by user',
  ])
  return cancellationValues.has(error) || (typeof type === 'string' && cancellationValues.has(type))
}

function isLegacyReconnectBlockId(subtaskId: string, blockId: unknown): boolean {
  return subtaskId === blockId &&
    /^runtime-reconnecting-.+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(subtaskId)
}

function normalizeChatBlock(subtaskId: string, block: ChatBlock, occurredAtMs?: number): ProcessingBlock | null {
  return normalizeProcessingBlock(subtaskId, block, 0, occurredAtMs)
}

function normalizeToolRenderPayload(block: Record<string, unknown>): unknown {
  const payload = block.renderPayload ?? block.render_payload
  const response = block.requestUserInputResponse ?? block.request_user_input_response
  if (!isRecord(payload) || response === undefined) return payload
  if (payload.kind !== 'request_user_input') return payload
  return {
    ...payload,
    response,
  }
}

function normalizeProcessingBlock(
  subtaskId: string,
  block: unknown,
  index: number,
  fallbackTimestamp?: number
): ProcessingBlock | null {
  if (!isRecord(block)) return null

  const timestamp = getBlockTimestamp(
    block.timestamp ?? block.created_at ?? block.createdAt,
    fallbackTimestamp
  )
  const decodedStatus = decodeWorkbenchBlockStatus(
    typeof block.status === 'string' ? block.status : undefined
  )

  // Drop connection notices from renderers that encoded them as transcript blocks.
  if (
    isLegacyReconnectBlockId(subtaskId, block.id) &&
    (block.type === 'runtime_connection' ||
      (block.type === 'tool' && (block.toolName ?? block.tool_name) === 'runtime_reconnecting'))
  ) {
    return null
  }

  if (block.type === 'tool') {
    // Historical forks have the exact ToolOutput::interrupted placeholder
    // but no live receipt. Only classify this error sentinel for display.
    const output = block.toolOutput ?? block.tool_output
    const interrupted = decodedStatus.status === 'error' &&
      output === 'Tool call was interrupted by the user.' &&
      !block.toolOutputTruncated && !block.tool_output_truncated
    const generatedLineProgress = isActiveToolCallStatus(decodedStatus.status)
      ? normalizeGeneratedLineProgress(block.generatedLineProgress)
      : undefined
    const id =
      typeof block.id === 'string'
        ? block.id
        : typeof block.tool_use_id === 'string'
          ? block.tool_use_id
          : typeof block.toolUseId === 'string'
            ? block.toolUseId
            : null
    if (!id) return warnAndDropRuntimeTranscriptBlock(subtaskId, block, index)
    return {
      id,
      subtaskId,
      type: 'tool',
      ...(generatedLineProgress ? { generatedLineProgress } : {}),
      toolName:
        typeof block.toolName === 'string'
          ? block.toolName
          : typeof block.tool_name === 'string'
            ? block.tool_name
            : 'unknown',
      toolInput: isRecord(block.toolInput)
        ? block.toolInput
        : isRecord(block.tool_input)
          ? block.tool_input
          : undefined,
      toolOutput: output,
      displayText: normalizeToolDisplayText(block.displayText),
      webSources: normalizeWebSources(block.webSources, { toolCallId: id }),
      toolOutputTruncated:
        typeof block.toolOutputTruncated === 'boolean'
          ? block.toolOutputTruncated
          : typeof block.tool_output_truncated === 'boolean'
            ? block.tool_output_truncated
            : undefined,
      toolOutputOriginalBytes:
        typeof block.toolOutputOriginalBytes === 'number'
          ? block.toolOutputOriginalBytes
          : typeof block.tool_output_original_bytes === 'number'
            ? block.tool_output_original_bytes
            : undefined,
      renderPayload: normalizeToolRenderPayload(block),
      ...(interrupted ? { status: 'unknown' as const, rawStatus: 'interrupted' } : decodedStatus),
      createdAt: timestamp,
      completedAt: getOptionalBlockTimestamp(block.completedAt ?? block.completed_at),
    }
  }

  if (block.type === 'image_generation_call') {
    const id = typeof block.id === 'string' ? block.id : null
    if (!id) return warnAndDropRuntimeTranscriptBlock(subtaskId, block, index)
    return {
      id,
      subtaskId,
      type: 'tool',
      toolName: 'image_generation',
      renderPayload: {
        kind: 'image_generation',
        ...(typeof block.result === 'string' && { imageBase64: block.result }),
        ...(typeof block.revised_prompt === 'string' && { revisedPrompt: block.revised_prompt }),
        ...(typeof block.saved_path === 'string' && { savedPath: block.saved_path }),
      },
      ...decodedStatus,
      createdAt: timestamp,
    }
  }

  if (block.type === 'thinking') {
    const id = typeof block.id === 'string' ? block.id : null
    if (!id) return warnAndDropRuntimeTranscriptBlock(subtaskId, block, index)
    return {
      id,
      subtaskId,
      type: 'thinking',
      content: typeof block.content === 'string' ? block.content : '',
      contentTruncated:
        typeof block.contentTruncated === 'boolean'
          ? block.contentTruncated
          : typeof block.content_truncated === 'boolean'
            ? block.content_truncated
            : undefined,
      contentOriginalChars:
        typeof block.contentOriginalChars === 'number'
          ? block.contentOriginalChars
          : typeof block.content_original_chars === 'number'
            ? block.content_original_chars
            : undefined,
      ...decodedStatus,
      createdAt: timestamp,
      completedAt: getOptionalBlockTimestamp(block.completedAt ?? block.completed_at),
    }
  }

  if (block.type === 'text') {
    const id = typeof block.id === 'string' ? block.id : null
    if (!id) return warnAndDropRuntimeTranscriptBlock(subtaskId, block, index)
    const content =
      typeof block.content === 'string'
        ? block.content
        : typeof block.text === 'string'
          ? block.text
          : ''
    return {
      id,
      subtaskId,
      type: 'text',
      content,
      contentTruncated:
        typeof block.contentTruncated === 'boolean'
          ? block.contentTruncated
          : typeof block.content_truncated === 'boolean'
            ? block.content_truncated
            : undefined,
      contentOriginalChars:
        typeof block.contentOriginalChars === 'number'
          ? block.contentOriginalChars
          : typeof block.content_original_chars === 'number'
            ? block.content_original_chars
            : undefined,
      ...decodedStatus,
      createdAt: timestamp,
    }
  }

  if (block.type === 'plan') {
    const id = typeof block.id === 'string' ? block.id : null
    if (!id) return warnAndDropRuntimeTranscriptBlock(subtaskId, block, index)
    const content =
      typeof block.content === 'string'
        ? block.content
        : typeof block.text === 'string'
          ? block.text
          : ''
    return {
      id,
      subtaskId,
      type: 'plan',
      content,
      contentTruncated:
        typeof block.contentTruncated === 'boolean'
          ? block.contentTruncated
          : typeof block.content_truncated === 'boolean'
            ? block.content_truncated
            : undefined,
      contentOriginalChars:
        typeof block.contentOriginalChars === 'number'
          ? block.contentOriginalChars
          : typeof block.content_original_chars === 'number'
            ? block.content_original_chars
            : undefined,
      ...decodedStatus,
      createdAt: timestamp,
    }
  }

  if (block.type === 'file_changes') {
    const fileChanges = normalizeTurnFileChanges(block.fileChanges ?? block.file_changes)
    if (!fileChanges) return null
    const id = typeof block.id === 'string' ? block.id : null
    if (!id) return warnAndDropRuntimeTranscriptBlock(subtaskId, block, index)
    return {
      id,
      subtaskId,
      type: 'file_changes',
      fileChanges,
      ...decodedStatus,
      createdAt: timestamp,
    }
  }

  console.warn('[KCoder Studio] Dropped runtime block with unsupported type', {
    subtaskId,
    index,
    blockType: block.type,
    blockId: block.id,
    blockKeys: Object.keys(block).sort(),
  })
  return null
}

function warnAndDropRuntimeTranscriptBlock(
  subtaskId: string,
  block: Record<string, unknown>,
  index: number
): null {
  console.warn('[KCoder Studio] Dropped runtime transcript block without block identity', {
    subtaskId,
    index,
    blockType: block.type,
    blockId: block.id,
    toolUseId: block.tool_use_id,
  })
  return null
}

function normalizeProcessingBlocks(
  subtaskId: string,
  blocks?: unknown[],
  fallbackTimestamp?: number
): ProcessingBlock[] {
  if (!blocks) return []

  return blocks.flatMap((block, index) => {
    const normalized = normalizeProcessingBlock(subtaskId, block, index, fallbackTimestamp)
    return normalized ? [normalized] : []
  })
}

function getResultBlocks(subtaskId: string, result: unknown): ProcessingBlock[] | undefined {
  if (!isRecord(result) || !Array.isArray(result.blocks)) return undefined
  const blocks = normalizeProcessingBlocks(subtaskId, result.blocks)
  return blocks.length > 0 ? blocks : undefined
}

function fileChangesFromBlocks(
  blocks: ProcessingBlock[] | undefined
): TurnFileChangesSummary | undefined {
  return mergeTurnFileChanges(
    (blocks ?? []).flatMap(block => (block.type === 'file_changes' ? [block.fileChanges] : []))
  )
}

function rememberStreamedFileChanges(
  summaries: Map<string, Map<string, TurnFileChangesSummary>>,
  subtaskId: string,
  blockId: string,
  fileChanges: TurnFileChangesSummary
) {
  let blocks = summaries.get(subtaskId)
  if (!blocks) {
    blocks = new Map()
    summaries.set(subtaskId, blocks)
  }
  blocks.set(blockId, fileChanges)
}

function doneContent(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  if (typeof result.value !== 'string') return undefined
  const content = stripCodexUiDirectives(result.value)
  return content.length > 0 ? content : undefined
}

function getReasoningChunk(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  return typeof result.reasoningChunk === 'string' ? result.reasoningChunk : undefined
}

function getBlockTimestamp(value: unknown, fallbackTimestamp = Date.now()): number {
  if (typeof value === 'string' && value.trim()) {
    const numericValue = Number(value)
    if (Number.isFinite(numericValue)) {
      return getBlockTimestamp(numericValue, fallbackTimestamp)
    }

    const parsed = new Date(value).getTime()
    return Number.isFinite(parsed) ? parsed : fallbackTimestamp
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) return fallbackTimestamp

  if (value > 1_000_000_000_000) return value
  if (value > 1_000_000_000) return value * 1000
  return fallbackTimestamp
}

function getOptionalBlockTimestamp(value: unknown): number | undefined {
  const timestamp = getBlockTimestamp(value, Number.NaN)
  return Number.isFinite(timestamp) ? timestamp : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

type RuntimeDebugWindow = Window & { __KCODER_STUDIO_RUNTIME_DEBUG__?: boolean }

function isRuntimeWorkDebugEnabled(): boolean {
  return (
    ((window as RuntimeDebugWindow).__KCODER_STUDIO_RUNTIME_DEBUG__ ?? false) ||
    import.meta.env.VITE_KCODER_STUDIO_RUNTIME_DEBUG === '1'
  )
}

function debugRuntimeStreamEvent(
  label: string,
  address: RuntimeTaskAddress,
  payload: { taskId?: string; deviceId?: string; subtaskId?: string },
  matched: boolean,
  details: Record<string, unknown> = {}
) {
  if (!isRuntimeWorkDebugEnabled()) return
  console.debug(`[KCoder Studio runtime] ${label}`, {
    matched,
    currentRuntimeTask: runtimeAddressDebug(address),
    payloadDeviceId: payload.deviceId ?? null,
    payloadTaskId: payload.taskId ?? null,
    payloadSubtaskId: payload.subtaskId ?? null,
    ...details,
  })
}
