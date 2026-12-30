import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubFailureDetails,
  knowledgeHubFailureText,
  type KnowledgeHubFailure,
} from './knowledgeHubErrors'
import { formatClockTime } from './knowledgeHubScope'

/** One actionable line; request ID, version and raw codes stay behind the details toggle. */
export function KnowledgeHubFailureLine({
  failure,
  target,
  serverVersion,
  onRetry,
  retrying = false,
  testId = 'knowledge-hub-failure',
}: {
  failure: KnowledgeHubFailure
  target?: string
  serverVersion?: string
  onRetry?: () => void
  retrying?: boolean
  testId?: string
}) {
  const { t } = useTranslation('knowledgeHub')
  const details = knowledgeHubFailureDetails(failure, serverVersion)
  return (
    <div
      role="alert"
      data-testid={testId}
      data-failure-kind={failure.kind}
      className="rounded-lg bg-destructive/5 px-3 py-2 text-sm text-destructive [overflow-wrap:anywhere]"
    >
      <div className="flex items-start justify-between gap-3">
        <p>{knowledgeHubFailureText(t, failure, { target })}</p>
        {onRetry && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="shrink-0 max-md:min-h-11"
            disabled={retrying}
            onClick={onRetry}
          >
            {t('actions.retry')}
          </Button>
        )}
      </div>
      {details.length > 0 && (
        <details className="mt-1 text-xs">
          <summary className="cursor-pointer text-text-muted">{t('details.toggle')}</summary>
          <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-text-secondary">
            {details.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-text-muted">{t(`details.${label}`)}</dt>
                <dd className="min-w-0 break-all font-mono">{value}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  )
}

/** The last successful projection stays visible after an unreachable refresh. */
export function KnowledgeHubStaleNotice({
  failedAt,
  onRetry,
  retrying = false,
}: {
  failedAt: number
  onRetry: () => void
  retrying?: boolean
}) {
  const { t, i18n } = useTranslation('knowledgeHub')
  return (
    <div
      role="status"
      data-testid="knowledge-hub-stale"
      className="flex items-center gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm text-text-primary"
    >
      <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">
        {t('stale.notice', { time: formatClockTime(failedAt, i18n.language) })}
      </span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="shrink-0 max-md:min-h-11"
        disabled={retrying}
        onClick={onRetry}
        data-testid="knowledge-hub-stale-retry"
      >
        <RefreshCw aria-hidden="true" />
        {t('actions.retry')}
      </Button>
    </div>
  )
}
