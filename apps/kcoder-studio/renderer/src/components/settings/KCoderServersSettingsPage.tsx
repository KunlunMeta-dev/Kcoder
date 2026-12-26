import { NativeRemoteOperationWorkspace } from '@/features/remote-capabilities/NativeRemoteOperationWorkspace'
import { NativeRemoteCapabilityCatalog } from '@/features/remote-capabilities/NativeRemoteCapabilityCatalog'
import { gatewayServerLabel } from '@/kcoder/gatewayServerLabel'
import { CheckCircle2, Laptop, Loader2, Pencil, Plus, Server, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { useConfigurationPublication } from '@/hooks/useConfigurationPublication'
import { isConfigurationPublicationUnconfirmed } from '@/kcoder/configurationPublication'
import {
  fetchGatewayServersWithHealth,
  fetchGatewayServers,
  GatewayRpcError,
  removeGatewayServer,
  saveGatewayServer,
  testGatewayServer,
  type GatewayServer,
} from '@/kcoder/gatewayRpc'
import { RuntimeTargetConfirmDialog } from './RuntimeTargetConfirmDialog'
import { RuntimeTargetEditor } from './RuntimeTargetEditor'
import { PeerSshEnrollment } from './PeerSshEnrollment'
import { WorkspaceHandoverAction } from '@/features/local-runtime/WorkspaceHandoverAction'
import { KCoderAccountLogin } from './KCoderAccountLogin'
import { KCoderAccountManagement } from './KCoderAccountManagement'
import { KCoderOrganizationManagement } from './KCoderOrganizationManagement'
import {
  RUNTIME_TARGET_FIELD_ORDER,
  createRuntimeTargetSession,
  editRuntimeTargetSession,
  runtimeTargetConfigFromDraft,
  runtimeTargetSessionIsDirty,
  updateRuntimeTargetSession,
  validateRuntimeTarget,
  type RuntimeTargetDraft,
  type RuntimeTargetEditorSession,
  type RuntimeTargetErrors,
  type RuntimeTargetField,
} from './runtime-target-model'
import { SettingsPage, SettingsPageHeader, StatusChip } from './settings-ui'
import { StableStatus } from '@/components/ui/stable-content'

interface PendingNavigation {
  next: RuntimeTargetEditorSession | null
  trigger: HTMLElement
}

interface DeleteCandidate {
  server: GatewayServer
  trigger: HTMLButtonElement
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fieldTestId(field: RuntimeTargetField): string {
  const testIds: Partial<Record<RuntimeTargetField, string>> = {
    label: 'runtime-target-label',
    id: 'runtime-target-id',
    host: 'runtime-target-host',
    port: 'runtime-target-port',
    workspacePath: 'runtime-target-workspace',
    command: 'runtime-target-command',
    accountMode: 'runtime-target-account-mode',
    settingsFile: 'runtime-target-settings-file',
  }
  return testIds[field] ?? `runtime-target-${field}`
}

function needsAdvanced(field: RuntimeTargetField): boolean {
  return ['user', 'port', 'command', 'profile', 'settingsFile', 'chromiumBin'].includes(field)
}

function visibleWorkspaceOwner(servers: GatewayServer[], destination: GatewayServer): string | undefined {
  if (destination.transport !== 'local' || destination.security || destination.status !== 'offline') return
  const path = (value?: string) => {
    const normalized = value?.replaceAll('\\', '/').toLowerCase()
    return normalized && /^(?:[a-z]:\/|\/\/)/.test(normalized)
      ? normalized.replace(/\/+$/, '') : undefined
  }
  const workspace = path(destination.workspacePath)
  if (!workspace) return
  const owners = servers.filter(server => server.id !== destination.id && server.transport === 'local' &&
    !server.security && server.status === 'online' && path(server.workspacePath) === workspace)
  if (owners.length === 1) return owners[0].id
}

export function KCoderServersSettingsPage({ recovery = false }: { recovery?: boolean } = {}) {
  const { t } = useTranslation('localRuntime')
  const [servers, setServers] = useState<GatewayServer[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [editor, setEditor] = useState<RuntimeTargetEditorSession | null>(null)
  const [editorEpoch, setEditorEpoch] = useState(0)
  const [editorErrors, setEditorErrors] = useState<RuntimeTargetErrors>({})
  const [editorBusy, setEditorBusy] = useState<'test' | 'save' | null>(null)
  const [editorResult, setEditorResult] = useState<{
    kind: 'success' | 'error'
    message: string
    detail?: string
  } | null>(null)
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigation | null>(null)
  const [noSandboxTrigger, setNoSandboxTrigger] = useState<HTMLElement | null>(null)
  const [deleteCandidate, setDeleteCandidate] = useState<DeleteCandidate | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const editorOpenerRef = useRef<HTMLElement | null>(null)
  const loadRevisionRef = useRef(0)
  const scopeRevision = useRef(0)
  const {
    phase: publication,
    capture,
    live,
    blocked,
    unknown,
    observed,
    confirmed,
  } = useConfigurationPublication()

  const localizedErrorDetail = useCallback(
    (error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError')
        return t('targets.errors.contextChanged')
      if (!(error instanceof GatewayRpcError)) return messageOf(error)
      if (error.reason === 'unauthorized') return t('targets.errors.unauthorized')
      if (error.reason === 'http') {
        return t('targets.errors.http', { status: error.code > 0 ? error.code : '?' })
      }
      if (error.reason === 'invalid-response') return t('targets.errors.invalidResponse')
      if (error.reason === 'connection') return t('targets.errors.connection')
      return error.message
    },
    [t]
  )

  const load = useCallback(
    async (explicit = false) => {
      const token = capture(scopeRevision.current)
      const revision = ++loadRevisionRef.current
      setLoading(true)
      setLoadError(null)
      try {
        const loaded = explicit || recovery
          ? await fetchGatewayServers()
          : await fetchGatewayServersWithHealth()
        if (loadRevisionRef.current !== revision) return
        setServers(loaded)
        if (explicit) observed(token, scopeRevision.current)
      } catch (error) {
        if (loadRevisionRef.current !== revision) return
        setLoadError(localizedErrorDetail(error))
      } finally {
        if (loadRevisionRef.current === revision) setLoading(false)
      }
    },
    [capture, observed, localizedErrorDetail, recovery]
  )

  useEffect(() => {
    const invalidate = () => {
      loadRevisionRef.current++
    }
    const timer = window.setTimeout(() => void load(), 0)
    return () => {
      window.clearTimeout(timer)
      invalidate()
    }
  }, [load])

  const healthUnavailable = useMemo(
    () => servers.find(server => server.status === 'unavailable')?.healthError ?? null,
    [servers]
  )

  const applyEditor = useCallback(
    (next: RuntimeTargetEditorSession | null, trigger?: HTMLElement) => {
      scopeRevision.current++
      if (next) editorOpenerRef.current = trigger ?? editorOpenerRef.current
      setEditor(next)
      setEditorEpoch(value => value + 1)
      setEditorErrors({})
      setEditorResult(null)
      setSuccess(null)
      if (!next) {
        const focusTarget = editorOpenerRef.current ?? addButtonRef.current
        window.setTimeout(() => focusTarget?.focus(), 0)
      }
    },
    []
  )

  const requestEditorNavigation = useCallback(
    (next: RuntimeTargetEditorSession | null, trigger: HTMLElement) => {
      if (editorBusy) return
      if (editor && runtimeTargetSessionIsDirty(editor)) {
        setPendingNavigation({ next, trigger })
        return
      }
      applyEditor(next, trigger)
    },
    [applyEditor, editor, editorBusy]
  )

  const focusFirstError = useCallback((errors: RuntimeTargetErrors) => {
    const first = RUNTIME_TARGET_FIELD_ORDER.find(field => errors[field])
    if (!first) return
    if (needsAdvanced(first)) {
      setEditor(current => (current ? { ...current, advancedOpen: true } : current))
    }
    window.setTimeout(() => {
      document.querySelector<HTMLElement>(`[data-testid="${fieldTestId(first)}"]`)?.focus()
    }, 0)
  }, [])

  const validateEditor = useCallback(() => {
    if (!editor) return null
    const errors = validateRuntimeTarget(editor, servers)
    setEditorErrors(errors)
    if (Object.keys(errors).length > 0) {
      focusFirstError(errors)
      return null
    }
    return runtimeTargetConfigFromDraft(editor)
  }, [editor, focusFirstError, servers])

  const updateEditor = useCallback(
    <K extends RuntimeTargetField>(field: K, value: RuntimeTargetDraft[K]) => {
      scopeRevision.current++
      setEditor(current => (current ? updateRuntimeTargetSession(current, field, value) : current))
      setEditorErrors(current => field === 'remotePlatform' || field === 'transport'
        ? { ...current, [field]: undefined, workspacePath: undefined, command: undefined, settingsFile: undefined }
        : { ...current, [field]: undefined })
      setEditorResult(null)
      setSuccess(null)
    },
    []
  )

  const validateField = useCallback(
    (field: RuntimeTargetField) => {
      if (!editor) return
      const errors = validateRuntimeTarget(editor, servers)
      setEditorErrors(current => ({ ...current, [field]: errors[field] }))
    },
    [editor, servers]
  )

  const testConnection = useCallback(async () => {
    if (editorBusy || !editor) return
    const config = validateEditor()
    if (!config) return
    const requestIdentity = `${editor.mode}:${editor.originalId ?? editor.draft.id}`
    const requestRevision = editor.revision
    setEditorBusy('test')
    setEditorResult(null)
    try {
      const result = await testGatewayServer(config)
      setEditor(current => {
        if (!current) return current
        const currentIdentity = `${current.mode}:${current.originalId ?? current.draft.id}`
        if (currentIdentity === requestIdentity && current.revision === requestRevision) {
          const detail = [result.serverInfo?.version, result.protocolVersion]
            .filter(Boolean)
            .join(' · ')
          setEditorResult({
            kind: 'success',
            message: t('targets.testSucceeded'),
            detail: detail || undefined,
          })
        }
        return current
      })
    } catch (error) {
      setEditor(current => {
        if (!current) return current
        const currentIdentity = `${current.mode}:${current.originalId ?? current.draft.id}`
        if (currentIdentity === requestIdentity && current.revision === requestRevision) {
          setEditorResult({
            kind: 'error',
            message: t('targets.testFailed'),
            detail: `${t('targets.testFailedHelp')} ${localizedErrorDetail(error)}`,
          })
        }
        return current
      })
    } finally {
      setEditorBusy(current => (current === 'test' ? null : current))
    }
  }, [editor, editorBusy, localizedErrorDetail, t, validateEditor])

  const save = useCallback(async () => {
    if (editorBusy || !editor || blocked()) return
    const config = validateEditor()
    if (!config) return
    const token = capture(scopeRevision.current)
    const requestIdentity = `${editor.mode}:${editor.originalId ?? editor.draft.id}`
    const requestRevision = editor.revision
    const originalId = editor.originalId
    setEditorBusy('save')
    setEditorResult(null)
    try {
      const saved = await saveGatewayServer(config)
      if (!live(token)) return
      confirmed(token)
      const view: GatewayServer = { ...saved, status: saved.status ?? 'unknown' }
      setServers(current => [...current.filter(item => item.id !== (originalId ?? saved.id)), view])
      window.dispatchEvent(new CustomEvent('kcoder:servers-changed'))
      setEditor(current => {
        if (!current) return current
        const currentIdentity = `${current.mode}:${current.originalId ?? current.draft.id}`
        if (currentIdentity === requestIdentity && current.revision === requestRevision) {
          window.setTimeout(() => (editorOpenerRef.current ?? addButtonRef.current)?.focus(), 0)
          setSuccess(t('targets.savedHelp'))
          return null
        }
        return current
      })
    } catch (error) {
      if (!live(token)) return
      if (isConfigurationPublicationUnconfirmed(error)) {
        if (unknown(token) && token.scope === scopeRevision.current) {
          scopeRevision.current++
          setEditor(current =>
            current && current.revision === requestRevision
              ? { ...current, mode: 'edit', originalId: config.id }
              : current
          )
        }
        return
      }
      setEditor(current => {
        if (!current) return current
        const currentIdentity = `${current.mode}:${current.originalId ?? current.draft.id}`
        if (currentIdentity === requestIdentity && current.revision === requestRevision) {
          const reason = `${t('targets.saveFailedHelp')} ${localizedErrorDetail(error)}`
          setEditorResult({ kind: 'error', message: t('targets.saveFailed'), detail: reason })
        }
        return current
      })
    } finally {
      setEditorBusy(current => (current === 'save' ? null : current))
    }
  }, [
    blocked,
    capture,
    confirmed,
    editor,
    editorBusy,
    live,
    localizedErrorDetail,
    t,
    unknown,
    validateEditor,
  ])

  const confirmDelete = useCallback(async () => {
    if (!deleteCandidate || deletingId || blocked()) return
    const token = capture(scopeRevision.current)
    const { server, trigger } = deleteCandidate
    setDeletingId(server.id)
    setRowErrors(current => {
      const next = { ...current }
      delete next[server.id]
      return next
    })
    try {
      await removeGatewayServer(server.id)
      if (!live(token)) return
      confirmed(token)
      setServers(current => current.filter(item => item.id !== server.id))
      setDeleteCandidate(null)
      window.dispatchEvent(new CustomEvent('kcoder:servers-changed'))
      window.setTimeout(() => addButtonRef.current?.focus(), 0)
    } catch (error) {
      if (!live(token)) return
      setDeleteCandidate(null)
      if (isConfigurationPublicationUnconfirmed(error)) unknown(token)
      else setRowErrors(current => ({ ...current, [server.id]: localizedErrorDetail(error) }))
      window.setTimeout(() => trigger.focus(), 0)
    } finally {
      setDeletingId(null)
    }
  }, [
    blocked,
    capture,
    confirmed,
    deleteCandidate,
    deletingId,
    live,
    localizedErrorDetail,
    unknown,
  ])

  return (
    <SettingsPage>
      <SettingsPageHeader
        title={t('targets.title')}
        description={t('targets.description')}
        actions={
          <>
            {/* The result sits beside the action, so the target list below never moves. */}
            <StableStatus
              data-testid="runtime-target-saved"
              className="text-sm text-green-600 dark:text-green-400"
              itemClassName="whitespace-nowrap font-medium"
              reserve={[t('targets.saved')]}
            >
              {success && (
                <span title={success}>
                  {t('targets.saved')}
                  <span className="sr-only"> {success}</span>
                </span>
              )}
            </StableStatus>
            <Button
              ref={addButtonRef}
              type="button"
              variant="secondary"
              size="sm"
              data-testid="runtime-target-add"
              disabled={editorBusy !== null}
              onClick={event =>
                requestEditorNavigation(createRuntimeTargetSession(), event.currentTarget)
              }
              className="focus-visible:ring-focus max-md:h-11"
            >
              <Plus className="h-4 w-4" />
              {t('targets.add')}
            </Button>
          </>
        }
      />

      {publication !== 'none' && (
        <div
          role="alert"
          data-testid="runtime-target-publication-warning"
          className="mb-4 space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-text-primary"
        >
          <p>
            {t(
              publication === 'read_required'
                ? 'configurationPublication.required'
                : 'configurationPublication.observed'
            )}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="runtime-target-publication-read"
            disabled={loading || editorBusy !== null || deletingId !== null}
            onClick={() => void load(true)}
            className="focus-visible:ring-focus max-md:min-h-11"
          >
            {t('configurationPublication.readCurrent')}
          </Button>
        </div>
      )}

      {loadError && (
        <div role="alert" className="mb-4 rounded-lg bg-red-500/10 px-3 py-3 text-sm text-red-500">
          <p className="font-medium">{t('targets.loadFailed')}</p>
          <p className="mt-1 text-xs">{t('targets.loadFailedHelp')}</p>
          <p className="mt-1 break-words text-xs opacity-80">{loadError}</p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="runtime-target-load-retry"
            onClick={() => void load()}
            className="mt-2 focus-visible:ring-focus max-md:h-11"
          >
            {t('targets.retry')}
          </Button>
        </div>
      )}

      {editor && (
        <RuntimeTargetEditor
          key={editorEpoch}
          session={editor}
          errors={editorErrors}
          busy={editorBusy}
          saveDisabled={publication === 'read_required'}
          result={editorResult}
          t={t}
          onUpdate={updateEditor}
          onBlur={validateField}
          onToggleAdvanced={() =>
            setEditor(current =>
              current ? { ...current, advancedOpen: !current.advancedOpen } : current
            )
          }
          onClose={trigger => requestEditorNavigation(null, trigger)}
          onTest={() => void testConnection()}
          onSubmit={() => void save()}
          onRequestNoSandbox={trigger => setNoSandboxTrigger(trigger)}
        />
      )}

      {healthUnavailable && !loadError && (
        <div
          role="status"
          className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-600 dark:text-amber-400"
        >
          <span className="font-medium">{t('targets.healthUnavailable')}</span>
          <span className="text-xs">{t('targets.healthUnavailableHelp')}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="runtime-target-health-retry"
            onClick={() => void load()}
            className="ml-auto focus-visible:ring-focus max-md:h-11"
          >
            {t('targets.retry')}
          </Button>
        </div>
      )}

      {loading && servers.length === 0 && !loadError ? (
        <div role="status" className="flex items-center gap-2 py-4 text-sm text-text-secondary">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {t('targets.loading')}
        </div>
      ) : servers.length === 0 && !loadError ? (
        <div className="studio-card-spacing rounded-xl bg-surface/50 text-center ring-1 ring-border">
          <Server className="mx-auto h-6 w-6 text-text-muted" aria-hidden="true" />
          <h2 className="mt-3 text-base font-medium text-text-primary">
            {t('targets.emptyTitle')}
          </h2>
          <p className="mt-1 text-sm text-text-secondary">{t('targets.emptyDescription')}</p>
        </div>
      ) : (
        <div
          data-testid="runtime-target-list"
          className="studio-card overflow-hidden rounded-xl bg-surface/40 ring-1 ring-border"
        >
          {servers.map((server, index) => {
            const status = server.status ?? 'unknown'
            const statusLabel = t(`targets.status.${status}`)
            const ownerId = visibleWorkspaceOwner(servers, server)
            const location =
              server.transport === 'local'
                ? server.workspacePath || server.description
                : `${server.user ? `${server.user}@` : ''}${server.host ?? ''}${server.port ? `:${server.port}` : ''}`
            return (
              <article
                key={server.id}
                data-testid={`runtime-target-row-${server.id}`}
                className={`flex min-h-16 items-center gap-3 px-3 py-3 max-md:grid max-md:grid-cols-[44px_minmax(0,1fr)] max-md:items-start ${index > 0 ? 'border-t border-border' : ''}`}
              >
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-background text-text-secondary max-md:h-11 max-md:w-11">
                  {server.transport === 'local' ? (
                    <Laptop className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Server className="h-4 w-4" aria-hidden="true" />
                  )}
                </div>
                <div className="min-w-0 flex-1 max-md:col-span-2 max-md:col-start-1 max-md:row-start-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <h2
                      className="min-w-0 truncate text-sm font-medium text-text-primary"
                      title={gatewayServerLabel(server, t)}
                    >
                      {gatewayServerLabel(server, t)}
                    </h2>
                    <span className="text-code-sm text-text-muted">
                      {server.id} · {t(`targets.transport.${server.transport}Short`)}
                    </span>
                  </div>
                  <p className="mt-1 break-all text-xs text-text-secondary" title={location}>
                    {location}
                    {server.workspacePath && server.transport === 'ssh'
                      ? ` · ${server.workspacePath}`
                      : ''}
                  </p>
                  {server.error && status === 'offline' && (
                    <p className="mt-1 break-words text-xs text-red-500">{server.error}</p>
                  )}
                  {ownerId && (
                    <div className="mt-2">
                      <WorkspaceHandoverAction key={ownerId} sourceId={ownerId}
                        destinationId={server.id} onReady={() => { void load(true) }} />
                    </div>
                  )}
                  {server.transport === 'ssh' && (
                    <p
                      data-testid={`runtime-target-isolation-${server.id}`}
                      className="mt-1 text-xs text-text-secondary"
                    >
                      {t(server.security ? 'accounts.isolatedTarget' : 'accounts.sharedTarget')}
                    </p>
                  )}
                  {!recovery && server.transport === 'ssh' && !server.security && (
                    <PeerSshEnrollment
                      key={JSON.stringify([server.id, server.label, server.labelKey, server.description,
                        server.runtime, server.transport, server.remotePlatform, server.host, server.user,
                        server.port, server.command, server.workspacePath, server.profile,
                        server.settingsFile, server.chromiumBin, server.chromiumNoSandbox,
                        server.acceptNewHostKey, server.security])}
                      server={server}
                    />
                  )}
                  {server.security && <KCoderAccountLogin server={server} onChanged={load} />}
                  {server.accountIdentity?.role === 'admin' && (
                    <KCoderAccountManagement serverId={server.id} />
                  )}
                  {server.accountIdentity?.role === 'user' && (
                    <KCoderOrganizationManagement serverId={server.id} accounts={[]} auditOnly />
                  )}
                  {rowErrors[server.id] && (
                    <div
                      role="alert"
                      className="mt-2 rounded-md bg-red-500/10 px-2 py-1.5 text-xs text-red-500"
                    >
                      <p className="font-medium">{t('targets.deleteFailed')}</p>
                      <p>{t('targets.deleteFailedHelp')}</p>
                      <p className="mt-1 break-words opacity-80">{rowErrors[server.id]}</p>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1 max-md:col-start-2 max-md:row-start-1 max-md:flex-wrap max-md:justify-end">
                  <StatusChip
                    className="mr-1"
                    variant={
                      status === 'online'
                        ? 'success'
                        : status === 'offline'
                          ? 'destructive'
                          : 'neutral'
                    }
                  >
                    {statusLabel}
                    {typeof server.latencyMs === 'number' &&
                    (status === 'online' || status === 'offline')
                      ? ` · ${server.latencyMs} ms`
                      : ''}
                  </StatusChip>
                  {server.id === 'local' ? (
                    <StatusChip variant="neutral">{t('targets.builtIn')}</StatusChip>
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        data-testid={`runtime-target-edit-${server.id}`}
                        aria-label={t('targets.editAction', {
                          name: gatewayServerLabel(server, t),
                        })}
                        title={t('targets.editAction', { name: gatewayServerLabel(server, t) })}
                        disabled={editorBusy !== null || deletingId === server.id}
                        onClick={event =>
                          requestEditorNavigation(
                            editRuntimeTargetSession(server),
                            event.currentTarget
                          )
                        }
                        className="h-8 w-8 text-text-secondary focus-visible:ring-focus max-md:h-11 max-md:w-11"
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        data-testid={`runtime-target-delete-${server.id}`}
                        aria-label={
                          deletingId === server.id
                            ? t('targets.deleting', { name: gatewayServerLabel(server, t) })
                            : t('targets.deleteAction', { name: gatewayServerLabel(server, t) })
                        }
                        title={t('targets.deleteAction', { name: gatewayServerLabel(server, t) })}
                        disabled={deletingId === server.id || publication === 'read_required'}
                        onClick={event => (
                          scopeRevision.current++,
                          setDeleteCandidate({ server, trigger: event.currentTarget })
                        )}
                        className="h-8 w-8 text-red-500 hover:bg-red-500/10 hover:text-red-500 focus-visible:ring-focus max-md:h-11 max-md:w-11"
                      >
                        {deletingId === server.id ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Trash2 className="h-4 w-4" />
                        )}
                      </Button>
                    </>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}

      {servers.length > 0 && (
        <p className="mt-4 flex items-center gap-2 text-xs text-text-muted">
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          {t('targets.storageNote')}
        </p>
      )}

      {!recovery && <NativeRemoteCapabilityCatalog />}
      {!recovery && <NativeRemoteOperationWorkspace />}

      {pendingNavigation && (
        <RuntimeTargetConfirmDialog
          title={t('targets.discardTitle')}
          description={t('targets.discardDescription')}
          cancelLabel={t('targets.keepEditing')}
          closeLabel={t('targets.closeDialog')}
          confirmLabel={t('targets.discard')}
          testId="runtime-target-discard-dialog"
          onCancel={() => {
            const trigger = pendingNavigation.trigger
            setPendingNavigation(null)
            window.setTimeout(() => trigger.focus(), 0)
          }}
          onConfirm={() => {
            const pending = pendingNavigation
            setPendingNavigation(null)
            applyEditor(pending.next, pending.trigger)
          }}
        />
      )}

      {noSandboxTrigger && (
        <RuntimeTargetConfirmDialog
          title={t('targets.noSandboxConfirmTitle')}
          description={t('targets.noSandboxConfirmDescription')}
          cancelLabel={t('targets.cancel')}
          closeLabel={t('targets.closeDialog')}
          confirmLabel={t('targets.noSandboxConfirm')}
          testId="runtime-target-no-sandbox-dialog"
          onCancel={() => {
            const trigger = noSandboxTrigger
            setNoSandboxTrigger(null)
            window.setTimeout(() => trigger.focus(), 0)
          }}
          onConfirm={() => {
            const trigger = noSandboxTrigger
            setNoSandboxTrigger(null)
            updateEditor('chromiumNoSandbox', true)
            window.setTimeout(() => trigger.focus(), 0)
          }}
        />
      )}

      {deleteCandidate && (
        <RuntimeTargetConfirmDialog
          title={t('targets.deleteTitle', { name: gatewayServerLabel(deleteCandidate.server, t) })}
          description={t('targets.deleteDescription')}
          cancelLabel={t('targets.cancel')}
          closeLabel={t('targets.closeDialog')}
          confirmLabel={t('targets.delete')}
          testId="runtime-target-delete-dialog"
          pending={deletingId === deleteCandidate.server.id}
          destructive
          onCancel={() => {
            const trigger = deleteCandidate.trigger
            setDeleteCandidate(null)
            window.setTimeout(() => trigger.focus(), 0)
          }}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </SettingsPage>
  )
}
