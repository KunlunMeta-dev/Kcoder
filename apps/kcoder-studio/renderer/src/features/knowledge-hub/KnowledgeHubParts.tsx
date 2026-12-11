import { Loader2 } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { KnowledgeHubDocumentStatusKind } from '@/kcoder/knowledgeHubApi'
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
