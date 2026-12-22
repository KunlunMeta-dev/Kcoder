export interface ReceiptClient {
  request<T>(method: string, params: Record<string, unknown>): Promise<T>
  supportsExperimental?(capability: string): boolean
}
export interface TurnStartResult { turn?: { id?: string; status?: string; attemptId?: string } }

/** A known admission can name its original turn even if its execution result is unknown. */
export async function observeTurnReceipt(client: ReceiptClient, params: Record<string, unknown>): Promise<TurnStartResult> {
  const retryOperationId = typeof params.retryOperationId === 'string' ? params.retryOperationId : undefined
  const clientMessageId = typeof params.clientMessageId === 'string' ? params.clientMessageId : undefined
  if ((!retryOperationId && !clientMessageId) || !client.supportsExperimental?.('turnReceiptsV1'))
    throw new Error('Turn receipt capability or request identity is unavailable')
  const response = await client.request<{ receipt?: { threadId?: unknown; turnId?: unknown; status?: unknown; attemptId?: unknown } | null }>(
    'turn/receipt/read', { threadId: params.threadId, ...(retryOperationId ? { retryOperationId } : { clientMessageId }) }
  )
  const receipt = response.receipt
  if (!receipt || receipt.threadId !== params.threadId || typeof receipt.turnId !== 'string' || !receipt.turnId.trim() ||
    (typeof params.retryFromAttemptId === 'string' && (typeof receipt.attemptId !== 'string' || !receipt.attemptId.trim())) ||
    (typeof params.retryFromTurnId === 'string' && receipt.turnId !== params.retryFromTurnId) ||
    typeof receipt.status !== 'string' || !['running', 'completed', 'failed', 'interrupted', 'unknown'].includes(receipt.status))
    throw new Error('Turn acceptance remains unknown')
  return { turn: { id: receipt.turnId, status: receipt.status,
    ...(typeof receipt.attemptId === 'string' ? { attemptId: receipt.attemptId } : {}) } }
}

/** Recover a usable start receipt; do not advance callers on an unknown result. */
export async function readTurnReceipt(client: ReceiptClient, params: Record<string, unknown>): Promise<TurnStartResult> {
  const result = await observeTurnReceipt(client, params)
  if (result.turn?.status === 'unknown') throw new Error('Turn acceptance remains unknown')
  return result
}

/**
 * Re-activation of an evicted resident thread (`threadResidencyV1`). Its typed
 * rejection is definitive and precedes admission, so the same request may be
 * sent once more on the same connection after `reactivate`.
 */
export interface TurnStartResidency<C> {
  notResident(error: unknown): boolean
  reactivate(client: C): Promise<void>
}

/**
 * Desktop and Mobile share the same acceptance recovery. An ambiguous outcome
 * is reconciled through the receipt and never resent; only a definitive
 * not-resident rejection is resent, once, with the same stable identity.
 */
export async function startTurnWithReceipt<C extends ReceiptClient>(
  client: C,
  params: Record<string, unknown>,
  recoverClient: () => Promise<C>,
  errors: { invalidReply(): Error; ambiguous(error: unknown): boolean; unknownOutcome(cause: unknown): Error },
  residency?: TurnStartResidency<C>
): Promise<{ client: C; result: TurnStartResult; recovered: boolean }> {
  const attempt = async (): Promise<{ client: C; result: TurnStartResult; recovered: boolean }> => {
    try {
      const result = await client.request<TurnStartResult>('turn/start', params)
      if (typeof result?.turn?.id !== 'string' || !result.turn.id.trim() ||
        (typeof params.retryFromTurnId === 'string' && result.turn.id !== params.retryFromTurnId) ||
        (typeof params.retryFromAttemptId === 'string' && (typeof result.turn.attemptId !== 'string' || !result.turn.attemptId.trim()))) throw errors.invalidReply()
      return { client, result, recovered: false }
    } catch (error) {
      if (!errors.ambiguous(error)) throw error
      try {
        if (typeof params.retryOperationId !== 'string' && typeof params.clientMessageId !== 'string') throw error
        const current = await recoverClient()
        return { client: current, result: await readTurnReceipt(current, params), recovered: true }
      } catch (queryError) {
        throw errors.unknownOutcome(queryError)
      }
    }
  }
  try {
    return await attempt()
  } catch (error) {
    if (!residency?.notResident(error)) throw error
    // A failed re-activation leaves the turn definitively not accepted.
    await residency.reactivate(client)
    return attempt()
  }
}
