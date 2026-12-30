import { defaultEvolutionSettings } from '../../src/kcoder/evolution/evolutionSettingsModel'
import type {
  EvolutionSettings,
  EvolutionTargetSummary,
} from '../../src/kcoder/evolution/evolutionContract'

// Synthetic, credential-free target with several tools at different stages.
let settings: EvolutionSettings = {
  ...defaultEvolutionSettings(),
  enabled: true,
  mode: 'auto',
  distill_min_usages: 5,
}
settings.targets.tool_usage.enabled = true
settings.targets.workflow_template.enabled = true
let revision = 1
let dailyReviewEnabled = true
function tool(name: string, observations: number, last = false): EvolutionTargetSummary {
  const targetKey = 'tool_usage:builtin:' + name
  return {
    name,
    targetKey,
    type: 'tool_usage',
    source: 'builtin',
    enabled: true,
    evolutionMode: 'overlay',
    needsRevalidation: false,
    pinned: false,
    pendingProposals: 0,
    stable: {
      revision: 'v1',
      mean: 0.8,
      observations: last ? 11 : observations,
      lower: 0.5,
      upper: 1,
    },
    distillation: {
      targetKey,
      observations,
      requiredObservations: settings.distill_min_usages,
      conflicts: 0,
      requiredConflicts: 3,
      ...(last ? { lastRunAt: '2026-12-30T05:20:00Z', lastResult: 'no_change' as const } : {}),
    },
  }
}

export function evolutionReply(request: {
  method: string
  params: { method?: string; params?: Record<string, unknown> }
}) {
  if (request.method === 'runtime.evolution.supports') return { supported: true }
  const items = [tool('WebSearch', 3), tool('Read', 2), tool('PowerShell', 1, true)]
  const params = request.params.params
  switch (request.params.method) {
    case 'settings/evolution/read':
      return { settings, revision: String(revision), dailyReviewEnabled }
    case 'settings/evolution/save':
      if (params?.expectedRevision !== String(revision)) throw new Error('stale revision')
      settings = params.settings as EvolutionSettings
      if (typeof params.dailyReviewEnabled === 'boolean') dailyReviewEnabled = params.dailyReviewEnabled
      return { settings, revision: String(++revision), dailyReviewEnabled }
    case 'evolution/status':
      return {
        enabled: settings.enabled,
        mode: settings.mode,
        model: { selection: 'follow_session', available: true },
        targets: Object.keys(settings.targets).map(type => ({
          type,
          enabled: true,
          implemented: true,
          learnedItems: 0,
          pendingProposals: 0,
          ...(type === 'tool_usage' ? { nextDistillation: items[0].distillation } : {}),
        })),
        usageThisMonth: { inputTokens: 1300, outputTokens: 82 },
        dailyReview: {
          day: '2026-12-30',
          idleMinutes: 5,
          reviewedSessions: 2,
          findings: 1,
          failedSessions: 0,
          running: false,
        },
        jobs: [{ kind: 'distill', state: 'idle', lastRunAt: '2026-12-30T05:20:00Z' }],
      }
    case 'evolution/targets/list':
      return { items: params?.type === 'tool_usage' ? items : [] }
    case 'evolution/target/read':
      return {
        summary: items.find(item => item.targetKey === params?.targetKey),
        overlay: { stable: {}, overlayRevision: '0' },
        proposals: [],
        patterns: [],
        reviewFindings: [
          new URLSearchParams(location.search).get('locale') === 'en'
            ? 'Start with the official documentation, then check when it was updated.'
            : '查找政策变化时，优先核对官方文档和发布日期。',
        ],
      }
    case 'evolution/target/distill':
      return { outcome: 'queued' }
    default:
      throw new Error('Unexpected evolution fixture request')
  }
}
