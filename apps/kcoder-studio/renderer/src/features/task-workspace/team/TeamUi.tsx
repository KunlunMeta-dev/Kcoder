import { useEffect, useRef, type ReactNode, type SelectHTMLAttributes } from 'react'
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  CircleHelp,
  type LucideIcon,
} from 'lucide-react'
import { DependencyStagesIcon } from './TeamIcons'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import styles from './TeamWorkbench.module.css'

export const actionClass =
  'h-auto min-h-11 max-w-full whitespace-normal py-2 [overflow-wrap:anywhere] md:min-h-8 md:py-1.5'
export const fieldClass =
  'w-full min-w-0 min-h-11 rounded-lg border border-text-primary/10 bg-background px-3 py-2 text-base text-text-primary placeholder:text-text-muted hover:border-text-primary/20 focus-visible:border-focus md:min-h-9 md:text-sm'

export function TeamSelect({
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { 'aria-label': string }) {
  return (
    <span className={styles.picker}>
      <SettingsSelect
        {...props}
        density="compact"
        surfaceClassName="h-auto min-h-9 w-full rounded-lg border-text-primary/10 bg-background px-3 py-2 shadow-none"
      >
        {children}
      </SettingsSelect>
    </span>
  )
}

export function SectionSummary({
  icon: Icon,
  children,
}: {
  icon: LucideIcon
  children: ReactNode
}) {
  return (
    <summary className="list-none text-base font-medium text-text-primary">
      <Icon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
      <span className="min-w-0 flex-1">{children}</span>
      <ChevronDown
        aria-hidden="true"
        className="size-4 shrink-0 text-text-secondary transition-transform duration-base"
      />
    </summary>
  )
}

export function Notice({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  const Icon = alert ? AlertCircle : CircleHelp
  return (
    <div
      role={alert ? 'alert' : 'status'}
      className={cn(
        'flex min-w-0 items-start gap-2 rounded-lg px-3 py-2 text-sm',
        alert ? 'bg-warning/10 text-text-primary' : 'bg-surface text-text-secondary'
      )}
    >
      <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', alert && 'text-warning')} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

export function Decision({
  label,
  heading,
  description,
  onConfirm,
  onCancel,
  children,
  danger = false,
  disabled,
  icon: Icon,
  confirmLabel,
  cancelLabel,
}: {
  label: string
  heading: ReactNode
  description: ReactNode
  children?: ReactNode
  danger?: boolean
  disabled?: boolean
  icon: LucideIcon
  onConfirm: () => void
  onCancel: () => void
  confirmLabel?: string
  cancelLabel?: string
}) {
  const { t } = useTranslation('taskWorkspace')
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    cancel.current?.focus()
  }, [])
  return (
    <div
      role="group"
      aria-label={label}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onCancel()
        }
      }}
      className={cn(
        styles.decision,
        'min-w-0 rounded-xl border border-text-primary/10 bg-surface p-4'
      )}
    >
      <div className={styles.decisionLayout}>
        <span
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-lg border border-text-primary/10 bg-background',
            danger && 'text-destructive'
          )}
        >
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div className={cn(styles.decisionCopy, 'min-w-0 space-y-1')}>
          <h4 className="text-base font-semibold">{heading}</h4>
          <p className="text-sm leading-relaxed text-text-secondary">{description}</p>
        </div>
        <div className={styles.decisionDetails}>{children}</div>
        <div className={styles.decisionActions}>
          <Button ref={cancel} className={actionClass} variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel ?? t('team.cancel')}
          </Button>
          <Button
            size="sm"
            className={actionClass}
            variant={danger ? 'destructive' : 'default'}
            disabled={disabled}
            onClick={onConfirm}
          >
            <Check aria-hidden="true" />
            {confirmLabel ?? t('team.confirm')}
          </Button>
        </div>
      </div>
    </div>
  )
}

// A validated order may contain independent nodes. Keep these in one column
// instead of drawing arbitrary dependency arrows between them.
export function OrderView({
  stages,
  labels,
  preview,
}: {
  stages: string[][]
  labels: Map<string, string>
  preview?: boolean
}) {
  const { t } = useTranslation('taskWorkspace')
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center gap-2 text-sm font-medium">
        <DependencyStagesIcon className="size-4 text-text-secondary" aria-hidden="true" />
        {t(preview ? 'team.preview' : 'team.order')}
      </div>
      <ol className="flex min-w-0 flex-wrap items-center gap-2">
        {stages.map((stage, i) => (
          <li key={stage[0]} className="flex min-w-0 max-w-full items-center gap-2">
            {i > 0 && <ArrowRight className="size-4 shrink-0 text-text-muted" aria-hidden="true" />}
            <div className="flex min-w-0 flex-col gap-1.5">
              {stage.length > 1 && (
                <span className="text-xs text-text-secondary">{t('team.parallel')}</span>
              )}
              {stage.map(id => (
                <span
                  key={id}
                  className="min-w-0 rounded-lg border border-text-primary/10 bg-background px-3 py-1.5 text-sm"
                >
                  {labels.get(id) ?? id}
                </span>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}
