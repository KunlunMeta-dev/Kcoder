import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, Database, History, KeyRound, Plus, Search, Settings2, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { InputWithIcon } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import {
  knowledgeHubApi,
  type KnowledgeHubCapabilities,
  type KnowledgeHubConnection,
  type KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { knowledgeHubReadDenied } from '../../../../shared/knowledgeHubLogic'
import { useKnowledgeHubFence, viewScopeOf, type KnowledgeHubRequestFence } from './knowledgeHubScope'
import { KnowledgeHubFailureLine, KnowledgeHubStaleNotice } from './KnowledgeHubNotices'
import { LoadingLine, UnavailableReason } from './KnowledgeHubParts'
import { classificationLabel, deferEffect, operationAvailability } from './knowledgeHubFormat'
import { KnowledgeHubTabs } from './KnowledgeHubTabs'
import { KnowledgeHubDocuments } from './KnowledgeHubDocuments'
import { KnowledgeHubSearchTest } from './KnowledgeHubSearchTest'
import { KnowledgeHubChat } from './KnowledgeHubChat'
import { KnowledgeHubKbDetails } from './KnowledgeHubKbDetails'
import { KnowledgeHubDocumentDialog } from './KnowledgeHubDocumentDialog'
import { useRetainedPageVisible } from '@/components/layout/retainedPageState'
import { consumeKnowledgeHubOpenRequest, type KnowledgeHubOpenRequest } from './knowledgeHubOpenRequest'
import { KnowledgeHubKbDeleteDialog, KnowledgeHubKbFormDialog } from './KnowledgeHubKbDialogs'
import { KnowledgeHubConsole } from './KnowledgeHubConsole'
import { KnowledgeHubOperationsDialog } from './KnowledgeHubOperations'
import {
  assignableLevels,
  canCreateKnowledgeBase,
  writeAccess,
} from './knowledgeHubWrite'
import type { KnowledgeHubFeatures } from '@/kcoder/knowledgeHubApi'
import type { KnowledgeHubDocument } from '@/kcoder/knowledgeHubApi'
import type { KnowledgeHubRefreshState, RefreshKnowledgeHubCapabilities } from './useKnowledgeHubCapabilityRefresh'

type KbTab = 'documents' | 'search' | 'chat' | 'details'
type KbSelections = Partial<Record<'chat' | 'search', string[]>>

const KB_DELETE_POLL_MS = 4_000
const KB_DELETE_POLL_MAX_MS = 10 * 60_000

type WriteDialog =
  | { kind: 'create' }
  | { kind: 'edit'; kb: KnowledgeHubKnowledgeBase; capabilities: KnowledgeHubCapabilities | null }
  | { kind: 'delete'; kb: KnowledgeHubKnowledgeBase }
  | { kind: 'operations' }
  | null

/** Failures that mean the connection projection itself changed on the target. */
const CONNECTION_FAILURES = new Set(['sessionExpired', 'connectionMissing', 'revisionMismatch', 'passwordChangeRequired'])

type ConnectionViewProps = {
  serverId: string
  targetName: string
  connection: KnowledgeHubConnection
  features: KnowledgeHubFeatures | null
  featureReadFailed: boolean
  refreshState: KnowledgeHubRefreshState
  onRefreshCapabilities: RefreshKnowledgeHubCapabilities
  isTargetCurrent: () => boolean
  onConnectionsStale: () => Promise<void> | void
  onRelogin: () => void
  /** A citation to open in this connection and workspace; consumed once handled. */
  openRequest?: KnowledgeHubOpenRequest | null
}

export function KnowledgeHubConnectionView(props: ConnectionViewProps) {
  const { t } = useTranslation('knowledgeHub')
  const { connection, features, serverId, onConnectionsStale, onRelogin, onRefreshCapabilities } = props
  const visible = useRetainedPageVisible()
  const reloadConnection = useCallback(() => void onConnectionsStale(), [onConnectionsStale])
  if (connection.principal.mustChangePassword === true) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="knowledge-hub-password-gate">
        {connection.state === 'reloginRequired' ? (
          <div className="mx-auto max-w-lg space-y-3 p-5 text-sm text-text-secondary">
            <p>{t('relogin.banner')}</p>
            <Button type="button" variant="outline" onClick={onRelogin}>{t('relogin.action')}</Button>
          </div>
        ) : connection.state === 'active' && features?.console ? (
          visible && <KnowledgeHubConsole key={connection.revision} serverId={serverId} connection={connection}
            capabilities={null} kb={null} onRefresh={reloadConnection} />
        ) : (
          <div className="mx-auto max-w-lg space-y-3 p-5">
            <p role="status" className="text-sm text-text-secondary">{t('console.passwordRequired')}</p>
            {!features && !props.featureReadFailed ? <LoadingLine label={t('connections.loading')} /> : (
              <>
                <p className="text-sm text-text-secondary">{t('console.passwordUnavailable')}</p>
                {props.featureReadFailed && <Button type="button" variant="outline" onClick={() => void onRefreshCapabilities()}>
                  {t('actions.retry')}
                </Button>}
              </>
            )}
          </div>
        )}
      </div>
    )
  }
  const workspaceRole = connection.workspaces.find(item => item.id === connection.activeWorkspaceId)?.role
  const authority = JSON.stringify([serverId, connection.connectionId, connection.activeWorkspaceId,
    connection.state, connection.principal.userId, connection.principal.role, connection.principal.clearance, workspaceRole])
  return <KnowledgeHubConnectionContent key={authority} {...props} />
}

function KnowledgeHubConnectionContent({
  serverId, targetName, connection, features, refreshState, featureReadFailed, onRefreshCapabilities,
  isTargetCurrent, onConnectionsStale, onRelogin, openRequest = null,
}: ConnectionViewProps) {
  const { t } = useTranslation('knowledgeHub')
  const staleHandler = useRef(onConnectionsStale)
  useLayoutEffect(() => {
    staleHandler.current = onConnectionsStale
  })
  const issueFence = useKnowledgeHubFence(viewScopeOf(serverId, connection), isTargetCurrent, () =>
    staleHandler.current()
  )
  // Server-side grants can change without a new KCoder connection revision.
  const accessEpoch = useRef(0)
  const fence = useCallback((): KnowledgeHubRequestFence => {
    const epoch = accessEpoch.current
    const scope = issueFence()
    return {
      current: () => epoch === accessEpoch.current && scope.current(),
      accept: result => epoch === accessEpoch.current && scope.accept(result),
    }
  }, [issueFence])
  const active = connection.state === 'active'
  const [capabilityRead, setCapabilityRead] = useState<{
    revision: number; generation: number; consoleGeneration: number; value: KnowledgeHubCapabilities;
  } | null>(null)
  const capabilities = capabilityRead?.value ?? null
  const [kbs, setKbs] = useState<{
    revision: number; generation: number; items: KnowledgeHubKnowledgeBase[]; next: string | null;
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<{ failure: KnowledgeHubFailure; at: number } | null>(null)
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selections, setSelections] = useState(() => new Map<string, KbSelections>())
  // The tab survives switching knowledge bases, e.g. when a cited chunk opens another one.
  const [tab, setTab] = useState<KbTab>('documents')
  const [cited, setCited] = useState<{
    document: KnowledgeHubDocument
    chunkId: string
    chunkIndex: number
  } | null>(null)
  const ticket = useRef(0)
  const [writeDialog, setWriteDialog] = useState<WriteDialog>(null)
  const [kbGeneration, setKbGeneration] = useState(0)
  const [consoleGeneration, setConsoleGeneration] = useState(0)
  const [readDenied, setReadDenied] = useState<KnowledgeHubFailure | null>(null)

  const onFailure = useCallback((classified: KnowledgeHubFailure) => {
    if (CONNECTION_FAILURES.has(classified.kind)) staleHandler.current()
  }, [])

  const discardProtectedContent = useCallback(() => {
    ++accessEpoch.current
    ++ticket.current
    setSelectedId(null)
    setCited(null)
    setKbs(null)
    setWriteDialog(null)
    setLoading(false)
  }, [])
  const onReadFailure = useCallback((classified: KnowledgeHubFailure) => {
    if (knowledgeHubReadDenied(classified)) {
      discardProtectedContent()
      setReadDenied(classified)
      setKbGeneration(value => value + 1)
    }
    onFailure(classified)
  }, [discardProtectedContent, onFailure])

  const loadKbs = useCallback(
    async (cursor: string | null) => {
      const request = ++ticket.current
      const scope = fence()
      setLoading(true)
      try {
        const result = await knowledgeHubApi.listKbs(serverId, {
          connectionId: connection.connectionId,
          pageSize: 100,
          ...(cursor ? { cursor } : {}),
          ...(query ? { query } : {}),
        })
        if (request !== ticket.current || !scope.accept(result)) return
        setKbs(previous => ({
          revision: connection.revision,
          generation: kbGeneration,
          items: cursor && previous ? [...previous.items, ...result.items] : result.items,
          next: result.nextCursor ?? null,
        }))
        setFailure(null)
      } catch (cause) {
        if (request !== ticket.current || !scope.current()) return
        const classified = classifyKnowledgeHubFailure(cause)
        if (classified.kind === 'scopeChanged') return
        // Do not schedule another list request when the list itself was denied.
        if (knowledgeHubReadDenied(classified)) discardProtectedContent()
        setFailure({ failure: classified, at: Date.now() })
        onFailure(classified)
      } finally {
        if (request === ticket.current && scope.current()) setLoading(false)
      }
    },
    [connection.connectionId, connection.revision, discardProtectedContent, fence, kbGeneration, onFailure, query, serverId]
  )

  useEffect(() => {
    if (!active) return
    return deferEffect(() => void loadKbs(null))
  }, [active, connection.revision, kbGeneration, loadKbs])

  // A knowledge base being deleted disappears when the server finishes. Refresh the list
  // while one is listed and the page is visible, for a bounded time (then on demand only).
  const visible = useRetainedPageVisible()
  const deleting = kbs?.items.some(kb => kb.status === 'deleting') ?? false
  const deletingSince = useRef<number | null>(null)
  useEffect(() => {
    if (!deleting) {
      deletingSince.current = null
      return
    }
    deletingSince.current ??= Date.now()
    if (!active || !visible || loading || Date.now() - deletingSince.current > KB_DELETE_POLL_MAX_MS) return
    const timer = setTimeout(() => setKbGeneration(value => value + 1), KB_DELETE_POLL_MS)
    return () => clearTimeout(timer)
  }, [active, deleting, kbs, loading, visible])

  useEffect(() => {
    if (!active) return
    const scope = fence()
    let live = true
    knowledgeHubApi
      .capabilities(serverId, connection.connectionId)
      .then(result => {
        if (live && scope.accept(result)) setCapabilityRead({
          revision: connection.revision, generation: refreshState.generation,
          consoleGeneration, value: result.capabilities,
        })
      })
      .catch(() => {
        /* Capabilities are hints; every request is still authorized by the server. */
      })
    return () => { live = false }
  }, [active, refreshState.generation, connection.connectionId, connection.revision, consoleGeneration, fence, serverId])

  // Open a cited document at its chunk. The target authorizes the read again; the
  // request is consumed whether it succeeds or fails so it never replays later.
  const openId = openRequest?.id
  useEffect(() => {
    if (!openRequest || !active) return
    if (
      openRequest.connectionId !== connection.connectionId ||
      openRequest.workspaceId !== connection.activeWorkspaceId
    )
      return
    const request = openRequest
    return deferEffect(() => {
      consumeKnowledgeHubOpenRequest(request.id)
      setReadDenied(null)
      setSelectedId(request.kbId)
      const scope = fence()
      knowledgeHubApi
        .readKbDocument(serverId, request.connectionId, request.docId)
        .then(result => {
          if (!scope.accept(result)) return
          setCited({ document: result.document, chunkId: request.chunkId, chunkIndex: request.chunkIndex })
        })
        .catch(cause => {
          if (!scope.current()) return
          const classified = classifyKnowledgeHubFailure(cause)
          if (classified.kind === 'scopeChanged') return
          setFailure({ failure: classified, at: Date.now() })
          onReadFailure(classified)
        })
    })
    // The request identity drives this effect; the other values are read at that time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, active])

  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 300)
    return () => clearTimeout(timer)
  }, [filter])

  const items = kbs?.items ?? []
  // Wide layouts open the first knowledge base; narrow layouts keep the list in view.
  const [wide] = useState(() => window.matchMedia?.('(min-width: 768px)').matches === true)
  const effectiveId = selectedId ?? (wide && !readDenied ? (items[0]?.id ?? null) : null)
  const selected = items.find(item => item.id === effectiveId) ?? null
  const refreshConsole = useCallback(() => {
    const scope = fence()
    void Promise.resolve(staleHandler.current()).then(() => {
      if (!scope.current()) return
      setKbGeneration(previous => previous + 1)
      setConsoleGeneration(previous => previous + 1)
    })
  }, [fence])
  const consoleCapabilities = capabilityRead?.revision === connection.revision &&
    capabilityRead.generation === refreshState.generation && capabilityRead.consoleGeneration === consoleGeneration
    ? capabilityRead.value : null
  const consoleKb = kbs?.revision === connection.revision && kbs.generation === kbGeneration ? selected : null
  const canCreate = active && canCreateKnowledgeBase(features, connection, capabilities)
  const showOperations = () => setWriteDialog({ kind: 'operations' })

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="knowledge-hub-connection">
      {connection.state === 'reloginRequired' && (
        <div
          role="status"
          data-testid="knowledge-hub-relogin-banner"
          className="mx-5 mt-3 flex items-center gap-3 rounded-lg bg-warning/10 px-3 py-2 text-sm max-md:mx-3"
        >
          <KeyRound aria-hidden="true" className="size-4 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">{t('relogin.banner')}</span>
          <Button type="button" size="sm" variant="outline" data-testid="knowledge-hub-relogin" onClick={onRelogin}>
            {t('relogin.action')}
          </Button>
        </div>
      )}
      {connection.state === 'incompatible' && (
        <p className="mx-5 mt-3 rounded-lg bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {t('errors.unsupportedServer')}
        </p>
      )}
      {features?.console && connection.state === 'active' && visible && (
        <KnowledgeHubConsole key={JSON.stringify([serverId, connection.connectionId, connection.activeWorkspaceId, connection.revision])}
          serverId={serverId} connection={connection} capabilities={consoleCapabilities} kb={consoleKb} onRefresh={refreshConsole} />
      )}
      {readDenied && !failure && (
        <KnowledgeHubFailureLine failure={readDenied} target={targetName} testId="knowledge-hub-access-denied" />
      )}
      <div className="flex min-h-0 flex-1">
        <aside
          aria-label={t('kbs.label')}
          className={cn(
            'flex w-72 shrink-0 flex-col border-r border-border/50 max-md:w-full max-md:border-r-0',
            selected && 'max-md:hidden'
          )}
        >
          <div className="flex items-center gap-1.5 p-3">
            <label htmlFor="knowledge-hub-kb-filter" className="sr-only">
              {t('kbs.filter')}
            </label>
            <span className="min-w-0 flex-1">
              <InputWithIcon
                icon={<Search className="size-4" />}
                id="knowledge-hub-kb-filter"
                data-testid="knowledge-hub-kb-filter"
                className="mt-0 h-9"
                textSize="sm"
                placeholder={t('kbs.filter')}
                value={filter}
                maxLength={200}
                disabled={!active && kbs === null}
                onChange={event => setFilter(event.target.value)}
              />
            </span>
            {canCreate && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-9 w-9 shrink-0 max-md:h-11 max-md:w-11"
                aria-label={t('write.kb.createTitle')}
                title={t('write.kb.createTitle')}
                data-testid="knowledge-hub-kb-create"
                onClick={() => setWriteDialog({ kind: 'create' })}
              >
                <Plus aria-hidden="true" className="size-4" />
              </Button>
            )}
            {features?.write && active && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-9 w-9 shrink-0 max-md:h-11 max-md:w-11"
                aria-label={t('write.operations.title')}
                title={t('write.operations.title')}
                data-testid="knowledge-hub-operations-open"
                onClick={showOperations}
              >
                <History aria-hidden="true" className="size-4" />
              </Button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {failure &&
              (failure.failure.kind === 'unreachable' && kbs ? (
                <KnowledgeHubStaleNotice failedAt={failure.at} onRetry={() => void loadKbs(null)} retrying={loading} />
              ) : (
                <KnowledgeHubFailureLine
                  failure={failure.failure}
                  target={targetName}
                  serverVersion={connection.serverIdentity.version}
                  onRetry={() => void loadKbs(null)}
                  retrying={loading}
                />
              ))}
            {kbs === null ? (
              active ? (
                loading && <LoadingLine label={t('kbs.loading')} />
              ) : connection.state === 'reloginRequired' ? (
                <p className="px-2 py-6 text-center text-sm text-text-secondary">{t('relogin.empty')}</p>
              ) : null
            ) : items.length === 0 ? (
              <p className="px-2 py-6 text-center text-sm text-text-secondary" data-testid="knowledge-hub-kbs-empty">
                {query ? t('kbs.noMatches') : t('kbs.empty')}
              </p>
            ) : (
              <ul className="mt-1 space-y-0.5" data-testid="knowledge-hub-kb-list">
                {items.map(kb => (
                  <li key={kb.id}>
                    <button
                      type="button"
                      aria-current={kb.id === selected?.id ? 'true' : undefined}
                      data-testid={`knowledge-hub-kb-${kb.id}`}
                      className={cn(
                        'flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 max-md:min-h-11',
                        kb.id === selected?.id && 'bg-surface'
                      )}
                      onClick={() => { setReadDenied(null); setSelectedId(kb.id) }}
                    >
                      <Database aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-text-primary">{kb.name}</span>
                        <span className="block truncate text-xs text-text-muted">
                          {kb.status === 'deleting'
                            ? t('write.kb.deleting')
                            : `${t('kbs.documents', { count: kb.stats.documentCount })} · ${classificationLabel(capabilities?.classificationLevels, kb.classification)}`}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {kbs?.next && (
              <div className="flex justify-center py-2">
                <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void loadKbs(kbs.next)}>
                  {t('actions.loadMore')}
                </Button>
              </div>
            )}
          </div>
        </aside>
        <section className={cn('flex min-h-0 min-w-0 flex-1 flex-col', !selected && 'max-md:hidden')}>
          {selected ? (
            <KnowledgeHubKbPanel
              key={selected.id}
              serverId={serverId}
              connectionId={connection.connectionId}
              connectionRevision={connection.revision}
              featureReadFailed={featureReadFailed}
              refreshState={refreshState}
              onRefreshCapabilities={onRefreshCapabilities}
              workspaceId={connection.activeWorkspaceId ?? ''}
              connectionActive={active}
              kb={selected}
              kbs={items}
              selections={selections.get(selected.id)}
              onSelectionChange={(kind, ids) => setSelections(previous => (
                new Map(previous).set(selected.id, { ...previous.get(selected.id), [kind]: ids })
              ))}
              tab={tab}
              onTab={setTab}
              baseCapabilities={capabilities}
              fence={fence}
              targetName={targetName}
              onFailure={onFailure}
              onReadFailure={onReadFailure}
              onBack={() => setSelectedId(null)}
              features={features}
              levels={assignableLevels(capabilities, connection)}
              isTargetCurrent={isTargetCurrent}
              onKbChanged={() => setKbGeneration(value => value + 1)}
              onEdit={kbCapabilities => setWriteDialog({ kind: 'edit', kb: selected, capabilities: kbCapabilities })}
              onDelete={() => setWriteDialog({ kind: 'delete', kb: selected })}
              onShowOperations={showOperations}
            />
          ) : (
            kbs !== null &&
            items.length > 0 && (
              <p className="m-auto px-5 text-sm text-text-secondary" data-testid="knowledge-hub-pick-kb">
                {t('kbs.pick')}
              </p>
            )
          )}
        </section>
      </div>
      {cited && (
        <KnowledgeHubDocumentDialog
          serverId={serverId}
          connectionId={connection.connectionId}
          downloadAvailable={features?.console === true}
          document={cited.document}
          capabilities={capabilities}
          fence={fence}
          targetName={targetName}
          onFailure={onReadFailure}
          onClose={() => setCited(null)}
          focusChunk={{ chunkId: cited.chunkId, chunkIndex: cited.chunkIndex }}
        />
      )}
      {(writeDialog?.kind === 'create' || writeDialog?.kind === 'edit') && (
        <KnowledgeHubKbFormDialog
          serverId={serverId}
          connection={connection}
          capabilities={writeDialog.kind === 'edit' ? (writeDialog.capabilities ?? capabilities) : capabilities}
          kb={writeDialog.kind === 'edit' ? writeDialog.kb : undefined}
          supportsSettings={features?.kbSettings === true}
          supportsModels={features?.console === true && capabilities?.operations.models?.supported === true}
          isCurrent={isTargetCurrent}
          onClose={() => setWriteDialog(null)}
          onShowOperations={showOperations}
          onSaved={kb => {
            setWriteDialog(null)
            if (kb) { setReadDenied(null); setSelectedId(kb.id) }
            setKbGeneration(value => value + 1)
          }}
        />
      )}
      {writeDialog?.kind === 'delete' && (
        <KnowledgeHubKbDeleteDialog
          serverId={serverId}
          connectionId={connection.connectionId}
          kb={writeDialog.kb}
          isCurrent={isTargetCurrent}
          onClose={() => setWriteDialog(null)}
          onShowOperations={showOperations}
          onDeleted={() => {
            setWriteDialog(null)
            setSelectedId(null)
            setKbGeneration(value => value + 1)
          }}
        />
      )}
      {writeDialog?.kind === 'operations' && (
        <KnowledgeHubOperationsDialog
          serverId={serverId}
          connectionId={connection.connectionId}
          isCurrent={isTargetCurrent}
          onClose={() => setWriteDialog(null)}
          onReconciled={() => setKbGeneration(value => value + 1)}
        />
      )}
    </div>
  )
}

function KnowledgeHubKbPanel({
  serverId,
  connectionId,
  connectionRevision,
  refreshState,
  featureReadFailed,
  onRefreshCapabilities,
  workspaceId,
  connectionActive,
  kb,
  kbs,
  selections,
  onSelectionChange,
  tab,
  onTab,
  baseCapabilities,
  fence,
  targetName,
  onFailure,
  onReadFailure,
  onBack,
  features,
  levels,
  isTargetCurrent,
  onKbChanged,
  onEdit,
  onDelete,
  onShowOperations,
}: {
  features: KnowledgeHubFeatures | null
  levels: KnowledgeHubCapabilities['classificationLevels']
  isTargetCurrent: () => boolean
  onKbChanged: () => void
  onEdit: (capabilities: KnowledgeHubCapabilities | null) => void
  onDelete: () => void
  onShowOperations: () => void
  serverId: string
  connectionId: string
  connectionRevision: number
  featureReadFailed: boolean
  refreshState: KnowledgeHubRefreshState
  onRefreshCapabilities: RefreshKnowledgeHubCapabilities
  workspaceId: string
  connectionActive: boolean
  kb: KnowledgeHubKnowledgeBase
  kbs: KnowledgeHubKnowledgeBase[]
  selections?: KbSelections
  onSelectionChange: (kind: 'chat' | 'search', ids: string[]) => void
  tab: KbTab
  onTab: (tab: KbTab) => void
  baseCapabilities: KnowledgeHubCapabilities | null
  fence: () => KnowledgeHubRequestFence
  targetName: string
  onFailure: (failure: KnowledgeHubFailure) => void
  onReadFailure: (failure: KnowledgeHubFailure) => void
  onBack: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const [kbRead, setKbRead] = useState<{
    revision: number
    generation: number
    capabilities: KnowledgeHubCapabilities | null
  } | null>(null)
  const generation = refreshState.generation
  const currentRead = kbRead?.revision === connectionRevision && kbRead.generation === generation ? kbRead : null
  const kbCapabilities = currentRead?.capabilities ?? null
  useEffect(() => {
    if (!connectionActive) return
    const scope = fence()
    let live = true
    knowledgeHubApi
      .capabilities(serverId, connectionId, kb.id)
      .then(result => {
        if (live && scope.accept(result)) setKbRead({ revision: connectionRevision, generation, capabilities: result.capabilities })
      })
      .catch(cause => {
        if (!live || !scope.current()) return
        const failure = classifyKnowledgeHubFailure(cause)
        if (knowledgeHubReadDenied(failure)) onReadFailure(failure)
        else setKbRead({ revision: connectionRevision, generation, capabilities: null })
      })
    return () => { live = false }
  }, [generation, connectionActive, connectionId, connectionRevision, fence, kb.id, onReadFailure, serverId])
  const capabilities = kbCapabilities ?? baseCapabilities
  const documents = operationAvailability(capabilities, 'doc.read')
  const search = operationAvailability(capabilities, 'search')
  const chat = operationAvailability(capabilities, 'chat')
  // Write actions appear only when the target negotiated writes and the server grants them.
  const access = connectionActive
    ? writeAccess(features, capabilities, kbCapabilities?.kbAccess ?? kb.access)
    : { upload: false, edit: false, manage: false }
  const deleting = kb.status === 'deleting'
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-5 pt-4 max-md:px-3" data-testid="knowledge-hub-kb-panel">
      <div className="flex min-w-0 items-start gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="hidden h-8 w-8 shrink-0 max-md:flex max-md:h-11 max-md:w-11"
          aria-label={t('kbs.back')}
          onClick={onBack}
        >
          <ArrowLeft aria-hidden="true" />
        </Button>
        <div className="min-w-0">
          <h2 className="heading-sm truncate" data-testid="knowledge-hub-kb-title">
            {kb.name}
          </h2>
          {kb.description?.trim() && (
            <p className="mt-0.5 line-clamp-2 text-sm text-text-secondary">{kb.description}</p>
          )}
        </div>
        {access.manage && !deleting && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="knowledge-hub-kb-edit"
              onClick={() => onEdit(kbCapabilities)}
            >
              <Settings2 aria-hidden="true" className="size-4" />
              {t('write.kb.edit')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              data-testid="knowledge-hub-kb-delete-open"
              onClick={onDelete}
            >
              <Trash2 aria-hidden="true" className="size-4" />
              {t('write.kb.delete')}
            </Button>
          </div>
        )}
      </div>
      {deleting && (
        <p role="status" className="rounded-lg bg-surface px-3 py-2 text-sm text-text-secondary">
          {t('write.kb.deletingNotice')}
        </p>
      )}
      <KnowledgeHubTabs
        label={t('kbs.tabs')}
        idPrefix="knowledge-hub-kb-tab"
        value={tab}
        options={[
          { value: 'documents', label: t('tabs.documents') },
          { value: 'search', label: t('tabs.search') },
          { value: 'chat', label: t('tabs.chat') },
          { value: 'details', label: t('tabs.details') },
        ]}
        onChange={onTab}
      />
      <div
        role="tabpanel"
        id={`knowledge-hub-kb-tab-panel-${tab}`}
        aria-labelledby={`knowledge-hub-kb-tab-tab-${tab}`}
        className="flex min-h-0 flex-1 flex-col pb-3"
      >
        {tab === 'details' ? (
          <KnowledgeHubKbDetails kb={kb} capabilities={capabilities} />
        ) : !connectionActive ? (
          <p className="py-8 text-center text-sm text-text-secondary">{t('relogin.empty')}</p>
        ) : tab === 'documents' ? (
          documents.supported ? (
            <KnowledgeHubDocuments
              downloadAvailable={features?.console === true}
              serverId={serverId}
              connectionId={connectionId}
              kb={kb}
              capabilities={capabilities}
              fence={fence}
              active={tab === 'documents'}
              targetName={targetName}
              onFailure={onReadFailure}
              write={
                (access.upload || access.edit) && !deleting
                  ? { access, levels, isCurrent: isTargetCurrent, onShowOperations, onKbChanged }
                  : undefined
              }
            />
          ) : (
            <UnavailableReason availability={documents} />
          )
        ) : tab === 'chat' ? (
          chat.supported ? (
            <KnowledgeHubChat
              serverId={serverId}
              connectionId={connectionId}
              connectionRevision={connectionRevision}
              workspaceId={workspaceId}
              kb={kb}
              kbs={kbs}
              selectedKbIds={selections?.chat}
              onSelectionChange={ids => onSelectionChange('chat', ids)}
              retrySupported={kbCapabilities?.operations['chat.retryTurn']?.supported === true}
              fence={fence}
              targetName={targetName}
              onFailure={onFailure}
            />
          ) : (
            <UnavailableReason availability={chat} />
          )
        ) : search.supported ? (
          <KnowledgeHubSearchTest
            features={features}
            kbCapabilities={kbCapabilities}
            capabilityReadFailed={featureReadFailed || Boolean(currentRead && !kbCapabilities)}
            refreshState={refreshState}
            onRefreshCapabilities={onRefreshCapabilities}
            serverId={serverId}
            connectionId={connectionId}
            kb={kb}
            kbs={kbs}
            selectedKbIds={selections?.search}
            onSelectionChange={ids => onSelectionChange('search', ids)}
            capabilities={capabilities}
            fence={fence}
            targetName={targetName}
            onFailure={onReadFailure}
          />
        ) : (
          <UnavailableReason availability={search} />
        )}
      </div>
    </div>
  )
}
