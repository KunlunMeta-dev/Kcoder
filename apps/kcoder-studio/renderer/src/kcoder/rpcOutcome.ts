import { GatewayRpcError } from './gatewayRpc'

/** Transport failure is ambiguous; an explicit remote error is handled by its domain. */
export function isUnconfirmedRpcFailure(error: unknown): boolean {
  return error instanceof GatewayRpcError && error.code === -1 && error.reason !== 'remote'
}

/** Preparation failed before an input could be submitted to the runtime. */
export class RuntimeInputRejectedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'RuntimeInputRejectedError'
  }
}

export function isRuntimeInputRejected(error: unknown): boolean {
  return (
    error instanceof RuntimeInputRejectedError ||
    (error instanceof GatewayRpcError &&
      error.reason === 'remote' &&
      [-32700, -32600, -32601, -32602].includes(error.code))
  )
}

/** The Gateway rejected this submission before handing it to Native. */
export function isChannelTurnBusy(error: unknown): boolean {
  if (!(error instanceof GatewayRpcError) || error.reason !== 'remote' || error.code !== -32044 ||
      !error.data || typeof error.data !== 'object' || !('gatewaySharedThreadsV1' in error.data)) return false
  const detail = error.data.gatewaySharedThreadsV1
  return !!detail && typeof detail === 'object' &&
    'kind' in detail && detail.kind === 'turn_busy' && 'owner' in detail && detail.owner === 'channel'
}
