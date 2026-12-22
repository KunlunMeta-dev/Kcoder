// Typed renderer client for the Electron-owned local model manager plus the
// target Provider registration helpers. The main process owns host facts,
// runtimes, downloads, files and processes; the `kcoder-local` Provider
// declaration remains owned by the selected target's settings and is written
// only through the ordinary `runtime.providers.*` RPCs.
import type {
  LocalModelErrorCode,
  LocalModelsBridge,
  LocalModelsSnapshot,
  LocalModelView,
} from '../../../desktop/local-models/contract'
import { desktopHost } from './desktopHost'
import { isKCoderDesktopHostPage } from './gatewayRpc'
import {
  deleteProviderSettings,
  readProviderSettings,
  saveProviderSettings,
  type ProviderDraft,
  type ProviderProfile,
  type ProviderSettings,
} from './providerSettings'

export type {
  LocalModelBackend,
  LocalModelCapabilities,
  LocalModelConfidence,
  LocalModelCustomCandidate,
  LocalModelCustomResolution,
  LocalModelDeletePreview,
  LocalModelDiagnostics,
  LocalModelDirectoryPreview,
  LocalModelDownloadPreview,
  LocalModelEndpointView,
  LocalModelError,
  LocalModelErrorCode,
  LocalModelFit,
  LocalModelFitLevel,
  LocalModelGpu,
  LocalModelHostFacts,
  LocalModelGfxSupport,
  LocalModelImportPreview,
  LocalModelLaunchOptions,
  LocalModelMarketEntry,
  LocalModelMarketPage,
  LocalModelMemoryTopology,
  LocalModelPlacement,
  LocalModelPlan,
  LocalModelPlanBadge,
  LocalModelReadinessReason,
  LocalModelRecommendation,
  LocalModelRocmFacts,
  LocalModelRuntimeInstall,
  LocalModelRuntimeOption,
  LocalModelRuntimeReadiness,
  LocalModelRuntimeState,
  LocalModelSettingsView,
  LocalModelSpeedClass,
  LocalModelTopologyKind,
  LocalModelsBridge,
  LocalModelsEvent,
  LocalModelsSnapshot,
  LocalModelStatus,
  LocalModelView,
  LocalModelVulkanFacts,
} from '../../../desktop/local-models/contract'

/** Provider id written by this feature; `local` is reserved by KCoder itself. */
export const LOCAL_PROVIDER_ID = 'kcoder-local'
export const LOCAL_PROVIDER_API_FORMAT = 'openai_chat_completions'

/**
 * The bridge exists only on full local desktop windows. The bridge is checked
 * before the page marker so browsers and remote-thin hosts never touch it.
 */
export function localModelsBridge(): LocalModelsBridge | undefined {
  const bridge = desktopHost()?.localModels
  if (!bridge) return undefined
  return isKCoderDesktopHostPage() ? bridge : undefined
}

const ERROR_CODE = /LOCAL_MODEL_[A-Z0-9_]+/

/** Extracts the contract error code from an IPC rejection; null when absent. */
export function localModelErrorCode(error: unknown): LocalModelErrorCode | null {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : ''
  const match = ERROR_CODE.exec(message)
  return match ? (match[0] as LocalModelErrorCode) : null
}

export type LocalModelRegistrationState =
  | 'registered'
  | 'unregistered'
  | 'conflict'
  | 'stale-endpoint'
  | 'unsupported'

/** Optional facts read outside `runtime.providers.list` (templates RPC). */
export interface LocalProviderSupport {
  /** False when the target cannot store `authentication: { mode: 'none' }`. */
  authenticationPolicy?: boolean
}

function normalizeEndpoint(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '')
}

/**
 * Registration needs explicit capabilities, several models per Provider and
 * revision-checked writes; without them a write could store text-only models
 * or overwrite a concurrent edit.
 */
export function providerRegistrationSupported(
  settings: ProviderSettings | null | undefined,
  support?: LocalProviderSupport
): settings is ProviderSettings {
  return Boolean(
    settings &&
      settings.supportsModelCapabilities === true &&
      settings.supportsMultipleModels === true &&
      settings.supportsOptimisticConcurrency === true &&
      typeof settings.revision === 'string' &&
      settings.revision.length > 0 &&
      support?.authenticationPolicy !== false
  )
}

/** Saved `kcoder-local` model rows; an unfinished empty-model row is ignored. */
export function localProviderProfiles(settings: ProviderSettings | null | undefined): ProviderProfile[] {
  return (settings?.profiles ?? []).filter(
    profile => profile.id === LOCAL_PROVIDER_ID && profile.model.trim().length > 0
  )
}

function providerRows(settings: ProviderSettings | null | undefined): ProviderProfile[] {
  return (settings?.profiles ?? []).filter(profile => profile.id === LOCAL_PROVIDER_ID)
}

/** Endpoints this feature itself registered or currently serves. */
function ownedEndpoints(snapshot: LocalModelsSnapshot): Set<string> {
  const owned = new Set<string>()
  if (snapshot.endpoint.url) owned.add(normalizeEndpoint(snapshot.endpoint.url))
  for (const model of snapshot.models) {
    if (model.registration.endpoint) owned.add(normalizeEndpoint(model.registration.endpoint))
  }
  return owned
}

/**
 * A `kcoder-local` declaration is ours only when its endpoint is our proxy or
 * an endpoint the main process recorded for one of our registrations, and it
 * uses the expected API format. Anything else was created by the user.
 */
function providerOwnership(
  settings: ProviderSettings,
  snapshot: LocalModelsSnapshot
): 'absent' | 'owned' | 'foreign' {
  const rows = providerRows(settings)
  if (rows.length === 0) return 'absent'
  const owned = ownedEndpoints(snapshot)
  return rows.every(
    row => row.apiFormat === LOCAL_PROVIDER_API_FORMAT && owned.has(normalizeEndpoint(row.endpoint))
  )
    ? 'owned'
    : 'foreign'
}

export function registrationState(
  settings: ProviderSettings | null | undefined,
  snapshot: LocalModelsSnapshot,
  model: Pick<LocalModelView, 'id'>,
  support?: LocalProviderSupport
): LocalModelRegistrationState {
  if (!providerRegistrationSupported(settings, support)) return 'unsupported'
  const ownership = providerOwnership(settings, snapshot)
  if (ownership === 'absent') return 'unregistered'
  if (ownership === 'foreign') return 'conflict'
  const profile = localProviderProfiles(settings).find(row => row.model === model.id)
  if (!profile) return 'unregistered'
  const current = normalizeEndpoint(snapshot.endpoint.url)
  if (current && normalizeEndpoint(profile.endpoint) !== current) return 'stale-endpoint'
  return 'registered'
}

export type LocalModelRegisterResult =
  | { ok: true; settings: ProviderSettings; recorded: boolean }
  | { ok: false; reason: 'conflict' | 'unsupported' | 'endpoint-unavailable' }

interface RegistrationRequest {
  serverId: string
  snapshot: LocalModelsSnapshot
  model: LocalModelView
  bridge?: LocalModelsBridge
  support?: LocalProviderSupport
}

function registrationDraft(
  revision: string,
  endpoint: string,
  model: { id: string; contextTokens: number; maxOutputTokens: number; capabilities: LocalModelView['capabilities'] },
  options: { makeDefault: boolean; existing: boolean }
): ProviderDraft {
  return {
    id: LOCAL_PROVIDER_ID,
    apiFormat: LOCAL_PROVIDER_API_FORMAT,
    endpoint,
    // Case-preserving id; it is also the llama-server alias.
    model: model.id,
    contextWindowTokens: model.contextTokens,
    maxOutputTokens: model.maxOutputTokens,
    // Omitting capabilities would store the model as text-only.
    capabilities: {
      text: model.capabilities.text,
      tools: model.capabilities.tools,
      vision: model.capabilities.vision,
      reasoning: model.capabilities.reasoning,
      structured_output: model.capabilities.structured_output,
    },
    authentication: { mode: 'none' },
    noProxy: true,
    apiKey: '',
    validateConnection: false,
    expectedRevision: revision,
    makeDefault: options.makeDefault,
    // provider_transactions only accepts endpoint changes for an edited model.
    ...(options.existing ? { originalModel: model.id } : {}),
  }
}

async function recordRegistration(
  bridge: LocalModelsBridge | undefined,
  serverId: string,
  modelId: string,
  state: 'registered' | 'removed',
  endpoint: string
): Promise<boolean> {
  if (!bridge || !endpoint) return false
  try {
    await bridge.recordRegistration({ serverId, modelId, state, endpoint })
    return true
  } catch {
    // The declaration is authoritative; a missing record is reconciled on the next read.
    return false
  }
}

/**
 * Upserts the owned local model. First-model setup can establish a default when
 * the catalog has no other model or existing default.
 */
export async function registerLocalModel({
  serverId,
  snapshot,
  model,
  makeDefault = false,
  selectInitialDefault = false,
  bridge = localModelsBridge(),
  support,
}: RegistrationRequest & { makeDefault?: boolean; selectInitialDefault?: boolean }): Promise<LocalModelRegisterResult> {
  const endpoint = normalizeEndpoint(snapshot.endpoint.url)
  if (!endpoint) return { ok: false, reason: 'endpoint-unavailable' }
  // Re-read immediately before writing so the revision is current.
  let settings = await readProviderSettings(serverId)
  if (!providerRegistrationSupported(settings, support)) return { ok: false, reason: 'unsupported' }
  if (providerOwnership(settings, snapshot) === 'foreign') return { ok: false, reason: 'conflict' }
  let profiles = localProviderProfiles(settings)
  let existing = profiles.some(profile => profile.model === model.id)
  if (!existing && profiles.length > 0 && normalizeEndpoint(profiles[0].endpoint) !== endpoint) {
    // Adding a model must preserve the Provider connection, so move our own
    // declaration to the current proxy endpoint through one existing model first.
    const anchor = profiles[0]
    const view = snapshot.models.find(item => item.id === anchor.model)
    const contextTokens = anchor.contextWindowTokens ?? view?.contextTokens
    const maxOutputTokens = anchor.maxOutputTokens ?? view?.maxOutputTokens
    const capabilities = anchor.capabilities ?? view?.capabilities
    if (!contextTokens || !maxOutputTokens || !capabilities)
      return { ok: false, reason: 'conflict' }
    await saveProviderSettings(
      serverId,
      registrationDraft(
        settings.revision as string,
        endpoint,
        { id: anchor.model, contextTokens, maxOutputTokens, capabilities },
        { makeDefault: false, existing: true }
      )
    )
    settings = await readProviderSettings(serverId)
    if (!providerRegistrationSupported(settings, support)) return { ok: false, reason: 'unsupported' }
    if (providerOwnership(settings, snapshot) === 'foreign') return { ok: false, reason: 'conflict' }
    profiles = localProviderProfiles(settings)
    existing = profiles.some(profile => profile.model === model.id)
  }
  const setDefault = makeDefault || (selectInitialDefault && settings.profiles.every(profile =>
    profile.id === LOCAL_PROVIDER_ID && profile.model === model.id && !profile.isDefault
  ))
  const next = await saveProviderSettings(
    serverId,
    registrationDraft(settings.revision as string, endpoint, model, { makeDefault: setDefault, existing })
  )
  const recorded = await recordRegistration(bridge, serverId, model.id, 'registered', endpoint)
  return { ok: true, settings: next, recorded }
}

export type LocalModelUnregisterResult =
  | { ok: true; settings: ProviderSettings | null; removed: boolean; recorded: boolean }
  | {
      ok: false
      reason: 'default' | 'conflict' | 'unsupported' | 'replacement-required'
      /** Sibling models the user may explicitly choose as the Provider's default model. */
      candidates?: string[]
    }

/**
 * Removes `model` from the target declaration. The target default model is
 * never removed or silently replaced; the caller tells the user to change the
 * default first. The last model removes the whole `kcoder-local` Provider.
 */
export async function unregisterLocalModel({
  serverId,
  snapshot,
  model,
  replacementModel,
  bridge = localModelsBridge(),
  support,
}: RegistrationRequest & { replacementModel?: string }): Promise<LocalModelUnregisterResult> {
  const settings = await readProviderSettings(serverId)
  const profiles = localProviderProfiles(settings)
  const profile = profiles.find(row => row.model === model.id)
  if (!profile) return { ok: true, settings, removed: false, recorded: false }
  if (!providerRegistrationSupported(settings, support)) return { ok: false, reason: 'unsupported' }
  if (providerOwnership(settings, snapshot) === 'foreign') return { ok: false, reason: 'conflict' }
  if (profile.isDefault) return { ok: false, reason: 'default' }
  const siblings = profiles.filter(row => row.model !== model.id).map(row => row.model)
  let next: ProviderSettings
  if (siblings.length === 0) {
    next = await deleteProviderSettings(serverId, LOCAL_PROVIDER_ID, { removeCredentials: false })
  } else {
    const providerDefault = profile.isProviderDefault ?? false
    if (providerDefault && (!replacementModel || !siblings.includes(replacementModel)))
      return { ok: false, reason: 'replacement-required', candidates: siblings }
    next = await deleteProviderSettings(serverId, LOCAL_PROVIDER_ID, {
      model: model.id,
      ...(providerDefault && replacementModel ? { replacementModel } : {}),
      removeCredentials: false,
    })
  }
  const recorded = await recordRegistration(bridge, serverId, model.id, 'removed', normalizeEndpoint(profile.endpoint))
  return { ok: true, settings: next, removed: true, recorded }
}
