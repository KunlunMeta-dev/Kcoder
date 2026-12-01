import { useCallback } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  LocalModelBackend,
  LocalModelError,
  LocalModelMemoryTopology,
  LocalModelPlan,
  LocalModelRuntimeOption,
  LocalModelRuntimeState,
  LocalModelsSnapshot,
  LocalModelTopologyKind,
  LocalModelView,
} from '@/kcoder/localModels'
import type { LocalModelsActionError } from '@/features/local-models/useLocalModels'

const GIB = 1024 ** 3
const MIB = 1024 ** 2
const KIB = 1024

function trim(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.0+$/, '')
}

/** Binary sizes with conventional short units ("19.1 GB"); null when unknown. */
export function formatBytes(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null
  if (bytes >= GIB) return `${trim(bytes / GIB, bytes >= 100 * GIB ? 0 : 1)} GB`
  if (bytes >= MIB) return `${trim(bytes / MIB, bytes >= 100 * MIB ? 0 : 1)} MB`
  if (bytes >= KIB) return `${trim(bytes / KIB, 0)} KB`
  return `${Math.round(bytes)} B`
}

/** "12.3 / 19.1" sharing the total's unit so the progress text keeps its width. */
export function formatProgressBytes(received: number, total: number): { done: string; total: string } {
  const unit = total >= GIB ? GIB : total >= MIB ? MIB : KIB
  const suffix = unit === GIB ? 'GB' : unit === MIB ? 'MB' : 'KB'
  return {
    done: (Math.min(received, total) / unit).toFixed(1),
    total: `${(total / unit).toFixed(1)} ${suffix}`,
  }
}

export function formatRate(bytesPerSecond: number | null | undefined): string | null {
  const bytes = formatBytes(bytesPerSecond)
  return bytes ? `${bytes}/s` : null
}

export function percent(received: number, total: number): number | null {
  if (!Number.isFinite(received) || !Number.isFinite(total) || total <= 0) return null
  return Math.max(0, Math.min(100, Math.floor((received / total) * 100)))
}

/** 32768 -> "32K"; small values stay exact. */
export function formatContext(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  return tokens >= 1024 && tokens % 1024 === 0 ? `${tokens / 1024}K` : tokens >= 1000 ? `${trim(tokens / 1024, 1)}K` : `${tokens}`
}

export function backendLabel(runtime: LocalModelRuntimeState | undefined, backend: LocalModelBackend): string {
  return runtime?.options.find(option => option.backend === backend)?.label ?? backend
}

export function readinessNote(option: LocalModelRuntimeOption, text: LocalModelsText): string | null {
  const readiness = option.readiness
  if (!readiness) return null
  if (readiness.reason) return text.l(`backend.readiness.${readiness.reason}`)
  if (readiness.state !== 'ready' || option.backend === 'vulkan') return null
  if (option.backend.startsWith('cuda-') && !readiness.verified) return text.l('backend.readiness.cuda-driver-compatible')
  return text.l(readiness.verified ? 'backend.readiness.verified' : 'backend.readiness.ready')
}

/** Requirement keys are non-localized; unknown keys fall back to a generic note. */
export function requirementKey(requirement: string): string {
  if (requirement === 'system-rocm' || requirement === 'amd-rocm-gpu' || requirement === 'system-vulkan')
    return `providerSettings.localModels.runtimeRequirement.${requirement}`
  if (requirement.startsWith('system-cuda-')) return 'providerSettings.localModels.runtimeRequirement.system-cuda'
  return 'providerSettings.localModels.runtimeRequirement.other'
}

export function modelErrorKey(error: LocalModelError): string {
  return `providerSettings.localModels.error.${error.code}`
}

export function modelDescription(model: LocalModelView, language: string): string | null {
  if (!model.description) return null
  return language.toLowerCase().startsWith('en') ? model.description.en : model.description['zh-CN']
}

/** Validates one runtime mirror base URL with the same rules as the host. */
export function validMirror(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      value.trim().length <= 512 &&
      !value.includes('?') &&
      !value.includes('#')
    )
  } catch {
    return false
  }
}

export const MAX_RUNTIME_MIRRORS = 8

/** Same bounds as the Provider editor and provider_transactions. */
export function validLimits(contextTokens: number, maxOutputTokens: number): boolean {
  return (
    Number.isSafeInteger(contextTokens) &&
    Number.isSafeInteger(maxOutputTokens) &&
    contextTokens >= 1024 &&
    contextTokens <= 100_000_000 &&
    maxOutputTokens > 0 &&
    maxOutputTokens < contextTokens
  )
}

/** Placement label; a full placement on unified memory says "unified memory". */
export function placementLabel(plan: LocalModelPlan, kind: LocalModelTopologyKind | null, text: LocalModelsText): string {
  if (plan.placement === 'full-gpu' && kind === 'unified') return text.l('plan.placement.full-unified')
  return text.l(`plan.placement.${plan.placement}`)
}

/** One-line plan of a row: "MoE experts in RAM · about 32K context · good speed". */
export function planLine(plan: LocalModelPlan, kind: LocalModelTopologyKind | null, text: LocalModelsText): string | null {
  if (plan.badge === 'unknown') return null
  if (plan.placement === 'none') {
    const shortfall = formatBytes(plan.shortfallBytes)
    const memory = text.l(`plan.budget.${kind ?? 'cpu'}`)
    return shortfall ? text.l('plan.lineNone', { memory, shortfall }) : text.l('plan.lineNoneUnknown', { memory })
  }
  return text.l('plan.line', {
    placement: placementLabel(plan, kind, text),
    context: formatContext(plan.contextTokens ?? 0),
    speed: plan.speed ? text.l(`plan.speed.${plan.speed}`) : '',
  })
}

/** Memory type and capacity selected for the estimate. */
export function memoryLabel(topology: LocalModelMemoryTopology, text: LocalModelsText): string {
  const unknown = text.l('host.unknown')
  const ram = formatBytes(topology.ramTotalBytes) ?? unknown
  if (topology.kind === 'unified')
    return text.l('plan.memory.unified', { memory: formatBytes(topology.memoryTotalBytes ?? topology.ramTotalBytes) ?? unknown })
  if (topology.kind === 'discrete')
    return text.l('plan.memory.discrete', { vram: formatBytes(topology.gpuTotalBytes) ?? unknown })
  return text.l('plan.memory.cpu', { ram })
}

/** Host facts summary line of the hardware recommendation; null when unknown. */
export function recommendationSummary(snapshot: LocalModelsSnapshot, text: LocalModelsText): string | null {
  const recommendation = snapshot.recommendation
  if (!recommendation) return null
  const { topology } = recommendation
  const memory = memoryLabel(topology, text)
  const model = recommendation.modelId ? snapshot.models.find(item => item.id === recommendation.modelId) : null
  if (!model) {
    if (topology.notes.includes('vram-unknown')) return text.l('plan.summary.vramUnconfirmed')
    const smallest = recommendation.smallest
      ? snapshot.models.find(item => item.id === recommendation.smallest?.modelId)
      : null
    const shortfall = formatBytes(recommendation.smallest?.shortfallBytes ?? null)
    if (smallest && shortfall) return text.l('plan.summary.none', { memory, name: smallest.displayName, shortfall })
    return text.l(topology.kind === 'cpu' ? 'plan.summary.cpuOnly' : 'plan.summary.noFullFit', { memory })
  }
  const context = formatContext(model.plan.contextTokens ?? model.contextTokens)
  return text.l('plan.summary.recommended', {
    memory,
    name: model.displayName,
    plan: placementLabel(model.plan, topology.kind, text),
    context,
  })
}

/** `providerSettings.localModels.*` translator plus the active UI language. */
export function useLocalModelsText() {
  const { t, i18n } = useTranslation('common')
  const l = useCallback(
    (key: string, options?: Record<string, unknown>) => t(`providerSettings.localModels.${key}`, options),
    [t]
  )
  const errorText = useCallback(
    (error: LocalModelsActionError | null | undefined) => {
      if (!error) return null
      const text = t(error.key, { ...error.values, defaultValue: '' })
      return text || t('providerSettings.localModels.error.unknown')
    },
    [t]
  )
  return { t, l, errorText, language: i18n.language ?? 'zh-CN' }
}

export type LocalModelsText = ReturnType<typeof useLocalModelsText>
