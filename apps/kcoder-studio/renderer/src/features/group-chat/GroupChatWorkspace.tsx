import { decisionsWaitingForUser, isTerminalPhase } from './groupRoomRecord'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MessageCircleMore, Pencil, Pin, RefreshCw, Search } from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { Button } from '@/components/ui/button'
import { WorkspacePageHeader } from '@/components/layout/WorkspacePageHeader'
import { useTranslation } from '@/hooks/useTranslation'
import { GroupSourceRecovery } from './GroupSourceRecovery'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import { useGroupRoom } from '@/kcoder/useGroupRoom'
import { cn } from '@/lib/utils'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { sortPinnedRooms, useGroupRoomPins } from './groupRoomPins'
import { GroupMemberJoinDialog } from './GroupMemberJoinDialog'
import { GroupRoomDeleteDialog } from './GroupRoomDeleteDialog'
import { GroupRoomView } from './GroupRoomView'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type {
  GroupChatCharterDraft,
  GroupChatListResult,
  GroupRoomState,
} from '../../../../shared/generated/contracts'
import {
  takePendingGroupChatReview,
  takePendingGroupChatSource,
  usePendingGroupChatReview,
  usePendingGroupChatSource,
  type GroupChatSource,
} from './groupChatReview'
import { GROUP_CHAT_SOURCE_CAPABILITY } from '@/kcoder/gatewayGroupChat'
import { GroupChatCreateDialog, type GroupChatModelChoice } from './GroupChatCreateDialog'
import type { useGroupWorkspaceConnection } from './useGroupWorkspaceConnection'
import {
  createGroupAttachmentUploader,
  GroupAttachmentUploaderProvider,
  type GroupAttachmentFiles,
} from './groupAttachments'
import { GroupPlanTaskProvider, type GroupPlanTaskTarget } from './groupPlanTask'
import { useGroupPlanTaskService } from './useGroupPlanTaskService'
import './group-chat-layout.css'

type Connection = ReturnType<typeof useGroupWorkspaceConnection>
type List = { rooms: GroupChatListResult['rooms']; cursor?: string; unavailable: number }

const empty: List = { rooms: [], unavailable: 0 }
// KCoder session IDs encode creation time in Unix nanoseconds. Imported IDs may use other formats.
function roomCreationLabel(id: string, language: string) {
  const encoded = /^([0-9a-f]{32})-[0-9a-f]{8}-[0-9a-f]{16}$/i.exec(id)
  if (!encoded) return id
  const date = new Date(Number(BigInt('0x' + encoded[1]) / BigInt(1000000)))
  return Number.isFinite(date.getTime()) ? date.toLocaleString(language, { dateStyle: 'short', timeStyle: 'medium' }) : id
}

export function GroupChatWorkspace({
  connection,
  models,
  files,
}: {
  connection: Connection
  models: WorkbenchServices['modelApi'] | undefined
  /** Workspace file service used to upload files the user attaches to a room. */
  files?: GroupAttachmentFiles
}) {
  return (
    <GroupChatWorkspaceScope
      key={connection.scopeKey}
      connection={connection}
      models={models}
      files={files}
    />
  )
}

function GroupChatWorkspaceScope({
  connection,
  models,
  files,
}: {
  connection: Connection
  models: WorkbenchServices['modelApi'] | undefined
  files?: GroupAttachmentFiles
}) {
  const { t, i18n } = useTranslation('groupChat')
  const { client, scopeKey, storageScopeKey, isCurrent, status, reconnect, target, pendingCreations, saveCreation } =
    connection
  const { deviceId, workspacePath } = target
  // Keep writes scoped while the room list is loading or an older target omits its path.
  const [listedWorkspace, setListedWorkspace] = useState<string | undefined>()
  const roomWorkspace = workspacePath ?? listedWorkspace ?? connection.resolvedWorkspacePath
  const uploader = useMemo(
    () => createGroupAttachmentUploader(files, deviceId, roomWorkspace),
    [files, deviceId, roomWorkspace]
  )
  const taskService = useGroupPlanTaskService()
  const taskTarget = useMemo(
    () =>
      taskService && deviceId && storageScopeKey && roomWorkspace
        ? { service: taskService, deviceId, workspacePath: roomWorkspace,
            scopeKey: storageScopeKey, legacyScopeKey: scopeKey } : null,
    [taskService, deviceId, roomWorkspace, storageScopeKey, scopeKey]
  )
  const [observedRooms, setRooms] = useState<List | null>(null)
  const rooms = observedRooms ?? empty
  const [roomId, setRoomId] = useState<string | null>(null)
  const [roomSearch, setRoomSearch] = useState('')
  const [roomMenu, setRoomMenu] = useState<{ roomId: string; name: string; left: number; top: number } | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [savedNames, setSavedNames] = useState<Record<string, string>>({})
  function localName(id: string) {
    if (!storageScopeKey) return undefined
    const key = JSON.stringify([storageScopeKey, id])
    try { return savedNames[key] ?? localStorage.getItem('kcoder.groupChat.roomName:' + key) }
    catch { return savedNames[key] }
  }
  function saveLocalName(id: string, name: string) {
    if (!storageScopeKey || !name.trim()) return
    const key = JSON.stringify([storageScopeKey, id])
    const value = name.trim()
    try { localStorage.setItem('kcoder.groupChat.roomName:' + key, value) }
    catch { /* The display name remains available while the workspace is open. */ }
    setSavedNames(current => ({ ...current, [key]: value }))
    setRenaming(null)
  }
  const [wizard, setWizard] = useState(false)
  const [wizardRequestId, setWizardRequestId] = useState<string | null>(null)
  const wizardAttempt = pendingCreations.find(attempt => attempt.clientRequestId === wizardRequestId)
  const [prefill, setPrefill] = useState<GroupChatCharterDraft | undefined>()
  const [source, setSource] = useState<GroupChatSource | undefined>()
  const pendingSource = usePendingGroupChatSource()
  const [refreshedSource, setRefreshedSource] = useState<GroupChatSource | null>(null)
  const reconnectSource = useCallback(() => {
    setRefreshedSource(pendingSource)
    reconnect()
  }, [pendingSource, reconnect])
  const pendingReview = usePendingGroupChatReview()
  const [joinRoom, setJoinRoom] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<GroupRoomState | null>(null)
  const roomsHeading = useRef<HTMLHeadingElement>(null)
  const [choices, setChoices] = useState<GroupChatModelChoice[]>([])
  const [modelStatus, setModelStatus] = useState<'loading' | 'error' | undefined>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [reload, setReload] = useState(0)
  const listOperation = useRef<AbortController | null>(null)
  // A confirmed create is newer than a list that may already be in flight.
  // Retain its row until a subsequent page includes that durable room identity.
  const createdRows = useRef(new Map<string, GroupChatListResult['rooms'][number]>())
  const room = useGroupRoom(client, scopeKey, roomId)
  const pins = useGroupRoomPins(storageScopeKey, scopeKey)
  const joining = joinRoom !== null && joinRoom === roomId

  const load = useCallback(
    async (cursor?: string) => {
      if (!client || listOperation.current) return
      const controller = new AbortController()
      listOperation.current = controller
      const live = () =>
        listOperation.current === controller && !controller.signal.aborted && isCurrent()
      setLoading(true)
      setError(false)
      try {
        const page = await createGatewayGroupChat(client).list(
          { ...(cursor ? { cursor } : {}), limit: 16 },
          controller.signal
        )
        if (live()) {
          if (page.workspacePath) setListedWorkspace(page.workspacePath)
          for (const item of page.rooms) createdRows.current.delete(item.roomId)
          const confirmedRows = [...createdRows.current.values()]
          setRooms(current => {
            const rows = cursor ? [...(current?.rooms ?? []), ...page.rooms] : page.rooms
            return {
              rooms: [...new Map([...confirmedRows, ...rows].map(row => [row.roomId, row])).values()],
              cursor: page.nextCursor ?? undefined,
              unavailable: (cursor ? (current?.unavailable ?? 0) : 0) + page.unavailable,
            }
          })
        }
      } catch {
        if (live()) setError(true)
      } finally {
        if (live()) {
          listOperation.current = null
          setLoading(false)
        }
      }
    },
    [client, isCurrent]
  )

  useEffect(() => {
    const initial = setTimeout(() => void load(), 0)
    return () => {
      clearTimeout(initial)
      listOperation.current?.abort()
      listOperation.current = null
    }
  }, [load, reload])

  const emptyListConfirmed = observedRooms !== null && observedRooms.rooms.length === 0
  useEffect(() => {
    if (!client || !emptyListConfirmed) return
    const refreshEmptyList = () => {
      if (!document.hidden) void load()
    }
    window.addEventListener('focus', refreshEmptyList)
    return () => window.removeEventListener('focus', refreshEmptyList)
  }, [client, emptyListConfirmed, load])

  // Refresh flags for loaded rooms without moving focus or resetting pagination.
  const listedCount = rooms.rooms.length
  useEffect(() => {
    if (!client || !listedCount) return
    const controller = new AbortController()
    const api = createGatewayGroupChat(client)
    let refreshing = false
    async function refreshFlags() {
      if (refreshing || document.hidden || listOperation.current) return
      refreshing = true
      try {
        const flags = new Map<string, GroupChatListResult['rooms'][number]>()
        let cursor: string | undefined
        for (let offset = 0; offset < listedCount; offset += 16) {
          const page = await api.list({ limit: 16, cursor }, controller.signal)
          for (const entry of page.rooms) flags.set(entry.roomId, entry)
          cursor = page.nextCursor ?? undefined
          if (!cursor) break
        }
        if (controller.signal.aborted || !isCurrent()) return
        setRooms(previous => {
          if (!previous || !previous.rooms.some(row => {
            const fresh = flags.get(row.roomId)
            return fresh && (row.phase !== fresh.phase || row.topic !== fresh.topic || !!row.needsUserReply !== !!fresh.needsUserReply)
          })) return previous
          return { ...previous, rooms: previous.rooms.map(row => flags.get(row.roomId) ?? row) }
        })
      } catch { /* Keep the last confirmed flags if the connection is interrupted. */ }
      finally { refreshing = false }
    }
    const timer = setInterval(() => void refreshFlags(), 8000)
    return () => { clearInterval(timer); controller.abort() }
  }, [client, listedCount, isCurrent])

  useEffect(() => {
    if ((!wizard && !joining) || !client || !models) return
    const abort = new AbortController()
    void models.listModels({ deviceId, workspacePath }, { signal: abort.signal }).then(
      result => {
        if (abort.signal.aborted || !isCurrent()) return
        const available = result.data.flatMap(model => {
          const provider = model.config?.codexProviderId
          return typeof provider === 'string' &&
            provider &&
            model.modelId &&
            model.isActive !== false &&
            !model.compatibilityDisabled
            ? [
                {
                  provider,
                  model: model.modelId,
                  label: (model.displayName || model.modelId).split(' · ')[0].trim() || model.modelId,
                  preferred: model.config?.codexProviderCurrent === true && model.config?.codexModelDefault === true,
                },
              ]
            : []
        })
        setChoices([
          ...new Map(
            available.sort((a, b) => Number(b.preferred) - Number(a.preferred))
              .map(model => [JSON.stringify([model.provider, model.model]), model])
          ).values(),
        ])
        setModelStatus(undefined)
      },
      () => {
        if (!abort.signal.aborted && isCurrent()) setModelStatus('error')
      }
    )
    return () => abort.abort()
  }, [client, isCurrent, models, deviceId, workspacePath, wizard, joining])

  function loadModelChoices() {
    setChoices([])
    setModelStatus(models ? 'loading' : 'error')
  }

  function openWizard(charter?: GroupChatCharterDraft, requestId: string | null = null) {
    loadModelChoices()
    setPrefill(charter)
    setSource(undefined)
    setWizardRequestId(requestId)
    setWizard(true)
  }

  // A conversation asked for a room started from it. It opens here once this page shows
  // that conversation's own target and the target accepts a source conversation.
  const sourceMatches =
    !!pendingSource &&
    pendingSource.deviceId === deviceId &&
    ((!pendingSource.workspacePath && !workspacePath) ||
      sameWorkspacePath(pendingSource.workspacePath ?? '', connection.resolvedWorkspacePath ?? roomWorkspace ?? ''))
  const sourceSupported = client?.supportsExperimental?.(GROUP_CHAT_SOURCE_CAPABILITY) === true
  useEffect(() => {
    if (!sourceMatches || !sourceSupported || !client || wizard || connection.settling) return
    const frame = requestAnimationFrame(() => {
      const requested = takePendingGroupChatSource()
      if (!requested) return
      setChoices([])
      setModelStatus(models ? 'loading' : 'error')
      setPrefill(undefined)
      setSource(requested)
      setWizardRequestId(null)
      setWizard(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [sourceMatches, sourceSupported, client, wizard, models, connection.settling])

  // A conversation asked for a review room; open the prefilled dialog once connected.
  useEffect(() => {
    if (!pendingReview || !client || wizard || connection.settling) return
    const frame = requestAnimationFrame(() => {
      const charter = takePendingGroupChatReview()
      if (!charter) return
      setChoices([])
      setModelStatus(models ? 'loading' : 'error')
      setPrefill(charter)
      setSource(undefined)
      setWizardRequestId(null)
      setWizard(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [pendingReview, client, wizard, models, connection.settling])

  const namedRooms = sortPinnedRooms(rooms.rooms, pins.pins).map(item => {
    const live = item.roomId === roomId ? room.snapshot?.room : undefined
    const name = localName(item.roomId) || (live?.charter.topic ?? item.topic).trim() || t('untitledRoom')
    return { item, live, name }
  })
  const counts = new Map<string, number>()
  for (const { name } of namedRooms) counts.set(name, (counts.get(name) ?? 0) + 1)
  const visibleRooms = namedRooms.filter(({ name }) => name.toLocaleLowerCase().includes(roomSearch.trim().toLocaleLowerCase()))
  const readyList = Boolean(client && observedRooms && !loading && !error)
  const noMatches = readyList && namedRooms.length > 0 && !visibleRooms.length
  const emptyList = readyList && !namedRooms.length && !rooms.cursor && !rooms.unavailable
  return (
    <GroupWorkspaceProviders uploader={uploader} taskTarget={taskTarget}>
      <main
        lang={i18n.resolvedLanguage}
        data-testid="group-chat-workspace"
        data-scope-changes={connection.scopeChanges}
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-text-primary"
      >
        <WorkspacePageHeader
          title={t('title')}
          actions={
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                data-testid="group-chat-new"
                disabled={!client || connection.settling}
                title={connection.settling ? t('preparingTarget') : undefined}
                aria-busy={connection.settling || undefined}
                onClick={() => openWizard()}
              >
                {t('newGroup')}
              </Button>
          }
        />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div data-room-selected={!!roomId} className="group-chat-columns grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[12rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] xl:grid-cols-[16rem_minmax(0,1fr)]">
            <section aria-label={t('rooms')} className="group-chat-sidebar min-w-0 space-y-2 overflow-y-auto border-r border-border px-2 py-3 max-md:max-h-28">
              <div className="flex items-center justify-between gap-2">
                <h2 ref={roomsHeading} tabIndex={-1} className="heading-sm">
                  {t('rooms')}
                </h2>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="max-md:min-h-11 max-md:min-w-11"
                  aria-label={t('refreshRooms')}
                  title={t('refreshRooms')}
                  disabled={!client || loading}
                  onClick={() => void load()}
                >
                  <RefreshCw aria-hidden="true" className="size-4" />
                </Button>
              </div>
              <label className="group-chat-room-search flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
                <Search aria-hidden="true" className="size-4 shrink-0 text-text-muted" />
                <span className="sr-only">{t('searchRooms')}</span>
                <input value={roomSearch} onChange={event => setRoomSearch(event.target.value)} placeholder={t('searchRooms')}
                  className="min-w-0 flex-1 bg-transparent text-sm outline-none" />
              </label>
              {pendingCreations.length > 0 && (
                <section aria-label={t('pendingCreations')} className="space-y-2 border-b border-border pb-3">
                  <p className="text-xs text-text-secondary">{t('pendingCreations')}</p>
                  <ul className="space-y-2">
                    {pendingCreations.map((attempt, index) => (
                      <li key={attempt.clientRequestId} data-testid="group-chat-pending-creation">
                        <p className="mb-1 truncate text-sm">
                          {attempt.draft.charter.topic.trim() || attempt.source?.title ||
                            t('unnamedCreation', { number: index + 1 })}
                        </p>
                        <Button type="button" size="sm" variant="outline"
                          data-testid="group-chat-check-creation"
                          disabled={!client || connection.settling}
                          onClick={() => openWizard(undefined, attempt.clientRequestId)}>
                          {t('checkCreation')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <div aria-live="polite" className="text-text-secondary">
                {status === 'loading' && t('connecting')}
                {status === 'unavailable' && (sourceMatches && pendingSource && refreshedSource !== pendingSource ? (
                  <GroupSourceRecovery key={JSON.stringify(pendingSource)} source={pendingSource} workspacePath={pendingSource.workspacePath ?? connection.resolvedWorkspacePath} reconnect={reconnectSource} />
                ) : t('workspaceUnavailable'))}
                {status === 'ready' && sourceMatches && !sourceSupported && t('sourceUnavailable')}
                {status === 'error' && t('workspaceConnectionFailed')}
                {connection.canOpen && (status === 'error' || status === 'unavailable') &&
                  !(status === 'unavailable' && sourceMatches && pendingSource && refreshedSource !== pendingSource) && (
                  <Button type="button" size="sm" variant="outline" className="mt-2 max-md:min-h-11" onClick={reconnect}>
                    {t('reconnectWorkspace')}
                  </Button>
                )}
                {client && error && t('listUnavailable')}
                {client &&
                  rooms.unavailable > 0 &&
                  t('unavailableRooms', { count: rooms.unavailable })}
                {noMatches && (
                  <div>
                    <p>{t('noMatches')}</p>
                    <Button type="button" size="sm" variant="outline" className="mt-2 max-md:min-h-11"
                      onClick={() => setRoomSearch('')}>{t('clearSearch')}</Button>
                  </div>
                )}
                {emptyList && <>
                    <div>{t(pendingCreations.length ? 'noConfirmedRooms' : 'noRooms')}</div>
                    {roomWorkspace && <div className="truncate text-xs" title={roomWorkspace}>
                      {t('roomsWorkspace', { path: roomWorkspace })}
                    </div>}
                  </>}
              </div>
              {client && error && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setReload(value => value + 1)}
                >
                  {t('retry')}
                </Button>
              )}
              <ul
                aria-busy={!!client && (loading || (!observedRooms && !error))}
                className="group-chat-room-list space-y-0.5"
              >
                {visibleRooms.map(({item, live, name}) => {
                  const pinned = pins.pins.includes(item.roomId)
                  const phase = live?.phase ?? item.phase
                  const detail = (counts.get(name) ?? 0) > 1
                    ? [phase && t(`phase.${phase}`), roomCreationLabel(item.roomId, i18n.language)].filter(Boolean).join(' · ') : undefined
                  return (
                    <li
                      key={item.roomId}
                      className="group/room relative rounded-md"
                      data-pinned={pinned || undefined}
                      data-selected={item.roomId === roomId || undefined}
                      onContextMenu={event => {
                        event.preventDefault()
                        setRoomMenu({ roomId: item.roomId, name, left: event.clientX, top: event.clientY })
                      }}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        aria-pressed={item.roomId === roomId}
                        title={detail ? name + ' · ' + detail : name}
                        className={cn(
                          'group-chat-room-choice min-h-[60px] w-full min-w-0 justify-start rounded-md border-0 pr-10 font-normal shadow-none max-md:min-h-11',
                          item.roomId === roomId && 'text-text-primary'
                        )}
                        onClick={() => setRoomId(item.roomId)}
                      >
                        <span className="group-chat-room-avatar flex size-9 shrink-0 items-center justify-center rounded-md text-text-secondary"><MessageCircleMore aria-hidden="true" className="size-5" /></span>
                        <span className="min-w-0 text-start"><span className="block truncate">{name}</span>
                          {detail && <small className="block truncate text-text-secondary">{detail}</small>}
                        </span>
                        {(live ? room.snapshot?.pendingQuestion || (live.paused && live.paused !== 'user') ||
                          decisionsWaitingForUser(live).length > 0
                          : item.needsUserReply) && <span aria-label={t('recovery.label')} title={t('recovery.label')} className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-amber-100 font-semibold text-amber-900">?</span>}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-pressed={pinned}
                        aria-label={t(pinned ? 'unpinRoom' : 'pinRoom', { name })}
                        data-testid={`group-chat-room-pin-${item.roomId}`}
                        className={cn(
                          'absolute right-1 top-1/2 -translate-y-1/2 max-md:min-h-11',
                          !pinned &&
                            'opacity-0 focus-visible:opacity-100 group-hover/room:opacity-100 max-md:opacity-100'
                        )}
                        onClick={() => pins.toggle(item.roomId)}
                      >
                        <Pin aria-hidden="true" className={pinned ? 'fill-current' : undefined} />
                      </Button>
                    </li>
                  )
                })}
              </ul>
              {roomMenu && <ActionMenu ariaLabel={t('roomActions')} testId="group-chat-room-menu"
                triggerClassName="hidden" contextMenuPosition={roomMenu} onContextMenuClose={() => setRoomMenu(null)}
                items={[{ label: t(pins.pins.includes(roomMenu.roomId) ? 'unpinRoom' : 'pinRoom', { name: roomMenu.name }),
                  icon: Pin, testId: 'group-chat-room-menu-pin', onSelect: () => { pins.toggle(roomMenu.roomId); setRoomMenu(null) } },
                  { label: t('renameRoom'), icon: Pencil, testId: 'group-chat-room-menu-rename', disabled: !storageScopeKey, onSelect: () => {
                    setRenaming({ id: roomMenu.roomId, value: roomMenu.name }); setRoomMenu(null)
                  } }]} />}
              {renaming && <ModalDialog testId="group-chat-rename" title={t('renameRoom')} closeLabel={t('close')} onClose={() => setRenaming(null)}>
                <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); saveLocalName(renaming.id, renaming.value) }}>
                  <input aria-label={t('roomName')} value={renaming.value} maxLength={100}
                    className="w-full rounded-lg border border-border bg-background px-3 py-2"
                    onChange={event => setRenaming({ ...renaming, value: event.target.value })} />
                  <Button type="submit" disabled={!renaming.value.trim()}>{t('saveRoomName')}</Button>
                </form>
              </ModalDialog>}
              {client && rooms.cursor && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={loading}
                  onClick={() => void load(rooms.cursor)}
                >
                  {t('moreRooms')}
                </Button>
              )}
            </section>
            {!roomId && (emptyList || (readyList && namedRooms.length > 0)) && (
              <section data-testid="group-chat-welcome"
                className="hidden min-w-0 flex-col items-center justify-center gap-3 overflow-y-auto p-6 text-center text-text-secondary md:flex">
                <p>{t(noMatches ? 'refineSearch' : emptyList
                  ? pendingCreations.length ? 'checkPending' : 'firstChat'
                  : 'selectChat')}</p>
                {emptyList && !pendingCreations.length && (
                  <Button type="button" size="sm" variant="outline"
                    disabled={connection.settling} onClick={() => openWizard()}>{t('startChat')}</Button>
                )}
              </section>
            )}
            {roomId && (
              <section
                aria-live="polite"
                aria-label={t('roomOverview')}
                aria-busy={room.status === 'loading' || undefined}
                data-testid="group-chat-room"
                data-room-id={roomId}
                data-phase={room.snapshot?.room?.phase}
                className="min-h-0 min-w-0"
              >
                {room.snapshot?.room ? (
                  <GroupRoomView
                    key={roomId}
                    client={client}
                    snapshot={room.snapshot}
                    room={room.snapshot.room}
                    displayName={localName(roomId) || undefined}
                    onBackToRooms={() => setRoomId(null)}
                    onRename={storageScopeKey ? () => setRenaming({ id: roomId, value: localName(roomId) || room.snapshot?.room?.charter.topic || '' }) : undefined}
                    ready={room.status === 'ready'}
                    isCurrent={isCurrent}
                    joining={joining}
                    onJoinMember={() => {
                      loadModelChoices()
                      setJoinRoom(roomId)
                    }}
                    onDelete={
                      client?.supportsExperimental?.('groupChatDeleteV1') === true &&
                      (isTerminalPhase(room.snapshot.room) || client.supportsExperimental?.('groupChatCloseV1') === true)
                        ? () => setDeleting(room.snapshot?.room ?? null)
                        : undefined
                    }
                    refresh={room.refresh}
                  />
                ) : room.status !== 'loading' && (
                  <p className="text-text-secondary">{t('roomUnavailable')}</p>
                )}
                {room.status === 'error' && (
                  <Button type="button" variant="outline" onClick={room.refresh}>
                    {t('retry')}
                  </Button>
                )}
              </section>
            )}
          </div>
        </div>
        {joining && client && room.snapshot?.room && (
          <GroupMemberJoinDialog
            key={roomId}
            client={client}
            room={room.snapshot.room}
            models={choices}
            modelStatus={modelStatus}
            writable={room.status === 'ready' && !room.snapshot.readOnly}
            refresh={room.refresh}
            onClose={() => setJoinRoom(null)}
          />
        )}
        {deleting && deleting.roomId === roomId && client && (
          <GroupRoomDeleteDialog
            key={deleting.roomId}
            client={client}
            room={deleting}
            writable={room.status === 'ready' && room.snapshot?.readOnly === false}
            isCurrent={isCurrent}
            onClose={() => setDeleting(null)}
            onDeleted={deletedId => {
              if (!isCurrent() || deleting.roomId !== deletedId) return
              createdRows.current.delete(deletedId)
              setRooms(current => current && {
                ...current, rooms: current.rooms.filter(item => item.roomId !== deletedId),
              })
              setDeleting(null)
              if (roomId === deletedId) setRoomId(null)
              setReload(value => value + 1)
              roomsHeading.current?.focus({ preventScroll: true })
            }}
            refresh={room.refresh}
          />
        )}
        {wizard && (
          <GroupChatCreateDialog
            scopeKey={scopeKey}
            client={client}
            models={choices}
            modelStatus={modelStatus}
            expertTarget={
              deviceId && client?.supportsExperimental?.('groupChatPersonalExpertV1') === true
                ? { serverId: deviceId, workspacePath, isCurrent }
                : undefined
            }
            allowLocalAlias={Boolean(storageScopeKey)}
            attempt={wizardAttempt ?? null}
            prefill={prefill}
            source={source}
            onAttemptChange={(key, value, resolvedRequestId) => {
              if (key !== scopeKey || !isCurrent()) return
              saveCreation(key, value, resolvedRequestId)
              setWizardRequestId(current => value?.clientRequestId ??
                (current === resolvedRequestId ? null : current))
            }}
            onClose={() => setWizard(false)}
            onCreated={(key, created, alias) => {
              if (key !== scopeKey || !isCurrent()) return
              if (alias) saveLocalName(created.roomId, alias)
              setRoomSearch('')
              const summary = { roomId: created.roomId, topic: created.charter.topic }
              createdRows.current.set(created.roomId, summary)
              setRooms(current => ({
                ...(current ?? empty),
                rooms: [summary, ...(current?.rooms ?? []).filter(item => item.roomId !== created.roomId)],
              }))
              setWizard(false)
              setRoomId(created.roomId)
              setReload(value => value + 1)
            }}
          />
        )}
      </main>
    </GroupWorkspaceProviders>
  )
}

function GroupWorkspaceProviders({
  uploader,
  taskTarget,
  children,
}: {
  uploader: ReturnType<typeof createGroupAttachmentUploader>
  taskTarget: GroupPlanTaskTarget | null
  children: React.ReactNode
}) {
  return (
    <GroupAttachmentUploaderProvider value={uploader}>
      <GroupPlanTaskProvider value={taskTarget}>{children}</GroupPlanTaskProvider>
    </GroupAttachmentUploaderProvider>
  )
}
