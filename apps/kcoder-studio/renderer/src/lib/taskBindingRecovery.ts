import { isAutomaticPeerTurn } from '../../../shared/peerTurnFailure'
import type { WorkbenchMessage } from '@/types/workbench'

const beforeModel = /^TASK_CAPABILITY_SCOPE_INITIAL_BINDING_UNAVAILABLE:TASK_CAPABILITY_SCOPE_(?:BINDING|RUNTIME)_CAPACITY$/

// Legacy hosts have no provider checkpoint for a failure at the binding
// boundary. Only the original, adjacent, unabridged local submission can be
// offered as an explicit new request. Never infer input from an older turn.
export function taskBindingRetryInput(
  messages: readonly WorkbenchMessage[],
  failedIndex: number
): WorkbenchMessage | undefined {
  const failure = messages[failedIndex]
  const input = messages[failedIndex - 1]
  if (!failure || failedIndex !== messages.length - 1 ||
      failure.role !== 'assistant' || failure.status !== 'failed' ||
      !failure.turnId || !/^turn-\d+$/.test(failure.turnId) ||
      (failure.attemptId && failure.attemptId !== failure.turnId) ||
      failure.providerFailure || failure.continuationAccepted || failure.continuedByAttemptId ||
      failure.retriedByMessageId || failure.peerAgent !== undefined || isAutomaticPeerTurn(failure) ||
      !beforeModel.test(failure.error?.trim() ?? '') ||
      (failure.content.trim() && failure.content.trim() !== failure.error?.trim()) ||
      failure.blocks?.some(block => block.type === 'tool') ||
      input?.role !== 'user' || input.status !== 'done' || input.turnId !== failure.turnId ||
      (input.taskId && failure.taskId && input.taskId !== failure.taskId) ||
      input.peerAgent !== undefined || isAutomaticPeerTurn(input) || input.source?.source === 'im' ||
      input.runtimeGuidance || input.runtimeGoalRequest || input.contentTruncated ||
      input.codeComments?.length || input.attachments?.length || !input.content.trim()) {
    return undefined
  }
  return input
}

export function isBindingCapacityError(error?: string) {
  return !!error && /\bTASK_CAPABILITY_SCOPE_(?:BINDING|RUNTIME)_CAPACITY\b/.test(error)
}
