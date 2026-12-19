import { Fragment, type ReactNode } from 'react'
import { AlertTriangle, CircleAlert } from 'lucide-react'
import type { LocalModelFit } from '@/kcoder/localModels'
import { cn } from '@/lib/utils'
import { formatBytes, type LocalModelsText } from './localModelsFormat'

/** One aligned label/value row of the host facts list. */
export function FactRow({
  label,
  children,
  testId,
  actions,
}: {
  label: ReactNode
  children: ReactNode
  testId: string
  actions?: ReactNode
}) {
  return (
    <div
      data-testid={testId}
      className="grid grid-cols-[minmax(6rem,9rem)_minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 py-2 max-sm:grid-cols-[minmax(0,1fr)_auto]"
    >
      <dt className="text-sm text-text-secondary max-sm:col-span-2">{label}</dt>
      <dd className="min-w-0 text-sm text-text-primary max-sm:col-start-1">{children}</dd>
      {actions ? <div className="flex shrink-0 items-center gap-1 max-sm:col-start-2 max-sm:row-start-2">{actions}</div> : <span />}
    </div>
  )
}

/**
 * Fixed-width determinate progress with a textual value; the text keeps tabular
 * figures so changing numbers do not move neighbouring content.
 */
export function LocalModelProgress({
  value,
  label,
  valueText,
  testId,
}: {
  value: number | null
  label: string
  valueText: string
  testId: string
}) {
  return (
    <div className="w-full min-w-0 space-y-1" data-testid={testId}>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(value !== null ? { 'aria-valuenow': value } : {})}
        aria-valuetext={valueText}
        className="h-1.5 w-full overflow-hidden rounded-full bg-text-primary/10"
      >
        <div
          className={cn(
            'h-full rounded-full bg-focus',
            value === null ? 'w-1/3 animate-pulse motion-reduce:animate-none' : 'transition-[width] duration-base'
          )}
          style={value === null ? undefined : { width: `${value}%` }}
        />
      </div>
      <p className="truncate text-xs tabular-nums text-text-secondary" title={valueText}>
        {valueText}
      </p>
    </div>
  )
}

/** Warning text with an icon; colour is never the only cue. */
export function WarningLine({ children, testId, className }: { children: ReactNode; testId?: string; className?: string }) {
  return (
    <p data-testid={testId} className={cn('flex items-start gap-1.5 text-sm text-text-secondary', className)}>
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  )
}

/** Persistent recoverable failure (`role=alert`) with optional recovery actions. */
export function AlertLine({
  children,
  actions,
  testId,
}: {
  children: ReactNode
  actions?: ReactNode
  testId?: string
}) {
  return (
    <div role="alert" data-testid={testId} className="space-y-1.5">
      <p className="flex items-start gap-1.5 text-sm text-destructive">
        <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{children}</span>
      </p>
      {actions ? <div className="flex flex-wrap gap-1.5">{actions}</div> : null}
    </div>
  )
}

/** Requirement summary; an unmet requirement is red AND says "not met" in words. */
export function RequirementLine({ fit, text, testId }: { fit: LocalModelFit; text: LocalModelsText; testId: string }) {
  const parts = (
    [
      ['ram', fit.ram],
      [fit.memoryKind === 'unified' ? 'unified' : 'vram', fit.vram],
      ['disk', fit.disk],
    ] as const
  ).filter(([, item]) => item.requiredBytes > 0)
  if (parts.length === 0) return null
  return (
    <p className="text-xs text-text-secondary" data-testid={testId}>
      {parts.map(([kind, item], index) => (
        <Fragment key={kind}>
          {index > 0 ? ' · ' : ''}
          <span className={item.met === false ? 'text-destructive' : undefined} data-met={String(item.met)}>
            {text.l(`requirement.${kind}`, { value: formatBytes(item.requiredBytes) })}
            {item.met === false
              ? text.l('requirement.unmet', { actual: formatBytes(item.actualBytes) ?? text.l('requirement.unknown') })
              : item.met === null
                ? text.l('requirement.actualUnknown')
                : ''}
          </span>
        </Fragment>
      ))}
    </p>
  )
}
