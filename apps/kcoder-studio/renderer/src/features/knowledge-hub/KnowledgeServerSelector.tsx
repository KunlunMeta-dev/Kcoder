import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DatabaseZap } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import {
  knowledgeHubApi,
  knowledgeServerSessionApi,
  type KnowledgeHubConnection,
  type KnowledgeHubKnowledgeBase,
  type KnowledgeHubSessionScope,
} from '@/kcoder/knowledgeHubApi'
import { KNOWLEDGE_HUB_MAX_SESSION_KBS } from '@/kcoder/gatewayKnowledgeHub'
import { classifyKnowledgeHubFailure, knowledgeHubFailureText } from './knowledgeHubErrors'
import { LoadingLine } from './KnowledgeHubParts'
import {
  knowledgeServerComposerTargetKey,
  selectedKbCount,
  withScopeSelection,
  type KnowledgeServerAvailability,
  type KnowledgeServerComposerTarget,
} from './knowledgeServerSession'

const ITEM_CLASS =
  'flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-1.5 text-left text-base font-normal text-text-primary hover:bg-muted'

/** Entry in the composer's Add menu; hidden unless the target supports session selection. */
export function KnowledgeServerMenuEntry({
  availability,
  draftSelection,
  onOpen,
}: {
  availability: KnowledgeServerAvailability | null
  draftSelection?: KnowledgeHubSessionScope[]
  onOpen: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  if (!availability?.supported || availability.connections.length === 0) return null
  const count = selectedKbCount(draftSelection ?? availability.selection)
  return (
    <button
      type="button"
      data-testid="knowledge-server-selector-entry"
      onClick={onOpen}
      className={ITEM_CLASS}
    >
      <DatabaseZap className="h-[18px] w-[18px] shrink-0 text-text-secondary" />
      <span className="min-w-0 truncate">
        <span>{t('session.entry')}</span>
        <span className="ml-2 text-text-muted" data-testid="knowledge-server-selector-count">
          {count > 0 ? t('session.selectedCount', { count }) : t('session.none')}
        </span>
      </span>
    </button>
  )
}

type KbListState =
  | { phase: 'loading' }
  | { phase: 'ready'; items: KnowledgeHubKnowledgeBase[]; more: boolean }
  | { phase: 'failed'; text: string }

interface KnowledgeServerSelectorDialogProps {
  project?: boolean
  target: KnowledgeServerComposerTarget
  connections: KnowledgeHubConnection[]
  initial: KnowledgeHubSessionScope[]
  onClose: () => void
  onSaved: (selection: KnowledgeHubSessionScope[]) => void
}

/** Multi-select of knowledge bases in each active connection's current workspace. */
export function KnowledgeServerSelectorDialog(props: KnowledgeServerSelectorDialogProps) {
  return <KnowledgeServerSelectorDialogBody key={knowledgeServerComposerTargetKey(props.target)} {...props} />
}

function KnowledgeServerSelectorDialogBody({
  project,
  target,
  connections,
  initial,
  onClose,
  onSaved,
}: KnowledgeServerSelectorDialogProps) {
  const { t } = useTranslation('knowledgeHub')
  const [selection, setSelection] = useState(initial)
  const [lists, setLists] = useState<Record<string, KbListState>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  const draft = target.taskId === null
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!target.isCurrent()) return
    let live = true
    for (const connection of connections) {
      const workspaceId = connection.activeWorkspaceId
      if (!workspaceId) continue
      knowledgeHubApi
        .listKbs(target.serverId, { connectionId: connection.connectionId, pageSize: 100 })
        .then(result => {
          if (!live || !alive.current || !target.isCurrent()) return
          // A workspace switched elsewhere meanwhile makes this list stale.
          if (result.connectionId !== connection.connectionId || result.workspaceId !== workspaceId)
            return setLists(previous => ({
              ...previous,
              [connection.connectionId]: { phase: 'failed', text: t('errors.revisionMismatch') },
            }))
          setLists(previous => ({
            ...previous,
            [connection.connectionId]: {
              phase: 'ready',
              items: result.items,
              more: Boolean(result.nextCursor),
            },
          }))
        })
        .catch(cause => {
          if (!live || !alive.current || !target.isCurrent()) return
          setLists(previous => ({
            ...previous,
            [connection.connectionId]: {
              phase: 'failed',
              text: knowledgeHubFailureText(t, classifyKnowledgeHubFailure(cause)),
            },
          }))
        })
    }
    return () => {
      live = false
    }
    // Loaded once per dialog; reopening reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const total = selectedKbCount(selection)
  const atLimit = total >= KNOWLEDGE_HUB_MAX_SESSION_KBS
  const visible = new Set(
    connections.map(connection => `${connection.connectionId}\0${connection.activeWorkspaceId ?? ''}`)
  )
  const elsewhere = selection.filter(
    scope => !visible.has(`${scope.connectionId}\0${scope.workspaceId}`)
  )

  const toggle = (connection: KnowledgeHubConnection, kbId: string, checked: boolean) => {
    const workspaceId = connection.activeWorkspaceId
    if (!workspaceId) return
    setSelection(previous => {
      const scope = previous.find(
        item => item.connectionId === connection.connectionId && item.workspaceId === workspaceId
      )
      const current = scope?.kbIds ?? []
      const next = checked ? [...current, kbId] : current.filter(id => id !== kbId)
      return withScopeSelection(previous, connection.connectionId, workspaceId, next)
    })
  }

  const save = async () => {
    if (!alive.current || !target.isCurrent()) return
    if (target.taskId === null) {
      onSaved(selection)
      onClose()
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await knowledgeServerSessionApi.write(
        target.serverId,
        target.taskId,
        target.threadId ?? '',
        selection
      )
      if (!alive.current || !target.isCurrent()) return
      if (!result.supported) return setError(t('session.unsupported'))
      onSaved(result.selection)
      onClose()
    } catch (cause) {
      if (!alive.current || !target.isCurrent()) return
      // The save may or may not have reached the target; reopening reads the saved selection.
      setError(t('session.saveFailed', { reason: cause instanceof Error ? cause.message : String(cause) }))
    } finally {
      if (alive.current && target.isCurrent()) setSaving(false)
    }
  }

  return (
    <ModalDialog
      title={t(project ? 'session.projectTitle' : 'session.title')}
      testId="knowledge-server-selector-dialog"
      pending={saving}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <p className="mt-1 text-sm text-text-secondary">{t(project ? 'session.projectDescription' : 'session.description')}</p>
      <div className="mt-3 max-h-[min(420px,calc(100dvh-14rem))] space-y-4 overflow-y-auto">
        {connections.map(connection => {
          const workspace = connection.workspaces.find(item => item.id === connection.activeWorkspaceId)
          const list = lists[connection.connectionId]
          const chosen =
            selection.find(
              scope =>
                scope.connectionId === connection.connectionId &&
                scope.workspaceId === connection.activeWorkspaceId
            )?.kbIds ?? []
          return (
            <section key={connection.connectionId} data-testid={`knowledge-server-connection-${connection.connectionId}`}>
              <h3 className="truncate text-sm font-medium text-text-primary">{connection.displayName}</h3>
              <p className="truncate text-xs text-text-muted">
                {t('session.workspace', { name: workspace?.name ?? t('connection.noWorkspace') })}
              </p>
              {!connection.activeWorkspaceId ? (
                <p className="mt-2 text-sm text-text-secondary">{t('session.workspaceRequired')}</p>
              ) : !list || list.phase === 'loading' ? (
                <LoadingLine label={t('kbs.loading')} />
              ) : list.phase === 'failed' ? (
                <p className="mt-2 text-sm text-destructive">{list.text}</p>
              ) : list.items.length === 0 ? (
                <p className="mt-2 text-sm text-text-secondary">{t('kbs.empty')}</p>
              ) : (
                <ul className="mt-1.5 space-y-0.5">
                  {list.items.map(kb => {
                    const checked = chosen.includes(kb.id)
                    const readable = kb.access.canRead
                    return (
                      <li key={kb.id}>
                        <label
                          className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2 hover:bg-muted has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 max-md:min-h-11"
                        >
                          <Checkbox
                            data-testid={`knowledge-server-kb-option-${kb.id}`}
                            checked={checked}
                            disabled={saving || !readable || (!checked && atLimit)}
                            onChange={event => toggle(connection, kb.id, event.target.checked)}
                          />
                          <span className="min-w-0 flex-1 truncate text-sm">{kb.name}</span>
                          {!readable && (
                            <span className="shrink-0 text-xs text-text-muted">{t('session.noAccess')}</span>
                          )}
                        </label>
                      </li>
                    )
                  })}
                </ul>
              )}
              {list?.phase === 'ready' && list.more && (
                <p className="mt-1 text-xs text-text-muted">{t('session.moreInHub')}</p>
              )}
            </section>
          )
        })}
        {elsewhere.length > 0 && (
          <div className="flex items-center gap-2 rounded-lg bg-surface px-3 py-2 text-sm" data-testid="knowledge-server-selection-elsewhere">
            <span className="min-w-0 flex-1 text-text-secondary">
              {t('session.elsewhere', { count: selectedKbCount(elsewhere) })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => setSelection(previous => previous.filter(scope => !elsewhere.includes(scope)))}
            >
              {t('session.removeElsewhere')}
            </Button>
          </div>
        )}
      </div>
      <p className="mt-3 text-xs text-text-muted">
        {atLimit
          ? t('session.limit', { count: KNOWLEDGE_HUB_MAX_SESSION_KBS })
          : t(project ? 'session.projectHint' : draft ? 'session.draftFirstTurn' : 'session.nextTurn')}
        {' '}
        {t('session.workspaceHint')}
      </p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {draft && total > 0 && (
          <Button
            type="button"
            data-testid="knowledge-server-selector-clear"
            variant="ghost"
            className="mr-auto"
            onClick={() => setSelection([])}
          >
            {t('session.clearSelection')}
          </Button>
        )}
        <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
          {t('actions.cancel')}
        </Button>
        <Button
          type="button"
          data-testid="knowledge-server-selector-save"
          disabled={saving}
          onClick={() => void save()}
        >
          {saving ? t('session.saving') : t(draft ? 'session.confirmSelection' : 'session.save')}
        </Button>
      </div>
    </ModalDialog>
  )
}

