import { decodeProviderFailure } from '@wegent/chat-core'
import { isRequestBodyTooLarge } from '../../../shared/providerFailure'
import { isRepeatedToolCallStop } from '../../../shared/failureRecoveryFacts'
import { isBindingCapacityError } from './taskBindingRecovery'

export type ChatErrorType =
  | 'authentication_error'
  | 'context_length_exceeded'
  | 'quota_exceeded'
  | 'rate_limit'
  | 'payload_too_large'
  | 'network_error'
  | 'doom_loop'
  | 'timeout_error'
  | 'llm_error'
  | 'llm_unsupported'
  | 'invalid_parameter'
  | 'forbidden'
  | 'container_oom'
  | 'container_error'
  | 'content_filter'
  | 'provider_error'
  | 'model_or_route'
  | 'image_unreadable'
  | 'image_too_large'
  | 'model_protocol_error'
  | 'invalid_role'
  | 'permission_denied'
  | 'local_runtime_error'
  | 'generic_error'

export interface ParsedChatError {
  type: ChatErrorType
  titleKey: string
  descriptionKey: string
}

const BACKEND_TYPE_MAP: Record<string, ChatErrorType> = {
  authentication_error: 'authentication_error',
  invalid_api_key: 'authentication_error',
  invalid_authentication: 'authentication_error',
  context_length_exceeded: 'context_length_exceeded',
  quota_exceeded: 'quota_exceeded',
  rate_limit: 'rate_limit',
  llm_error: 'llm_error',
  model_unavailable: 'llm_error',
  container_oom: 'container_oom',
  container_error: 'container_error',
  network_error: 'network_error',
  doom_loop: 'doom_loop',
  timeout_error: 'timeout_error',
  llm_unsupported: 'llm_unsupported',
  forbidden: 'forbidden',
  payload_too_large: 'payload_too_large',
  request_too_large: 'payload_too_large',
  invalid_parameter: 'invalid_parameter',
  content_filter: 'content_filter',
  provider_error: 'provider_error',
  image_unreadable: 'image_unreadable',
  image_too_large: 'image_too_large',
  model_protocol_error: 'model_protocol_error',
  invalid_role: 'invalid_role',
  permission_denied: 'permission_denied',
  local_runtime_error: 'local_runtime_error',
  generic_error: 'generic_error',
}

const QUOTA_EXHAUSTION_PATTERNS = [
  'quota exceeded',
  'quota_exceeded',
  'insufficient_quota',
  'insufficient credit',
  'credit balance is too low',
  'payment required',
  'insufficient funds',
  'exceeded your current quota',
  '余额不足',
  '额度耗尽',
]

const CLASSIFICATION_RULES: Array<[ChatErrorType, Array<string | RegExp>]> = [
  // Compatibility for older app-servers without structured runtime failures.
  ['local_runtime_error', ['planstore requires secure handle-relative directory i/o']],
  [
    'context_length_exceeded',
    [
      'prompt is too long',
      'context_length_exceeded',
      'context request blocked before sending:',
      'context length exceeded',
      'maximum context length',
      'max_tokens',
      'token limit exceeded',
      'tokens exceeds the model',
      'input is too long',
      'request too large',
      'maximum number of tokens',
    ],
  ],
  [
    'content_filter',
    [
      'data_inspection_failed',
      'inappropriate content',
      'content filter',
      'content management',
      'content_policy',
      'contentfilter',
      'risky content',
      'content_filtering_policy',
      'responsibleaipolicy',
      'resp_safety_modify_answer',
    ],
  ],
  [
    'image_unreadable',
    [
      'invalid image data',
      'invalid image dimensions',
      'invalid image or image exceeds',
      'cannot read image dimensions',
      'image mime type does not match',
      'image decoder cannot enforce',
    ],
  ],
  [
    'image_too_large',
    ['image exceeds', 'image too large', 'image size exceeds', 'image file is too large', 'image dimensions are too large'],
  ],
  ['invalid_role', ['invalid role']],
  [
    'model_protocol_error',
    [
      'invalid model id',
      'only claude',
      'only thudm',
      'only moonshot',
      'anthropic protocol',
      'anthropic 协议',
      '不支持 anthropic',
    ],
  ],
  ['container_oom', ['out of memory', /\boom\b/, 'oom killed', 'memory allocation']],
  [
    'container_error',
    [
      'container',
      'executor',
      'docker',
      'disappeared unexpectedly',
      'no ports mapped',
      'crashed unexpectedly',
      'exit code',
      'device disconnected',
      'not logged in',
    ],
  ],
  [
    'authentication_error',
    [
      'invalid_api_key',
      'authentication_error',
      'invalid api key',
      'incorrect api key',
      'unauthorized',
    ],
  ],
  ['quota_exceeded', QUOTA_EXHAUSTION_PATTERNS],
  ['rate_limit', ['rate limit', 'rate_limit', 'too many requests', 'throttl']],
  ['permission_denied', ['permission_denied', 'permission denied', 'permission_error']],
  ['forbidden', ['forbidden', 'not allowed', 'unauthorized', '403']],
  ['provider_error', ['error from provider', 'upstream error']],
  [
    'llm_unsupported',
    ['multi-modal', 'multimodal', 'do not support', 'does not support', 'not support image'],
  ],
  [
    'llm_error',
    [
      'model not found',
      'model unavailable',
      'model_not_found',
      'model error',
      'overloaded',
      'llm request failed',
      'llm api error',
      'llm call failed',
      'llm service error',
    ],
  ],
  ['invalid_parameter', ['invalid parameter', 'invalid_parameter']],
  ['payload_too_large', ['request_too_large', 'payload too large']],
  ['timeout_error', ['timeout', 'timed out', '504 gateway', '502 bad gateway', '超时']],
  [
    'network_error',
    [
      'network',
      'failed to fetch',
      /\bfetch (?:failed|error)\b/,
      /\bfetcherror\b/,
      'connection refused',
      'connection reset',
      'connection error',
      'not connected',
      'websocket',
      'peer closed connection',
      'upstream connection interrupted',
    ],
  ],
]

export function parseChatError(error: string, backendType?: string | null, providerFailure?: unknown): ParsedChatError {
  if (isBindingCapacityError(error)) {
    return {
      type: 'local_runtime_error',
      titleKey: 'assistant_error.types.task_binding_capacity.title',
      descriptionKey: 'assistant_error.types.task_binding_capacity.description',
    }
  }
  const facts = decodeProviderFailure(providerFailure)
  if (facts) {
    const type = isRequestBodyTooLarge(facts) ? 'payload_too_large' : facts.category
    return { type, titleKey: `assistant_error.types.${type}.title`, descriptionKey: `assistant_error.types.${type}.description` }
  }
  if (/\bTASK_CAPABILITY_SCOPE_INITIAL_BINDING_UNAVAILABLE:TASK_CAPABILITY_SCOPE_BIND_BOUNDARY:TASK_CAPABILITY_SCOPE_NATIVE_RESOURCE_BOUNDARY_BUSY\b/.test(error)) {
    return {
      type: 'local_runtime_error',
      titleKey: 'assistant_error.types.shared_mcp_busy.title',
      descriptionKey: 'assistant_error.types.shared_mcp_busy.description',
    }
  }
  // HTTP status takes precedence over broad provider wording and stale UI labels.
  // Match status syntax, not incidental digits in request IDs or model names.
  const status = error.match(
    /(?:^\s*|\bstatus(?:_code| code)?["']?\s*[:=]\s*|\bHTTP(?:\/[\d.]+)?\s+|\bAPI(?:\s+Error)?\s*[:(]\s*)(401|403|413|429)\b/i
  )?.[1]
  const backend = normalizeBackendType(backendType)
  const structured = normalizeBackendType(extractStructuredErrorType(error))
  const statusType: ChatErrorType | undefined =
    status === '401'
      ? 'authentication_error'
      : status === '403'
        ? 'forbidden'
        : status === '413'
          ? 'payload_too_large'
        : status === '429'
          ? backend === 'quota_exceeded' ||
            structured === 'quota_exceeded' ||
            QUOTA_EXHAUSTION_PATTERNS.some(pattern => error.toLowerCase().includes(pattern))
            ? 'quota_exceeded'
            : 'rate_limit'
          : undefined
  const type = isRepeatedToolCallStop(error)
    ? 'doom_loop'
    : statusType ?? backend ?? structured ?? classifyByMessage(error)

  return {
    type,
    titleKey: `assistant_error.types.${type}.title`,
    descriptionKey: `assistant_error.types.${type}.description`,
  }
}

function normalizeBackendType(type?: string | null): ChatErrorType | undefined {
  if (!type) return undefined
  return BACKEND_TYPE_MAP[type.trim()] ?? BACKEND_TYPE_MAP[type.trim().toLowerCase()]
}

function classifyByMessage(message: string): ChatErrorType {
  const lowerMessage = message.toLowerCase()
  for (const [type, patterns] of CLASSIFICATION_RULES) {
    if (
      patterns.some(pattern =>
        typeof pattern === 'string' ? lowerMessage.includes(pattern) : pattern.test(lowerMessage)
      )
    ) {
      return type
    }
  }

  return 'generic_error'
}

function extractStructuredErrorType(message: string): string | undefined {
  const candidates = extractJsonObjects(message)
  for (const candidate of candidates) {
    const type = findErrorType(candidate)
    if (type) return type
  }

  return undefined
}

function extractJsonObjects(message: string): unknown[] {
  const objects: unknown[] = []
  const startIndexes: number[] = []

  for (let index = 0; index < message.length; index += 1) {
    if (message[index] === '{') {
      startIndexes.push(index)
    }
  }

  for (const start of startIndexes) {
    const parsed = tryParseJsonSuffix(message.slice(start))
    if (parsed !== undefined) {
      objects.push(parsed)
    }
  }

  return objects
}

function tryParseJsonSuffix(text: string): unknown {
  for (let end = text.length; end > 0; end -= 1) {
    const candidate = text.slice(0, end).trim()
    if (!candidate.endsWith('}')) continue

    try {
      return JSON.parse(candidate)
    } catch {
      // Continue trimming until the embedded JSON object boundary is found.
    }
  }

  return undefined
}

function findErrorType(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>

  for (const key of ['error_type', 'error_code', 'type', 'code']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && normalizeBackendType(candidate)) {
      return candidate
    }
  }

  for (const nested of Object.values(record)) {
    const nestedType = findErrorType(nested)
    if (nestedType) return nestedType
  }

  return undefined
}
