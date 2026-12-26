import type {
  ModelReasoningPolicy,
  ModelConfigurationSummary,
} from '../../../shared/modelConfiguration'
import type { ProviderProbeResult as GeneratedProviderProbeResult } from '../../../shared/generated/contracts.core'
import { requestLocalExecutor } from '@/host/localExecutor'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import { isProviderDiscoveredModels } from '../../../shared/generated/contractGuards.mjs'
import { captureAccountContextRevision } from './accountContextEvents'

export interface ProviderAuthentication {
  mode: 'api_key' | 'none'
}

export interface ProviderModelCapabilities {
  text: boolean
  tools: boolean
  vision: boolean
  reasoning: boolean
  structured_output: boolean
}

export interface ProviderTemplate {
  id: string
  displayName: string
  apiFormat: string
  endpoint: string
  documentationUrl: string
  authentication?: ProviderAuthentication
}

export function readProviderTemplates(serverId: string) {
  return requestLocalExecutor<{
    templates: ProviderTemplate[]
    supportsAuthenticationPolicy?: boolean
    supportsOllamaContextProbe?: boolean
  }>('runtime.providers.request', {
    serverId,
    method: 'runtime.providers.templates',
    params: {},
  })
}

export interface ProviderProfile {
  connectionCheck?: GeneratedProviderProbeResult
  profileConfiguration?: ModelConfigurationSummary
  nextTurnConfiguration?: ModelConfigurationSummary

  fileSources?: Record<string, string[]>
  availableInCurrentConfig?: boolean
  chatProtocol?: 'auto' | 'standard' | 'minimax'
  reasoningEffort?: string | null
  reasoningPolicy?: ModelReasoningPolicy
  extraBody?: Record<string, unknown>
  capabilities?: ProviderModelCapabilities
  id: string
  apiFormat: string
  endpoint: string
  model: string
  contextWindowTokens: number | null
  maxOutputTokens: number | null
  executionReady?: boolean
  configurationError?: string
  apiKeyConfigured: boolean
  authentication?: ProviderAuthentication
  isDefault: boolean
  isProviderDefault?: boolean
  canDelete?: boolean
}

export interface ProviderSettings {
  supportsModelDiscovery?: boolean
  supportsIndependentProbe?: boolean
  supportsConnectivityProbe?: boolean
  supportsRuntimeScope?: boolean
  supportsClearUserOverrides?: boolean
  currentTurnConfiguration?: ModelConfigurationSummary
  clearableUserOverrides?: string[]

  supportsOptimisticConcurrency?: boolean
  revision?: string
  savedRevision?: string
  supportsChatProtocol?: boolean
  supportsModelReasoning?: boolean
  supportsModelReasoningPolicy?: boolean
  supportsExtraBody?: boolean
  supportsModelExtraBody?: boolean
  supportsTurnModelReload?: boolean
  supportsNewSessionReload?: boolean
  supportsMultipleModels?: boolean
  supportsModelCapabilities?: boolean
  profiles: ProviderProfile[]
  restartRequired: boolean
  warning?: string | null
}

export async function discoverProviderSettingsModels(
  serverId: string,
  draft: Pick<ProviderDraft, 'id' | 'endpoint' | 'apiFormat' | 'apiKey' | 'authentication'>,
  options?: { signal?: AbortSignal }
) {
  const result = await requestLocalExecutor<unknown>(
    'runtime.providers.request',
    {
      serverId,
      method: 'runtime.providers.discoverModels',
      params: {
        ...(draft.id.trim() ? { id: draft.id.trim() } : {}),
        endpoint: draft.endpoint.trim(),
        apiFormat: draft.apiFormat,
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey } : {}),
        authentication: draft.authentication ?? { mode: 'api_key' },
      },
    },
    options
  )
  if (!isProviderDiscoveredModels(result))
    throw new Error('[provider_discovery_invalid_response] Invalid model list')
  return result
}

export type ProviderDraft = Omit<
  ProviderProfile,
  | 'profileConfiguration'
  | 'nextTurnConfiguration'
  | 'apiKeyConfigured'
  | 'isDefault'
  | 'canDelete'
  | 'isProviderDefault'
  | 'fileSources'
  | 'availableInCurrentConfig'
  | 'contextWindowTokens'
  | 'maxOutputTokens'
  | 'executionReady'
  | 'configurationError'
  | 'connectionCheck'
> & {
  contextWindowTokens: number
  maxOutputTokens: number
  runtimeTaskId?: string
  validateConnection?: boolean
  expectedRevision?: string
  /** Provider-wide proxy bypass; sent only when explicitly set (target `providerNoProxyV1`). */
  noProxy?: boolean
  apiKey: string
  makeDefault: boolean
  originalModel?: string
}

export function readProviderSettings(serverId: string, taskId?: string) {
  return requestLocalExecutor<ProviderSettings>('runtime.providers.request', {
    serverId,
    ...(taskId ? { preferredTaskId: taskId } : {}),
    method: 'runtime.providers.list',
    params: {},
  })
}

async function writeProviderSettings(serverId: string, request: Record<string, unknown>) {
  const sameAccount = captureAccountContextRevision()
  const saved = await requestLocalExecutor<ProviderSettings>('runtime.providers.request', { ...request, serverId })
  // The catalog belongs to the target account even if the editor has since closed.
  if (typeof window !== 'undefined' && sameAccount(serverId)) {
    window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT, { detail: { targetId: serverId } }))
  }
  return saved
}

export function saveProviderSettings(serverId: string, draft: ProviderDraft) {
  const { apiKey, extraBody, runtimeTaskId, ...fields } = draft
  return writeProviderSettings(serverId, {
    ...(runtimeTaskId ? { taskId: runtimeTaskId } : {}),
    method: 'runtime.providers.upsert',
    params: {
      ...fields,
      ...(extraBody !== undefined ? { modelExtraBody: extraBody } : {}),
      ...(apiKey.trim() ? { apiKey } : {}),
    },
  })
}

export function applyProviderSettings(serverId: string) {
  return requestLocalExecutor<{ restarted: boolean; requiresConfirmation: boolean }>(
    'runtime.providers.restart',
    { serverId }
  )
}

export function deleteProviderSettings(
  serverId: string,
  id: string,
  options: {
    replacementProvider?: string
    model?: string
    replacementModel?: string
    removeCredentials: boolean
  }
) {
  return writeProviderSettings(serverId, {
    method: 'runtime.providers.delete',
    params: { id, confirm: true, ...options },
  })
}

export type ProviderProbeResult = GeneratedProviderProbeResult

export function probeProviderSettings(
  serverId: string,
  profile: ProviderProfile,
  expectedRevision: string,
  taskId?: string,
  options?: { checkOllamaContextWindow?: boolean; connectivityOnly?: boolean }
) {
  return requestLocalExecutor<ProviderProbeResult>('runtime.providers.request', {
    serverId,
    ...(taskId ? { taskId } : {}),
    method: 'runtime.providers.probe',
    params: {
      id: profile.id,
      model: profile.model,
      expectedRevision,
      ...(profile.nextTurnConfiguration
        ? { expectedConfigurationRevision: profile.nextTurnConfiguration.revision }
        : {}),
      ...(options?.checkOllamaContextWindow ? { checkOllamaContextWindow: true } : {}),
      ...(options?.connectivityOnly ? { connectivityOnly: true } : {}),
    },
  })
}

export function clearProviderUserOverride(
  serverId: string,
  field: string,
  expectedRevision: string,
  taskId?: string
) {
  return requestLocalExecutor<ProviderSettings>('runtime.providers.request', {
    serverId,
    ...(taskId ? { taskId } : {}),
    method: 'runtime.providers.clearUserOverride',
    params: { field, expectedRevision },
  })
}
