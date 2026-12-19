import type {
  ModelSelectionConfig,
  ModelType,
  RuntimeContextUsage,
  UnifiedModel,
} from '@/types/api'

const CONTEXT_WINDOW_CONFIG_KEYS = [
  'contextWindowTokens',
  'model_context_window',
  'context_window',
  'contextWindow',
]

function positiveInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value
  }

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) {
      return null
    }
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  }

  return null
}

export function modelContextWindowFromConfig(model?: UnifiedModel | null): number | null {
  const config = model?.config
  if (!config) {
    return null
  }

  for (const key of CONTEXT_WINDOW_CONFIG_KEYS) {
    const contextWindow = positiveInteger(config[key])
    if (contextWindow) {
      return contextWindow
    }
  }

  return null
}

export function applyModelContextWindowOverride(
  usage: RuntimeContextUsage,
  model?: UnifiedModel | null
): RuntimeContextUsage {
  const contextWindow = modelContextWindowFromConfig(model)
  if (!contextWindow || usage.modelContextWindow === contextWindow) {
    return usage
  }

  return {
    ...usage,
    modelContextWindow: contextWindow,
  }
}

export function findModelForSelection(
  models: UnifiedModel[],
  selection?: ModelSelectionConfig | null
): UnifiedModel | null {
  if (!selection?.modelName) {
    return null
  }

  const name = selection.modelName
  const qualified = name.includes('::')
  const provider = selection.options?.codexProviderId ?? selection.options?.codex_model_provider
  const candidates = models.filter(model =>
    (!selection.modelType || model.type === selection.modelType) &&
    (qualified || !provider || model.config?.codexProviderId === provider)
  )
  const exact = candidates.find(model => model.name === name)
  if (exact || qualified) return exact ?? null

  const matches = candidates.filter(model => model.modelId === name)
  if (matches.length) return matches.length === 1 ? matches[0] : null

  const legacyProfile = candidates.filter(model => model.config?.codexProviderId === name)
  return legacyProfile.length === 1 ? legacyProfile[0] : null
}

export function findContextUsageModel(
  models: UnifiedModel[],
  selection?: ModelSelectionConfig | null
): UnifiedModel | null {
  if (selection?.modelName) return findModelForSelection(models, selection)

  const matches = models.filter(model =>
    selection?.modelName === ''
      ? model.config?.codexProviderCurrent === true && model.config?.codexModelDefault === true &&
        model.isActive !== false && !model.compatibilityDisabled
      : model.config?.activeModelConfiguration != null
  )
  return matches.length === 1 ? matches[0] : null
}

export function modelSelectionFromRuntimeHandle(
  runtimeHandle?: Record<string, unknown> | null
): ModelSelectionConfig | null {
  const selection = recordValue(runtimeHandle?.modelSelection ?? runtimeHandle?.model_selection)
  const rawModelName = selection.modelName ?? selection.model_name
  // An explicit empty name means follow the target default; an absent or
  // malformed name means no persisted selection. Do not conflate the two.
  if (typeof rawModelName !== 'string') return null
  const modelName = rawModelName.trim()

  const modelType = modelTypeValue(selection.modelType) ?? modelTypeValue(selection.model_type)
  const options = recordValue(selection.options)

  return {
    modelName,
    modelType: modelName ? modelType || null : null,
    options: Object.fromEntries(
      Object.entries(options)
        .map(([key, optionValue]) => [key, stringValue(optionValue)])
        .filter((entry): entry is [string, string] => Boolean(entry[1]))
    ),
  }
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function modelTypeValue(value: unknown): ModelType | null {
  if (value === 'public' || value === 'user' || value === 'group' || value === 'runtime') {
    return value
  }
  return null
}
