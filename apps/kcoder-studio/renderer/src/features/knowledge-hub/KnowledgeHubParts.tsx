import { AlertTriangle, Loader2 } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { KnowledgeHubDocument, KnowledgeHubDocumentStatusKind } from '@/kcoder/knowledgeHubApi'
import { isTerminalDocumentStatus } from './knowledgeHubPolling'
import type { OperationAvailability } from './knowledgeHubFormat'

export function UnavailableReason({ availability }: { availability: OperationAvailability }) {
  const { t } = useTranslation('knowledgeHub')
  if (availability.supported) return null
  return (
    <p className="py-8 text-center text-sm text-text-secondary" data-testid="knowledge-hub-unavailable">
      {t(availability.reasonKey)}
    </p>
  )
}

export function DocumentStatusChip({
  status,
  title,
}: {
  status: KnowledgeHubDocumentStatusKind
  title?: string
}) {
  const { t } = useTranslation('knowledgeHub')
  const pending = !isTerminalDocumentStatus(status)
  return (
    <span
      title={title}
      data-status={status}
      className={cn(
        'inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs',
        status === 'ready' && 'bg-success/10 text-success',
        status === 'failed' && 'bg-destructive/10 text-destructive',
        pending && 'bg-warning/10 text-text-primary',
        (status === 'cancelled' || status === 'unknown') && 'bg-text-muted/10 text-text-secondary'
      )}
    >
      {pending && <Loader2 aria-hidden="true" className="size-3 animate-spin" />}
      {t(`docStatus.${status}`)}
    </span>
  )
}

export function LoadingLine({ label }: { label: string }) {
  return (
    <p
      role="status"
      className="flex items-center justify-center gap-2 py-8 text-sm text-text-secondary"
      data-testid="knowledge-hub-loading"
    >
      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
      {label}
    </p>
  )
}

export function DocumentWarningBadge({ count }: { count: number }) {
  const { t } = useTranslation('knowledgeHub')
  if (!count) return null
  const label = t('documents.warningCount', { count })
  return (
    <span className="inline-flex shrink-0 text-warning" role="img" aria-label={label} title={label}>
      <AlertTriangle aria-hidden="true" className="size-3.5" />
    </span>
  )
}

export function DocumentWarnings({ warnings }: { warnings: KnowledgeHubDocument['warnings'] }) {
  const { t } = useTranslation('knowledgeHub')
  if (!warnings?.length) return null
  const codes = new Set(warnings.map(({ code }) =>
    code === 'image_processing_failed' || code === 'image_limit_reached' ? code : 'other'
  ))
  return (
    <aside aria-label={t('documents.warningsTitle')} className="mt-2 flex gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm">
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
      <ul className="min-w-0 space-y-1 text-text-primary">
        {[...codes].map(code => <li key={code}>{t(`documents.warningCodes.${code}`)}</li>)}
      </ul>
    </aside>
  )
}
