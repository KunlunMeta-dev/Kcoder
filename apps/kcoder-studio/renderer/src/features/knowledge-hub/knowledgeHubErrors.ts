import type { TFunction } from 'i18next'
import type { KnowledgeHubError } from '@/kcoder/knowledgeHubApi'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { KNOWLEDGE_HUB_ERROR_CODE } from '../../../../shared/knowledgeHubMethods.mjs'
import {
  knowledgeHubErrorFromData,
  knowledgeHubFailureKindOf,
  knowledgeHubFailureMessage,
  type KnowledgeHubFailure,
} from '../../../../shared/knowledgeHubLogic'

export {
  knowledgeHubFailureDetails,
  knowledgeHubStoredFailure,
  type KnowledgeHubFailure,
  type KnowledgeHubFailureKind,
} from '../../../../shared/knowledgeHubLogic'

/** The structured `error.data.knowledgeHubError`, or null for transport and local failures. */
export function knowledgeHubErrorOf(error: unknown): KnowledgeHubError | null {
  if (!(error instanceof GatewayRpcError) || error.code !== KNOWLEDGE_HUB_ERROR_CODE) return null
  return knowledgeHubErrorFromData(error.data)
}

export function classifyKnowledgeHubFailure(cause: unknown): KnowledgeHubFailure {
  const message = (cause instanceof Error ? cause.message : String(cause)).slice(0, 2000)
  const kind = (cause as { kind?: string } | null)?.kind
  if (kind === 'knowledgeHubUnsupported') return { kind: 'unsupported', error: null, message }
  if (kind === 'knowledgeHubChatUnsupported') return { kind: 'chatUnsupported', error: null, message }
  if (kind === 'knowledgeHubWriteUnsupported') return { kind: 'writeUnsupported', error: null, message }
  if (kind === 'knowledgeHubScopeChanged') return { kind: 'scopeChanged', error: null, message }
  const error = knowledgeHubErrorOf(cause)
  if (error) return { kind: knowledgeHubFailureKindOf(error), error, message: error.message || message }
  if (cause instanceof GatewayRpcError && cause.reason === 'timeout')
    return { kind: 'timeout', error: null, message }
  if (cause instanceof GatewayRpcError && cause.code === -32601)
    return { kind: 'unsupported', error: null, message }
  return { kind: 'unknown', error: null, message }
}

/** One localized sentence for a failure; `target` names the runtime target for network errors. */
export function knowledgeHubFailureText(
  t: TFunction,
  failure: KnowledgeHubFailure,
  context: { target?: string } = {}
): string {
  if (failure.kind === 'unreachable' && failure.error?.reason === 'dnsFailed')
    return t('knowledgeHub:errors.dnsFailed', { target: context.target ?? '' })
  const { key, params } = knowledgeHubFailureMessage(failure, context)
  return t(`knowledgeHub:${key}`, params)
}
