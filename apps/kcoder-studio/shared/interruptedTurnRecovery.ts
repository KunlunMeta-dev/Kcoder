import { isThreadInterruptedTurnRecoveryV1 } from './generated/contractGuards.mjs'
import type { ThreadInterruptedTurnRecoveryV1 } from './generated/contracts'

export type InterruptedTurnRecoveryV1 = ThreadInterruptedTurnRecoveryV1

export function parseInterruptedTurnRecovery(value: unknown): InterruptedTurnRecoveryV1 | undefined {
  if (!isThreadInterruptedTurnRecoveryV1(value) || !value.turnId.trim() || !value.attemptId.trim())
    return undefined
  const { turnId, attemptId, reason } = value
  return { turnId, attemptId, reason }
}

/** One new message identity per original attempt, scoped by the receiving thread. */
export function interruptedTurnRecoveryClientMessageId(recovery: InterruptedTurnRecoveryV1): string {
  return `interrupted-recovery:${recovery.attemptId}`
}
