import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  EvolutionDistillProgress,
  EvolutionJobStatus,
  EvolutionStatusResult,
} from '@/kcoder/evolution/evolutionContract'

function localTime(value: string | null | undefined, language: string | undefined) {
  if (!value || !Number.isFinite(Date.parse(value))) return null
  return new Date(value).toLocaleString(language, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function EvolutionActivity({
  status,
  failed,
  onRefresh,
}: {
  status: EvolutionStatusResult | null
  failed: boolean
  onRefresh: () => Promise<void>
}) {
  const { t, i18n } = useTranslation('evolution')
  const [refreshing, setRefreshing] = useState(false)
  const distill = status?.jobs?.find(job => job.kind === 'distill')
  const time = localTime(distill?.lastRunAt, i18n.resolvedLanguage)
  const running = status?.jobs?.find(job => job.state === 'running')
  const leading = status?.targets
    .flatMap(type => (type.enabled && type.nextDistillation ? [type.nextDistillation] : []))
    .sort((a, b) => b.observations - a.observations)[0]
  const label = failed
    ? t('progress.unavailable')
    : running
      ? t(`progress.running.${running.kind}`)
      : status?.disabledReason
        ? t('progress.paused')
        : status?.mode === 'observe'
          ? t('progress.observe')
          : time
            ? t('progress.last', { time })
            : leading && leading.observations > 0
              ? t('progress.initial', {
                  name: leading.targetKey.split(':').slice(2).join(':'),
                  current: leading.observations,
                  total: leading.requiredObservations,
                })
              : t('progress.first')
  return (
    <div className="flex min-w-0 items-center gap-1 text-xs tabular-nums text-text-secondary">
      <span role="status" className="min-w-0 break-words" data-testid="evolution-activity">
        {label}
      </span>
      <Button
        size="sm"
        variant="ghost"
        className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
        aria-label={t('progress.refresh')}
        title={t('progress.refresh')}
        pending={refreshing}
        onClick={async () => {
          setRefreshing(true)
          try {
            await onRefresh()
          } finally {
            setRefreshing(false)
          }
        }}
      >
        <RefreshCw aria-hidden="true" className="size-4" />
      </Button>
    </div>
  )
}

/** Counts are per target since its previous pass, not its lifetime score. */
export function EvolutionProgress({
  progress,
  job,
  showName = false,
  paused = false,
  observe = false,
}: {
  progress: EvolutionDistillProgress
  job?: EvolutionJobStatus
  showName?: boolean
  paused?: boolean
  observe?: boolean
}) {
  const { t, i18n } = useTranslation('evolution')
  const {
    observations,
    requiredObservations,
    conflicts,
    requiredConflicts,
    lastResult,
    targetKey,
  } = progress
  const name = targetKey.split(':').slice(2).join(':')
  const conflict = requiredConflicts > 0 && conflicts >= requiredConflicts
  const due = observations >= requiredObservations || conflict
  const active = job?.state === 'running' && job.targetKey === targetKey
  const time = localTime(progress.lastRunAt, i18n.resolvedLanguage)
  const remaining = Math.max(0, requiredObservations - observations)
  const reason = paused
    ? t('progress.paused')
    : observe
      ? t('progress.observe')
      : active
        ? t('progress.running.distill')
        : due && lastResult === 'failed'
          ? t('progress.retry')
          : conflict
            ? t('progress.conflicts', { count: conflicts })
            : due
              ? t('progress.ready')
              : t('progress.remaining', { count: remaining })
  return (
    <span
      data-testid="evolution-progress"
      className="mt-1 flex min-w-0 flex-col gap-1 text-xs tabular-nums text-text-secondary"
    >
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {showName && (
          <span className="max-w-48 truncate text-text-primary" title={name}>
            {name}
          </span>
        )}
        <span
          aria-label={t('progress.label', { name })}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={requiredObservations}
          aria-valuenow={Math.min(observations, requiredObservations)}
          className="h-1.5 w-16 overflow-hidden rounded-full bg-muted"
        >
          <span
            className="block h-full rounded-full bg-primary"
            style={{
              width: `${Math.min(100, (observations * 100) / Math.max(1, requiredObservations))}%`,
            }}
          />
        </span>
        <span>
          {observations}/{requiredObservations}
        </span>
        <span>{reason}</span>
      </span>
      {time && !showName && (
        <span>
          {t('progress.last', { time })}
          {lastResult && ` · ${t(`progress.result.${lastResult}`)}`}
        </span>
      )}
    </span>
  )
}
