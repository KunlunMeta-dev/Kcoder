import { GROUP_CHAT_CALL_PROCESS_CAPABILITY } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { CallStarted } from '../../../../shared/generated/contracts'

export interface GroupProcessConnection {
  client: GatewayClient
  roomId: string
  ready: boolean
}

export function canReadGroupProcess(client: GatewayClient | null): client is GatewayClient {
  return client?.supportsExperimental?.(GROUP_CHAT_CALL_PROCESS_CAPABILITY) === true
}

export function hasVisibleCallProcess(call: CallStarted): boolean {
  return [
    'proposal', 'review', 'speak', 'list_decisions', 'draft', 'audit', 'arbitrate', 'consult_answer',
  ].includes(call.purpose.type)
}
