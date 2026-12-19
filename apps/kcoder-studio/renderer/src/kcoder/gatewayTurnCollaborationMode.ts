import i18n from '@/i18n'
import type { CollaborationMode } from '../../../shared/generated/contracts'
import { isContract } from '../../../shared/generated/validator.mjs'
import type { GatewayClient } from './gatewayRuntimeTypes'
import { RuntimeInputRejectedError } from './rpcOutcome'

export const TURN_COLLABORATION_MODE_CAPABILITY = 'turnCollaborationModeV1'

export function turnCollaborationModeParams(
  mode: unknown,
  client: Pick<GatewayClient, 'supportsExperimental'>,
  params: Record<string, unknown>
): { collaborationMode?: CollaborationMode } {
  if (mode == null) return {}
  if (!isContract('CollaborationMode', mode)) {
    throw new RuntimeInputRejectedError(i18n.t('workbench.plan_mode_invalid'))
  }
  if (mode === 'plan' && params.computerUse != null) {
    throw new RuntimeInputRejectedError(i18n.t('workbench.plan_mode_computer_use_unavailable'))
  }
  if (mode === 'plan' && params.turnMode != null && params.turnMode !== 'standard') {
    throw new RuntimeInputRejectedError(i18n.t('workbench.plan_mode_execution_conflict'))
  }
  if (client.supportsExperimental?.(TURN_COLLABORATION_MODE_CAPABILITY) === true) {
    return { collaborationMode: mode as CollaborationMode }
  }
  if (mode === 'plan') {
    throw new RuntimeInputRejectedError(i18n.t('workbench.plan_mode_unsupported'))
  }
  return {}
}
