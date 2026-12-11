import i18n from '@/i18n'
import { GatewayRpcError } from './gatewayRpc'
import { isUnconfirmedRpcFailure } from './rpcOutcome'
import type { GatewayClient } from './gatewayRuntimeTypes'

export class ThreadCreationUnknownError extends Error {
  constructor(cause: unknown) {
    super(i18n.t('workbench.thread_creation_unknown'), { cause })
    this.name = 'ThreadCreationUnknownError'
  }
}

async function connectReceiptReader(recoverClient: () => Promise<GatewayClient>) {
  try {
    return await recoverClient()
  } catch (error) {
    if (!(error instanceof GatewayRpcError) || error.code !== -1 || error.reason !== 'connection')
      throw error
    // Initialization can finish just after the first connection's deadline.
    // Re-enter the caller's scope checks once; never replay task creation.
    return recoverClient()
  }
}
/** Settle creation on the selected host before any metadata or turn write. Never replay start. */
export async function startThreadWithReceipt(
  client: GatewayClient,
  params: Record<string, unknown>,
  recoverClient: () => Promise<GatewayClient>,
  method: 'thread/start' | 'thread/fork' = 'thread/start'
): Promise<{ client: GatewayClient; result: { thread?: { id?: string } } }> {
  let acknowledgedThread: string | undefined
  try {
    const result = await client.request<{ thread?: { id?: string } }>(method, params)
    if (!result.thread?.id?.trim()) throw new GatewayRpcError('Invalid thread creation reply', -1, undefined, 'runtime-session', 'invalid-response')
    acknowledgedThread = result.thread.id
    // First creation can select the persistent Native host and retire the old
    // transport. This read crosses that handoff before we send another write.
    const { receipt } = await client.request<{ receipt?: {
      threadId?: unknown; status?: unknown; thread?: { id?: unknown }
    } | null }>('thread/creation/read', { clientRequestId: params.clientRequestId })
    if (receipt?.status !== 'ready' || receipt.threadId !== acknowledgedThread ||
        receipt.thread?.id !== acknowledgedThread)
      throw new GatewayRpcError('Thread creation receipt is unconfirmed', -1, undefined, 'runtime-session', 'invalid-response')
    return { client, result }
  } catch (error) {
    if (!isUnconfirmedRpcFailure(error)) throw error
    let recovered: GatewayClient | undefined
    try {
      recovered = await connectReceiptReader(recoverClient)
      if (!recovered.supportsExperimental?.(method === 'thread/fork' ? 'threadForkReceiptsV1' : 'threadCreationReceiptsV1')) throw error
      const { receipt } = await recovered.request<{ receipt?: {
        threadId?: unknown; status?: unknown; thread?: { id?: unknown }
      } | null }>('thread/creation/read', { clientRequestId: params.clientRequestId })
      if (receipt?.status !== 'ready' || typeof receipt.threadId !== 'string' || !receipt.threadId.trim() ||
          receipt.thread?.id !== receipt.threadId ||
          (acknowledgedThread !== undefined && receipt.threadId !== acknowledgedThread)) throw error
      const result = await recovered.request<{ thread?: { id?: string } }>('thread/resume', { threadId: receipt.threadId })
      if (result.thread?.id !== receipt.threadId) throw error
      return { client: recovered, result }
    } catch (queryError) {
      recovered?.close()
      throw new ThreadCreationUnknownError(queryError)
    }
  }
}
