import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Monitor } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { WorkspacePageHeader } from '@/components/layout/WorkspacePageHeader'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { currentHostDeviceId } from '@/features/runtime-target/currentHostTarget'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { usePluginTargetScope } from '@/kcoder/usePluginTargetScope'
import { knowledgeHubApi, type KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import {
  isOpenKnowledgeHubConnection,
  pickKnowledgeHubConnection,
  useKnowledgeHubConnections,
} from './useKnowledgeHubConnections'
import { classifyKnowledgeHubFailure, knowledgeHubFailureText, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubGate, KnowledgeHubUpgradeRequired } from './KnowledgeHubGate'
import { KnowledgeHubLoginDialog, type KnowledgeHubLoginMode } from './KnowledgeHubLoginDialog'
import { KnowledgeHubSourceSwitcher } from './KnowledgeHubSourceSwitcher'
import { KnowledgeHubConnectionDetails, KnowledgeHubRemoveDialog } from './KnowledgeHubConnectionDialogs'
import { KnowledgeHubConnectionView } from './KnowledgeHubConnectionView'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { LoadingLine } from './KnowledgeHubParts'
import { consumeKnowledgeHubOpenRequest, useKnowledgeHubOpenRequest } from './knowledgeHubOpenRequest'
import { deferEffect } from './knowledgeHubFormat'
import { useKnowledgeHubFeatures } from './knowledgeHubWrite'
import { useKnowledgeHubCapabilityRefresh } from './useKnowledgeHubCapabilityRefresh'

const STORAGE_PREFIX = 'kcoder.knowledgeHub.connection:'

/** The last viewed connection is a per-client view preference, never authority. */
function readRemembered(serverId: string): string | null {
  try {
    return window.localStorage.getItem(STORAGE_PREFIX + serverId)
  } catch {
    return null
  }
}

function writeRemembered(serverId: string, connectionId: string) {
  try {
    window.localStorage.setItem(STORAGE_PREFIX + serverId, connectionId)
  } catch {
    /* Storage is optional; the default selection still works. */
  }
}

export function KnowledgeHubWorkspace() {
  const { t } = useTranslation('knowledgeHub')
  const { state } = useWorkbench()
  const [requested, setRequested] = useState<string | null>(null)
  const openRequest = useKnowledgeHubOpenRequest()
  // A citation opens on its own runtime target; an unknown target drops the request.
  useEffect(() => {
    if (!openRequest) return
    return deferEffect(() => {
      if (state.devices.some(device => device.device_id === openRequest.serverId))
        setRequested(openRequest.serverId)
      else if (state.devices.length > 0) consumeKnowledgeHubOpenRequest(openRequest.id)
    })
  }, [openRequest, state.devices])
  const serverId = state.devices.some(device => device.device_id === requested)
    ? requested!
    : currentHostDeviceId(state.devices) || ''
  const scope = usePluginTargetScope(serverId)
  const targetName = state.devices.find(device => device.device_id === serverId)?.name ?? serverId
  const targetSelect =
    state.devices.length > 1 ? (
      <SettingsSelect
        density="compact"
        icon={<Monitor />}
        aria-label={t('target')}
        data-testid="knowledge-hub-target"
        value={serverId}
        onChange={event => setRequested(event.target.value)}
      >
        {state.devices.map(device => (
          <option key={device.device_id} value={device.device_id}>
            {device.name}
          </option>
        ))}
      </SettingsSelect>
    ) : null
  return (
    <main
      data-testid="knowledge-hub-workspace"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-text-primary max-md:min-h-dvh"
    >
      {serverId ? (
        <KnowledgeHubTarget
          key={scope.key}
          serverId={serverId}
          targetName={targetName}
          isTargetCurrent={scope.isCurrent}
          targetSelect={targetSelect}
        />
      ) : (
        <>
          <WorkspacePageHeader title={t('title')} backTestId="knowledge-hub-back" />
          <p className="p-5 text-sm text-text-secondary">{t('errors.targetRequired')}</p>
        </>
      )}
    </main>
  )
}

type Dialog =
  | { kind: 'login'; mode: KnowledgeHubLoginMode }
  | { kind: 'details'; connectionId: string }
  | { kind: 'remove'; connection: KnowledgeHubConnection }
  | null

function KnowledgeHubTarget({
  serverId,
  targetName,
  isTargetCurrent: targetCurrent,
  targetSelect,
}: {
  serverId: string
  targetName: string
  isTargetCurrent: () => boolean
  targetSelect: ReactNode
}) {
  const { t } = useTranslation('knowledgeHub')
  // Fences read the latest target lifetime without restarting every request effect.
  const targetLifetime = useRef(targetCurrent)
  useLayoutEffect(() => {
    targetLifetime.current = targetCurrent
  })
  const isTargetCurrent = useCallback(() => targetLifetime.current(), [])
  const hub = useKnowledgeHubConnections(serverId, isTargetCurrent)
  const [remembered, setRemembered] = useState(() => readRemembered(serverId))
  const [dialog, setDialog] = useState<Dialog>(null)
  const [notice, setNotice] = useState<{ text: string; failure?: KnowledgeHubFailure } | null>(null)
  const [busy, setBusy] = useState(false)
  const openRequest = useKnowledgeHubOpenRequest()
  const citation = openRequest?.serverId === serverId ? openRequest : null
  const active = pickKnowledgeHubConnection(
    hub.connections,
    citation?.connectionId ?? remembered
  )
  const { reload, applyConnection, forgetConnection } = hub
  const { refresh: refreshConnection, stateFor } = useKnowledgeHubCapabilityRefresh(serverId, isTargetCurrent, reload)
  const refreshState = stateFor(active?.connectionId)
  const [featureRetry, setFeatureRetry] = useState(0)
  const negotiation = useKnowledgeHubFeatures(serverId, active?.revision, featureRetry)
  const features = negotiation ?? null
  const refreshActive = useCallback((automatic = false) => {
    if (!active) return Promise.resolve(undefined)
    if (!features?.queryRewrite) {
      if (!automatic && negotiation === null) setFeatureRetry(count => count + 1)
      return Promise.resolve(undefined)
    }
    return refreshConnection(active, automatic)
  }, [active, features?.queryRewrite, negotiation, refreshConnection])
  const detailConnection = dialog?.kind === 'details'
    ? hub.connections.find(item => item.connectionId === dialog.connectionId)
    : undefined

  const remember = useCallback(
    (connectionId: string) => {
      setRemembered(connectionId)
      writeRemembered(serverId, connectionId)
    },
    [serverId]
  )
  const reportFailure = (cause: unknown, showNotice = true) => {
    if (!isTargetCurrent()) return null
    const failure = classifyKnowledgeHubFailure(cause)
    if (failure.kind === 'scopeChanged') return null
    if (showNotice) setNotice({ text: knowledgeHubFailureText(t, failure, { target: targetName }), failure })
    // Revision conflicts and lost receipts reconcile from the target's records.
    void reload()
    return failure
  }
  const signOut = async (connection: KnowledgeHubConnection) => {
    setBusy(true)
    setNotice(null)
    try {
      const result = await knowledgeHubApi.logout(serverId, connection.connectionId, connection.revision)
      if (!isTargetCurrent()) return
      applyConnection(result.connection)
      setNotice({ text: result.serverConfirmed ? t('signOut.done') : t('signOut.unconfirmed') })
    } catch (cause) {
      reportFailure(cause)
    } finally {
      if (isTargetCurrent()) setBusy(false)
    }
  }
  const selectWorkspace = async (connection: KnowledgeHubConnection, workspaceId: string) => {
    if (connection.principal.mustChangePassword || workspaceId === connection.activeWorkspaceId) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await knowledgeHubApi.selectWorkspace(
        serverId,
        connection.connectionId,
        workspaceId,
        connection.revision
      )
      if (isTargetCurrent()) applyConnection(result.connection)
    } catch (cause) {
      reportFailure(cause)
    } finally {
      if (isTargetCurrent()) setBusy(false)
    }
  }
  const remove = async (connection: KnowledgeHubConnection): Promise<KnowledgeHubFailure | null> => {
    try {
      const result = await knowledgeHubApi.remove(serverId, connection.connectionId, connection.revision)
      if (!isTargetCurrent()) return null
      forgetConnection(connection.connectionId)
      setDialog(null)
      setNotice({ text: result.serverConfirmed ? t('remove.done') : t('signOut.unconfirmed') })
      return null
    } catch (cause) {
      return reportFailure(cause, false)
    }
  }

  // Route a citation to its connection and workspace; the connection view opens the chunk.
  const citationId = citation?.id
  const switchedFor = useRef<number | null>(null)
  useEffect(() => {
    if (!citation || hub.phase !== 'ready' || busy) return
    return deferEffect(() => {
      const connection = hub.connections.find(item => item.connectionId === citation.connectionId)
      const fail = (text: string) => {
        consumeKnowledgeHubOpenRequest(citation.id)
        setNotice({ text })
      }
      if (!connection) return fail(t('citationOpen.connectionRemoved'))
      if (connection.state !== 'active') return fail(t('citationOpen.signedOut'))
      if (remembered !== connection.connectionId) remember(connection.connectionId)
      if (connection.principal.mustChangePassword) return
      if (connection.activeWorkspaceId === citation.workspaceId) return
      if (!connection.workspaces.some(workspace => workspace.id === citation.workspaceId))
        return fail(t('citationOpen.noAccess'))
      // Switch at most once per request; a failed switch already shows its own notice.
      if (switchedFor.current === citation.id) return consumeKnowledgeHubOpenRequest(citation.id)
      switchedFor.current = citation.id
      void selectWorkspace(connection, citation.workspaceId)
    })
    // Re-evaluated when the request, the projection or the busy state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [citationId, hub.phase, hub.connections, busy])

  const signedOut = hub.connections.filter(item => !isOpenKnowledgeHubConnection(item))
  const passwordGate = active?.principal.mustChangePassword === true
  const showSwitcher = hub.phase === 'ready' && active !== null && !passwordGate
  return (
    <>
      <WorkspacePageHeader
        title={t('title')}
        backTestId="knowledge-hub-back"
        actions={
          <>
            {targetSelect}
            {passwordGate && active && (
              <Button type="button" size="sm" variant="outline" disabled={busy}
                onClick={() => void signOut(active)}>{t('switcher.signOut')}</Button>
            )}
            {showSwitcher && (
              <KnowledgeHubSourceSwitcher
                connections={hub.connections.filter(isOpenKnowledgeHubConnection)}
                active={active}
                disabled={busy}
                onSelectConnection={remember}
                onSelectWorkspace={workspaceId => void selectWorkspace(active, workspaceId)}
                onAddServer={() => setDialog({ kind: 'login', mode: { kind: 'add' } })}
                onShowDetails={() => setDialog({ kind: 'details', connectionId: active.connectionId })}
                onSignOut={() => void signOut(active)}
                onRemove={() => setDialog({ kind: 'remove', connection: active })}
              />
            )}
          </>
        }
      />
      {!passwordGate && notice && (
        <div className="mx-5 mt-3 max-md:mx-3" data-testid="knowledge-hub-notice">
          {notice.failure ? (
            <KnowledgeHubFailureLine failure={notice.failure} target={targetName} />
          ) : (
            <p role="status" className="rounded-lg bg-surface px-3 py-2 text-sm text-text-secondary">
              {notice.text}
            </p>
          )}
        </div>
      )}
      {hub.phase === 'ready' && hub.failure && (
        <div className="mx-5 mt-3 max-md:mx-3">
          <KnowledgeHubFailureLine failure={hub.failure} target={targetName} onRetry={() => void reload()} />
        </div>
      )}
      {hub.phase === 'loading' ? (
        <LoadingLine label={t('connections.loading')} />
      ) : hub.phase === 'unsupported' ? (
        <KnowledgeHubUpgradeRequired />
      ) : hub.phase === 'failed' && hub.failure ? (
        <div className="mx-auto mt-10 w-full max-w-[520px] px-5">
          <KnowledgeHubFailureLine failure={hub.failure} target={targetName} onRetry={() => void reload()} />
        </div>
      ) : active ? (
        <KnowledgeHubConnectionView
          key={`${active.connectionId}:${active.activeWorkspaceId ?? ''}`}
          serverId={serverId}
          targetName={targetName}
          connection={active}
          features={features}
          featureReadFailed={negotiation === null}
          refreshState={refreshState}
          onRefreshCapabilities={refreshActive}
          isTargetCurrent={isTargetCurrent}
          onConnectionsStale={reload}
          onRelogin={() => setDialog({ kind: 'login', mode: { kind: 'relogin', connection: active } })}
          openRequest={citation}
        />
      ) : (
        <KnowledgeHubGate
          signedOut={signedOut}
          onConnect={() => setDialog({ kind: 'login', mode: { kind: 'add' } })}
          onSignIn={connection => setDialog({ kind: 'login', mode: { kind: 'relogin', connection } })}
          onRemove={connection => setDialog({ kind: 'remove', connection })}
        />
      )}
      {dialog?.kind === 'login' && (
        <KnowledgeHubLoginDialog
          serverId={serverId}
          targetName={targetName}
          mode={dialog.mode}
          isCurrent={isTargetCurrent}
          onClose={() => setDialog(null)}
          onUnknownOutcome={() => void reload()}
          onSignedIn={connection => {
            applyConnection(connection)
            remember(connection.connectionId)
            setNotice(null)
            setDialog(null)
          }}
        />
      )}
      {!passwordGate && detailConnection && (
        <KnowledgeHubConnectionDetails
          connection={detailConnection}
          targetName={targetName}
          onClose={() => setDialog(null)}
          onRefresh={features?.queryRewrite && detailConnection.state === 'active'
            ? () => refreshConnection(detailConnection)
            : undefined}
        />
      )}
      {!passwordGate && dialog?.kind === 'remove' && (
        <KnowledgeHubRemoveDialog
          connection={dialog.connection}
          onClose={() => setDialog(null)}
          onConfirm={() => remove(dialog.connection)}
        />
      )}
    </>
  )
}
