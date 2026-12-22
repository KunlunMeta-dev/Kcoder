import { useRef, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import { activeWorkspaceName, serverHostLabel } from './knowledgeHubFormat'
import type { KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'

/** Connection facts and diagnostics, kept out of the main workspace. */
export function KnowledgeHubConnectionDetails({
  connection,
  targetName,
  onClose,
  onRefresh,
}: {
  connection: KnowledgeHubConnection
  targetName: string
  onClose: () => void
  onRefresh?: () => Promise<KnowledgeHubFailure | null | undefined>
}) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const refreshing = useRef(false)
  const [pending, setPending] = useState(false)
  const [refreshResult, setRefreshResult] = useState<KnowledgeHubFailure | null | undefined>(undefined)
  const refresh = async () => {
    if (!onRefresh || refreshing.current) return
    refreshing.current = true
    setPending(true)
    setRefreshResult(undefined)
    try { setRefreshResult(await onRefresh()) }
    finally {
      refreshing.current = false
      setPending(false)
    }
  }
  const formatTime = (value: number) =>
    new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(value)
  const rows: Array<[string, string]> = [
    [t('connection.server'), connection.baseUrl],
    [t('connection.account'), `${connection.principal.displayName} (${connection.principal.login})`],
    [t('connection.role'), connection.principal.role],
    [t('connection.workspace'), activeWorkspaceName(connection) ?? t('connection.noWorkspace')],
    [t('connection.state'), t(`connectionState.${connection.state}`)],
    [t('connection.target'), targetName],
    [t('connection.tokenStorage'), t(`connection.tokenStorage_${connection.tokenStorage}`)],
    [
      t('connection.serverVersion'),
      `${connection.serverIdentity.product} ${connection.serverIdentity.version} (API ${connection.serverIdentity.apiVersion})`,
    ],
  ]
  if (connection.lastSuccessAtMs) rows.push([t('connection.lastSignIn'), formatTime(connection.lastSuccessAtMs)])
  return (
    <ModalDialog
      title={serverHostLabel(connection.baseUrl)}
      testId="knowledge-hub-connection-details"
      pending={pending}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      {connection.insecureTransport && (
        <p
          className="mt-3 flex items-start gap-1.5 text-sm text-text-secondary"
          data-testid="knowledge-hub-connection-insecure"
        >
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          {t('login.insecureWarning')}
        </p>
      )}
      <dl className="mt-4 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-text-secondary">{label}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {refreshResult && <KnowledgeHubFailureLine failure={refreshResult} target={targetName} />}
      {refreshResult === null && (
        <p className="mt-3 text-sm text-text-secondary" role="status">{t('connection.capabilitiesRefreshed')}</p>
      )}
      {onRefresh && (
        <Button type="button" size="sm" variant="secondary" className="mt-4" disabled={pending}
          data-testid="knowledge-hub-connection-refresh" onClick={() => void refresh()}>
          <ButtonPendingContent pending={pending}>{t('connection.refreshCapabilities')}</ButtonPendingContent>
        </Button>
      )}
    </ModalDialog>
  )
}

/** Removing deletes the target's local record and token; the server account is untouched. */
export function KnowledgeHubRemoveDialog({
  connection,
  onClose,
  onConfirm,
}: {
  connection: KnowledgeHubConnection
  onClose: () => void
  onConfirm: () => Promise<KnowledgeHubFailure | null>
}) {
  const { t } = useTranslation('knowledgeHub')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const inFlight = useRef(false)
  return (
    <ModalDialog
      title={t('remove.title')}
      testId="knowledge-hub-remove-dialog"
      pending={pending}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <p className="mt-3 text-sm text-text-secondary">
        {t('remove.description', {
          server: serverHostLabel(connection.baseUrl),
          account: connection.principal.login,
        })}
      </p>
      {failure && (
        <div className="mt-3">
          <KnowledgeHubFailureLine failure={failure} />
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>
          {t('actions.cancel')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          className="relative"
          data-testid="knowledge-hub-remove-confirm"
          disabled={pending}
          onClick={async () => {
            if (inFlight.current) return
            inFlight.current = true
            setPending(true)
            const result = await onConfirm()
            inFlight.current = false
            setPending(false)
            setFailure(result)
          }}
        >
          <ButtonPendingContent pending={pending}>{t('remove.confirm')}</ButtonPendingContent>
        </Button>
      </div>
    </ModalDialog>
  )
}
