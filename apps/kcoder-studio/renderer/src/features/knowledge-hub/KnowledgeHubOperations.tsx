import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { knowledgeHubWriteApi, type KnowledgeHubOperation } from '@/kcoder/knowledgeHubApi'
import {
  classifyKnowledgeHubFailure,
  knowledgeHubFailureText,
  knowledgeHubStoredFailure,
  type KnowledgeHubFailure,
} from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { LoadingLine } from './KnowledgeHubParts'
import { deferEffect, formatBytes } from './knowledgeHubFormat'

/** A write whose answer was lost: say so plainly and point to the reconcile action. */
export function KnowledgeHubUnknownOutcome({
  onShowOperations,
  className,
}: {
  onShowOperations: () => void
  className?: string
}) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <div
      role="status"
      data-testid="knowledge-hub-unknown-outcome"
      className={cn('flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm', className)}
    >
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">{t('write.unknownOutcome')}</span>
      <Button type="button" size="sm" variant="outline" onClick={onShowOperations}>
        {t('write.operations.open')}
      </Button>
    </div>
  )
}

function stateTone(operation: KnowledgeHubOperation): string {
  switch (operation.state) {
    case 'accepted':
      return 'bg-success/10 text-success'
    case 'duplicate':
      return 'bg-text-muted/10 text-text-secondary'
    case 'rejected':
      return 'bg-destructive/10 text-destructive'
    case 'reconciled':
      return operation.outcome === 'applied'
        ? 'bg-success/10 text-success'
        : 'bg-text-muted/10 text-text-secondary'
    default:
      return 'bg-warning/10 text-text-primary'
  }
}

/**
 * Recent writes journaled on the run target for this connection. Operations whose answer
 * was lost stay `unknown` until the user reconciles them; reconciliation reads the server
 * and never sends the change again.
 */
export function KnowledgeHubOperationsDialog({
  serverId,
  connectionId,
  isCurrent,
  onClose,
  onReconciled,
}: {
  serverId: string
  connectionId: string
  isCurrent: () => boolean
  onClose: () => void
  /** The server state changed what the workspace shows; reload projections. */
  onReconciled: () => void
}) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const [items, setItems] = useState<KnowledgeHubOperation[] | null>(null)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const ticket = useRef(0)
  const load = useCallback(async () => {
    const request = ++ticket.current
    setFailure(null)
    try {
      const result = await knowledgeHubWriteApi.operations(serverId, { connectionId, limit: 50 })
      if (request !== ticket.current || !isCurrent() || result.connectionId !== connectionId) return
      setItems(result.items)
    } catch (cause) {
      if (request !== ticket.current || !isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      if (classified.kind !== 'scopeChanged') setFailure(classified)
    }
  }, [connectionId, isCurrent, serverId])
  useEffect(() => deferEffect(() => void load()), [load])
  const reconcile = async (operation: KnowledgeHubOperation) => {
    if (busy) return
    setBusy(operation.operationId)
    setFailure(null)
    try {
      const result = await knowledgeHubWriteApi.reconcile(serverId, connectionId, operation.operationId)
      if (!isCurrent()) return
      setItems(previous =>
        previous?.map(item => (item.operationId === result.operation.operationId ? result.operation : item)) ??
        previous
      )
      onReconciled()
    } catch (cause) {
      if (!isCurrent()) return
      const classified = classifyKnowledgeHubFailure(cause)
      if (classified.kind !== 'scopeChanged') setFailure(classified)
    } finally {
      if (isCurrent()) setBusy(null)
    }
  }
  const time = (value: number) =>
    new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short' }).format(value)
  const open = items?.filter(item => item.state === 'unknown' || item.state === 'sending').length ?? 0
  return (
    <ModalDialog
      title={t('write.operations.title')}
      testId="knowledge-hub-operations"
      wide
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <p className="mt-2 text-sm text-text-secondary">
        {open > 0 ? t('write.operations.openCount', { count: open }) : t('write.operations.hint')}
      </p>
      {failure && (
        <div className="mt-3">
          <KnowledgeHubFailureLine failure={failure} onRetry={() => void load()} />
        </div>
      )}
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
        {items === null ? (
          !failure && <LoadingLine label={t('write.operations.loading')} />
        ) : items.length === 0 ? (
          <p className="py-8 text-center text-sm text-text-secondary">{t('write.operations.empty')}</p>
        ) : (
          <ul className="divide-y divide-border/60" data-testid="knowledge-hub-operation-list">
            {items.map(operation => {
              const unresolved = operation.state === 'unknown' || operation.state === 'sending'
              const label =
                operation.label ??
                operation.source?.relativePath ??
                operation.source?.fileName ??
                operation.target.docId ??
                operation.target.kbId ??
                ''
              return (
                <li
                  key={operation.operationId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5"
                  data-testid={`knowledge-hub-operation-${operation.state}`}
                >
                  <span className="min-w-0 flex-1 basis-64">
                    <span className="block truncate text-sm text-text-primary">
                      {t(`write.operations.kind.${operation.kind}`)}
                      {label ? ` · ${label}` : ''}
                    </span>
                    <span className="block truncate text-xs text-text-muted">
                      {time(operation.createdAtMs)}
                      {operation.source?.size ? ` · ${formatBytes(operation.source.size, i18n.language)}` : ''}
                      {operation.attempts > 1 ? ` · ${t('write.operations.attempts', { count: operation.attempts })}` : ''}
                      {operation.error && operation.state === 'rejected'
                        ? ` · ${knowledgeHubFailureText(t, knowledgeHubStoredFailure(operation.error))}`
                        : ''}
                    </span>
                    {operation.error && operation.state === 'rejected' && (
                      // The server's own wording and identifiers stay behind a disclosure.
                      <details className="mt-0.5 text-xs text-text-muted">
                        <summary className="cursor-pointer select-none">{t('write.operations.details')}</summary>
                        <span className="mt-1 block break-words font-mono">
                          {[operation.error.code, operation.error.reason, operation.error.message, operation.error.requestId]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </details>
                    )}
                  </span>
                  <span
                    className={cn('whitespace-nowrap rounded-full px-2 py-0.5 text-xs', stateTone(operation))}
                  >
                    {operation.state === 'reconciled' && operation.outcome
                      ? t(`write.operations.outcome.${operation.outcome}`)
                      : t(`write.operations.state.${operation.state}`)}
                  </span>
                  {unresolved && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="relative"
                      data-testid="knowledge-hub-operation-reconcile"
                      disabled={busy !== null}
                      onClick={() => void reconcile(operation)}
                    >
                      <ButtonPendingContent pending={busy === operation.operationId}>
                        {t('write.operations.reconcile')}
                      </ButtonPendingContent>
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </ModalDialog>
  )
}
