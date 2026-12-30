import { GatewayRpcError } from '@/kcoder/gatewayRpc'

const reasonKeys = new Map([
  ['GROUP_CHAT_MODEL_CREDENTIAL_UNAVAILABLE', 'modelError.credentials'],
  ['GROUP_CHAT_MODEL_TOOLS_UNAVAILABLE', 'modelError.tools'],
  ['GROUP_CHAT_MODEL_TEXT_UNAVAILABLE', 'modelError.text'],
  ['GROUP_CHAT_MODEL_CONTEXT_LIMIT_UNAVAILABLE', 'modelError.context'],
  ['GROUP_CHAT_MODEL_OUTPUT_RESERVATION_UNAVAILABLE', 'modelError.output'],
  ['GROUP_CHAT_MODEL_TRAINING_MODE', 'modelError.trainingMode'],
  ['GROUP_CHAT_MODEL_TRANSPORT_UNAVAILABLE', 'modelError.transport'],
  ['GROUP_CHAT_MODEL_PRIVATE_REQUEST_UNAVAILABLE', 'modelError.transport'],
  ['GROUP_CHAT_MODEL_OVERRIDE_FORMAT_UNSUPPORTED', 'modelError.extraBody'],
  ['GROUP_CHAT_MODEL_OUTPUT_OVERRIDE_MUST_BE_NULL', 'modelError.extraBody'],
  ['GROUP_CHAT_MODEL_TEMPLATE_OVERRIDE_UNSUPPORTED', 'modelError.extraBody'],
  ['GROUP_CHAT_MODEL_OVERRIDE_FIELD_UNSUPPORTED', 'modelError.extraBody'],
  ['GROUP_CHAT_MODEL_CANONICAL_NULL_LIMIT_MISSING', 'modelError.extraBody'],
])

export function groupModelErrorKey(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.message !== 'GROUP_CHAT_MODEL_UNAVAILABLE') return

  const data = error instanceof GatewayRpcError ? error.data : undefined
  const reason = data && typeof data === 'object' && 'reason' in data ? data.reason : undefined
  return (typeof reason === 'string' ? reasonKeys.get(reason) : undefined) ?? 'charterModelUnavailable'
}
