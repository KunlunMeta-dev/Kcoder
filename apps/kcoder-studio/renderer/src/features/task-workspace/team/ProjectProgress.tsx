import { useState } from 'react'
import { copyTextToClipboard } from '@/lib/clipboard'
import {
  BadgeCheck,
  Radio,
  NotebookPen,
  OctagonMinus,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleX,
  Clock3,
  Loader,
  PauseCircle,
} from 'lucide-react'
import { ProjectPulseIcon, ReceiptIdentityIcon } from './TeamIcons'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { StatusChip } from '@/components/settings/settings-ui'
import type { Progress, projectProgress } from './projectProgressModel'
import styles from './TeamWorkbench.module.css'

const states = {
  done: { icon: CircleCheck, tone: 'text-success' },
  check: { icon: CircleHelp, tone: 'text-warning' },
  blocked: { icon: PauseCircle, tone: 'text-warning' },
  active: { icon: Loader, tone: 'text-text-primary' },
  notStarted: { icon: CircleDashed, tone: 'text-text-secondary' },
}

export function GraphState({ state, label }: { state: string; label: string }) {
  const completed = state === 'completed'
  const warning = ['paused', 'waiting_review', 'needs_reconciliation'].includes(state)
  const failed = state === 'failed'
  const Icon = completed
    ? BadgeCheck
    : failed
      ? CircleX
      : state === 'draft'
        ? NotebookPen
        : state === 'running'
          ? Radio
          : warning
            ? Clock3
            : OctagonMinus
  return (
    <StatusChip
      className={cn(
        'gap-1.5 font-medium !whitespace-normal',
        completed && '!bg-success/10',
        warning && '!bg-warning/10',
        failed && '!bg-destructive/10'
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          'size-3.5 shrink-0',
          completed && 'text-success',
          warning && 'text-warning',
          failed && 'text-destructive',
          state === 'running' && 'text-focus'
        )}
      />
      {label}
    </StatusChip>
  )
}

export function ProgressSummary({
  counts,
  filter,
  onFilter,
}: Pick<ReturnType<typeof projectProgress>, 'counts'> & {
  filter?: Progress
  onFilter: (next?: Progress) => void
}) {
  const { t } = useTranslation('taskWorkspace')
  const total = Object.values(counts).reduce((n, c) => n + c, 0)
  const percent = total ? Math.floor((100 * counts.done) / total) : 0
  return (
    <div role="group" aria-label={t('team.progress.title')} className={styles.summary}>
      <h3 className="flex items-center gap-2 text-base font-semibold">
        <ProjectPulseIcon className="size-4 text-text-secondary" aria-hidden="true" />
        {t('team.progress.title')}
      </h3>
      <div className={styles.summaryBody}>
        <div className={styles.summaryTitle}>
          <div
            role="progressbar"
            aria-label={t('team.progress.title')}
            aria-valuemin={0}
            aria-valuenow={counts.done}
            aria-valuemax={total || 1}
            className={styles.track}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 52 52"
              fill="none"
              stroke="currentColor"
              strokeWidth="4"
            >
              <circle cx="26" cy="26" r="22" opacity=".1" />
              <circle
                cx="26"
                cy="26"
                r="22"
                pathLength="100"
                strokeDasharray={percent + ' 100'}
                transform="rotate(-90 26 26)"
                strokeLinecap="round"
                opacity={percent ? 1 : 0}
              />
            </svg>
            <span className="text-xs font-semibold tabular-nums">{percent}%</span>
          </div>
          <div className="min-w-0">
            <span className="text-lg tabular-nums">
              <strong className="font-semibold">{counts.done}</strong>
              <span className="text-sm text-text-secondary"> / {total}</span>
            </span>
            <p className="text-xs text-text-secondary">{t('team.verifiedCount')}</p>
          </div>
        </div>
        <dl aria-label={t('team.conditions')} className={styles.metrics}>
          {(Object.keys(counts) as Progress[])
            .filter(key => key !== 'notStarted' || counts[key] > 0)
            .map(key => {
              const { icon: Icon, tone } = states[key]
              return (
                <div key={key} className={styles.metric}>
                  <dt className="min-w-0">
                    <button
                      type="button"
                      className="flex min-w-0 items-center gap-1.5 text-sm"
                      aria-pressed={filter === key}
                      onClick={() => onFilter(filter === key ? undefined : key)}
                    >
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          'size-4 shrink-0',
                          counts[key] > 0 ? tone : 'text-text-muted'
                        )}
                      />
                      {t('team.progress.' + key)}
                    </button>
                  </dt>
                  <dd className="text-base font-semibold tabular-nums">{counts[key]}</dd>
                </div>
              )
            })}
        </dl>
        <p className="text-xs leading-relaxed text-text-secondary">{t('team.progress.scope')}</p>
      </div>
    </div>
  )
}

export function NodeStatus({
  stage,
  attempt,
}: Pick<ReturnType<typeof projectProgress>['rows'][number], 'stage' | 'attempt'>) {
  const { tone } = states[stage]
  const failed = attempt?.state === 'failed'
  const { t } = useTranslation('taskWorkspace')
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
      <span
        aria-hidden="true"
        className={cn('size-1.5 rounded-full bg-current', failed ? 'text-destructive' : tone)}
      />
      {attempt && attempt.state !== 'superseded'
        ? t('team.states.' + attempt.state, { defaultValue: t('team.states.unknown') })
        : t('team.progress.' + stage)}
    </span>
  )
}

export function References({
  items,
  label,
  primary = false,
}: {
  items: Record<string, string | undefined | null>
  label?: string
  primary?: boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  const [copied, setCopied] = useState<{ text: string; failed: boolean }>()
  const refs = Object.entries(items).filter(([, value]) => !!value)
  if (!refs.length) return null
  return (
    <details className="group/refs min-w-0 max-w-full text-xs text-text-secondary">
      <summary className="inline-flex min-h-8 max-w-full cursor-pointer list-none items-center gap-1.5 rounded-md hover:text-text-primary">
        {primary && <ReceiptIdentityIcon className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="group-open/refs:text-text-primary">{label || t('team.refs.show')}</span>
        <span aria-hidden="true" className={styles.disclosure} />
      </summary>
      <dl className="mb-1 min-w-0 divide-y divide-text-primary/5 rounded-lg bg-surface px-3 py-1">
        {refs.map(([key, value]) => (
          <div className={styles.reference} key={key}>
            <dt>{t('team.refs.' + key)}</dt>
            <dd className="min-w-0 select-text whitespace-normal break-all font-mono text-code text-text-primary">
              {value}
            </dd>
            {value && (
              <button
                type="button"
                className={styles.copyId}
                aria-label={t('team.copyId', { name: t('team.refs.' + key) })}
                onClick={async () => {
                  try {
                    await copyTextToClipboard(value)
                    setCopied({ text: value, failed: false })
                  } catch {
                    setCopied({ text: value, failed: true })
                  }
                }}
              >
                <span role="status">
                  {copied?.text === value
                    ? t(copied.failed ? 'team.copyError' : 'team.copied')
                    : t('team.copy')}
                </span>
              </button>
            )}
          </div>
        ))}
      </dl>
    </details>
  )
}
