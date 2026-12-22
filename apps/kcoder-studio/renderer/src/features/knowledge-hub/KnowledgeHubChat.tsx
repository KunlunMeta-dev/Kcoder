import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUp, MessageSquarePlus, Pencil, Square, Trash2 } from 'lucide-react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import {
  PROJECT_COMPOSER_INPUT_CLASS,
  PROJECT_COMPOSER_INPUT_MAX_HEIGHT,
  useAutoResizeTextarea,
} from '@/components/chat/composer/useAutoResizeTextarea'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { knowledgeHubSelection } from '../../../../shared/knowledgeHubLogic'
import {
  discardKnowledgeHubChatContent,
  knowledgeHubChatAccessLost,
  knowledgeHubChatReplayUnavailable,
} from '../../../../shared/knowledgeHubChatStore'
import { KnowledgeHubKbPicker } from './KnowledgeHubKbPicker'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'
import { createKnowledgeHubSessionPager } from '../../../../shared/knowledgeHubSessionPager'
import {
  knowledgeHubChatApi,
  type KnowledgeHubChatMessage,
  type KnowledgeHubChatSession,
  type KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import {
  classifyKnowledgeHubFailure,
  knowledgeHubFailureText,
  type KnowledgeHubFailure,
} from './knowledgeHubErrors'
import type { KnowledgeHubRequestFence } from './knowledgeHubScope'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { LoadingLine } from './KnowledgeHubParts'
import { deferEffect, formatDate } from './knowledgeHubFormat'
import {
  KnowledgeHubChatAnswer,
  KnowledgeHubChatNotice,
  KnowledgeHubChatQuestion,
} from './KnowledgeHubChatAnswer'
import {
  beginKnowledgeHubChatTurn,
  bindKnowledgeHubChatStream,
  chatTurnKey,
  dropKnowledgeHubChatTurn,
  ensureKnowledgeHubChatEvents,
  getKnowledgeHubChatTurn,
  isLiveTurn,
  liveKnowledgeHubChatSessions,
  rememberChatSession,
  rememberedChatSession,
  updateKnowledgeHubChatTurn,
  useKnowledgeHubChatTurn,
  useKnowledgeHubChatVersion,
  type KnowledgeHubChatTurn,
} from './knowledgeHubChatStore'
import {
  hasRunningAnswer,
  savedCopyArrived,
  visibleHistory,
} from './knowledgeHubChatLogic'

const MAX_QUERY_CHARS = 2000
const MAX_REPLAY_READS = 4

type MessagesState = { sessionId: string; items: KnowledgeHubChatMessage[]; next: string | null }

/**
 * Workspace Q&A over the selected knowledge bases. Sessions and messages live on the server;
 * answers stream to this client only and survive leaving the tab. Every awaited result is
 * checked against the view fence before it is applied.
 */
export function KnowledgeHubChat({
  serverId,
  connectionId,
  connectionRevision,
  workspaceId,
  kb,
  kbs,
  selectedKbIds,
  onSelectionChange,
  fence,
  targetName,
  onFailure,
  retrySupported = false,
}: {
  serverId: string
  connectionId: string
  connectionRevision: number
  workspaceId: string
  kb: KnowledgeHubKnowledgeBase
  /** Readable knowledge bases of the active workspace, for per-turn selection. */
  kbs: KnowledgeHubKnowledgeBase[]
  selectedKbIds?: readonly string[]
  onSelectionChange: (ids: string[]) => void
  fence: () => KnowledgeHubRequestFence
  targetName: string
  onFailure: (failure: KnowledgeHubFailure) => void
  retrySupported?: boolean
}) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const scopeKey = `${serverId}\u0000${connectionId}\u0000${workspaceId}`
  const sessionPager = useMemo(() => createKnowledgeHubSessionPager({
    serverId, connectionId, workspaceId, revision: connectionRevision,
  }), [serverId, connectionId, workspaceId, connectionRevision])
  const { page: sessions, failure: sessionsFailure, loading: sessionsLoading } = useSyncExternalStore(
    sessionPager.subscribe, sessionPager.getSnapshot, sessionPager.getSnapshot
  )
  const [selectedId, setSelectedId] = useState<string | null>(() => rememberedChatSession(scopeKey))
  const [messages, setMessages] = useState<MessagesState | null>(null)
  const [messagesFailure, setMessagesFailure] = useState<KnowledgeHubFailure | null>(null)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<KnowledgeHubFailure | null>(null)
  const [deleting, setDeleting] = useState<KnowledgeHubChatSession | null>(null)
  const [renaming, setRenaming] = useState<KnowledgeHubChatSession | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const [replayRead, setReplayRead] = useState(0)
  const [accessReadAt, setAccessReadAt] = useState<number | null>(null)
  const sendFlight = useRef(false)
  const turnKey = selectedId ? chatTurnKey(serverId, connectionId, selectedId) : null
  const turn = useKnowledgeHubChatTurn(turnKey)
  useKnowledgeHubChatVersion()
  const live = liveKnowledgeHubChatSessions(serverId, connectionId)
  const messagesTicket = useRef(0)
  const attempted = useRef(new Set<string>())
  const transcript = useRef<HTMLDivElement>(null)

  useEffect(() => ensureKnowledgeHubChatEvents(), [])

  const select = useCallback(
    (sessionId: string | null) => {
      setSelectedId(sessionId)
      rememberChatSession(scopeKey, sessionId)
      setNotice(null)
    },
    [scopeKey]
  )

  const report = useCallback(
    (cause: unknown, scope: KnowledgeHubRequestFence): KnowledgeHubFailure | null => {
      if (!scope.current()) return null
      const failure = classifyKnowledgeHubFailure(cause)
      if (failure.kind === 'scopeChanged') return null
      onFailure(failure)
      return failure
    },
    [onFailure]
  )

  const loadSessions = useCallback((cursor: string | null = null) => sessionPager.load(
    cursor,
    fence(),
    next => knowledgeHubChatApi.listSessions(serverId, {
      connectionId, pageSize: 50, ...(next === null ? {} : { cursor: next }),
    }),
    report
  ), [connectionId, fence, report, serverId, sessionPager])

  useEffect(() => deferEffect(() => void loadSessions()), [loadSessions])

  const loadMessages = useCallback(
    async (sessionId: string, before: string | null = null) => {
      const request = ++messagesTicket.current
      const scope = fence()
      setLoadingMessages(true)
      try {
        const result = await knowledgeHubChatApi.messages(serverId, {
          connectionId,
          sessionId,
          pageSize: 30,
          ...(before ? { before } : {}),
        })
        if (request !== messagesTicket.current || !scope.accept(result)) return null
        setMessages(previous => ({
          sessionId,
          items:
            before && previous?.sessionId === sessionId
              ? [...result.items, ...previous.items]
              : result.items,
          next: result.nextCursor ?? null,
        }))
        setMessagesFailure(null)
        return result.items
      } catch (cause) {
        if (request !== messagesTicket.current) return null
        const failure = report(cause, scope)
        if (failure) setMessagesFailure(failure)
        return null
      } finally {
        if (request === messagesTicket.current && scope.current()) setLoadingMessages(false)
      }
    },
    [connectionId, fence, report, serverId]
  )

  /**
   * Attach to a run that is still generating, e.g. after a reload, a lost connection or a
   * start whose outcome is unknown (`unknownOutcome` is then shown if nothing is running).
   */
  const attach = useCallback(
    async (
      sessionId: string,
      carry: KnowledgeHubChatTurn | null,
      unknownOutcome: KnowledgeHubFailure | null = null
    ) => {
      const scope = fence()
      const local = beginKnowledgeHubChatTurn({
        serverId,
        connectionId,
        workspaceId,
        sessionId,
        question: null,
        carry,
      })
      try {
        const result = await knowledgeHubChatApi.attach(serverId, {
          connectionId,
          sessionId,
          afterSeq: local.lastSeq,
        })
        if (!scope.accept(result)) {
          if (result.streamId)
            void knowledgeHubChatApi.detach(serverId, result.streamId).catch(() => {})
          dropKnowledgeHubChatTurn(local.key)
          return
        }
        if (!result.active || !result.streamId) {
          // Nothing is running any more: the saved messages are authoritative.
          dropKnowledgeHubChatTurn(local.key)
          void loadMessages(sessionId)
          if (unknownOutcome) setNotice(unknownOutcome)
          return
        }
        bindKnowledgeHubChatStream(local.key, result.streamId)
      } catch (cause) {
        const failure = report(cause, scope)
        if (!failure) {
          dropKnowledgeHubChatTurn(local.key)
          return
        }
        if (knowledgeHubChatAccessLost(failure.error) || knowledgeHubChatReplayUnavailable(failure.error)) {
          updateKnowledgeHubChatTurn(local.key, current => ({
            ...discardKnowledgeHubChatContent(current), status: 'interrupted', interruption: failure.error,
          }))
          return
        }
        updateKnowledgeHubChatTurn(local.key, current => ({
          ...current,
          status: carry ? 'interrupted' : 'failed',
          interruption: carry?.interruption ?? null,
          failure,
        }))
      }
    },
    [connectionId, fence, loadMessages, report, serverId, workspaceId]
  )

  // Load the selected session and reconnect to a run that is still generating.
  useEffect(() => {
    // Messages of another session are never shown: rendering checks their session ID.
    if (!selectedId) return
    const sessionId = selectedId
    return deferEffect(() => {
      void loadMessages(sessionId).then(items => {
        if (!items) return
        const current = getKnowledgeHubChatTurn(chatTurnKey(serverId, connectionId, sessionId))
        const session = sessions?.items.find(item => item.id === sessionId)
        if (
          isLiveTurn(current) ||
          knowledgeHubChatAccessLost(current?.interruption) ||
          knowledgeHubChatReplayUnavailable(current?.interruption) ||
          attempted.current.has(sessionId) ||
          !hasRunningAnswer(session, items)
        )
          return
        attempted.current.add(sessionId)
        void attach(sessionId, null)
      })
    })
    // Sessions are read at load time; reloading them must not reload the messages.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, loadMessages, attach, serverId, connectionId])

  // A finished answer is re-read from the server; the saved copy then replaces the live one.
  const turnStatus = turn?.status
  useEffect(() => {
    if (!turn || turnStatus !== 'complete') return
    const sessionId = turn.sessionId
    const key = turn.key
    return deferEffect(() => {
      void loadMessages(sessionId).then(items => {
        const latest = getKnowledgeHubChatTurn(key)
        if (!items || !latest || !savedCopyArrived(latest, items)) return
        // A stale saved page can still contain the failed copy that a retry replaced.
        if (latest.retryMessageId && latest.finishReason !== 'error' &&
          items.some(item => item.id === latest.assistantMessageId && item.status === 'failed')) return
        dropKnowledgeHubChatTurn(key)
      })
      void loadSessions()
    })
    // The status transition triggers the reload; the turn object changes on every event.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnStatus, turn?.key])

  const accessLost = knowledgeHubChatAccessLost(turn?.interruption)
  const replayUnavailable = knowledgeHubChatReplayUnavailable(turn?.interruption)
  const interruptedSessionId = turn?.sessionId
  const interruptedMessageId = turn?.assistantMessageId
  const interruptedStartedAt = turn?.startedAt
  useEffect(() => {
    if (!interruptedSessionId || (!accessLost && !replayUnavailable)) return
    const sessionId = interruptedSessionId
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const read = async (attempt: number) => {
      const items = await loadMessages(sessionId)
      if (disposed || !items) return
      if (accessLost) {
        setAccessReadAt(interruptedStartedAt ?? null)
        return
      }
      if (!hasRunningAnswer(undefined, items) && (!interruptedMessageId ||
        items.some(item => item.id === interruptedMessageId && item.status !== 'streaming'))) {
        dropKnowledgeHubChatTurn(chatTurnKey(serverId, connectionId, sessionId))
      } else if (attempt + 1 < MAX_REPLAY_READS) {
        timer = setTimeout(() => void read(attempt + 1), 750)
      }
    }
    timer = setTimeout(() => void read(0), 0)
    return () => { disposed = true; clearTimeout(timer) }
  }, [accessLost, replayUnavailable, interruptedSessionId, interruptedMessageId, interruptedStartedAt,
    replayRead, connectionId, loadMessages, serverId])

  // Keep the newest content in view while an answer streams.
  const answerLength = turn?.answer.length ?? 0
  useLayoutEffect(() => {
    const node = transcript.current
    if (!node) return
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 160
    if (nearBottom || turn?.status === 'starting') node.scrollTop = node.scrollHeight
  }, [answerLength, turn?.status, messages?.items.length])

  const { readable, selection: turnKbs } = knowledgeHubSelection(kb, kbs, selectedKbIds)
  const query = draft.trim()
  const busy = sending || isLiveTurn(turn)
  const sessionItems = sessions?.items ?? []
  const selectedSession = sessionItems.find(item => item.id === selectedId)
  const models = new Set(readable.filter(item => turnKbs.includes(item.id)).flatMap(item => item.chatModelId ? [item.chatModelId] : []))
  const modelMismatch = models.size > 1 || Boolean(selectedSession?.chatModelId && models.size > 0 && !models.has(selectedSession.chatModelId))
  const canSend = query.length > 0 && [...query].length <= MAX_QUERY_CHARS && turnKbs.length > 0 && !busy && !modelMismatch
  const stored = messages?.sessionId === selectedId ? messages.items : []
  const lastAnswer = stored.at(-1)
  const lastQuestion = stored.at(-2)
  const canRetry = retrySupported && !busy && !modelMismatch && turnKbs.length > 0 && Boolean(selectedId) &&
    lastAnswer?.role === 'assistant' && lastAnswer.status === 'failed' && lastQuestion?.role === 'user' &&
    lastQuestion.content.trim().length > 0 && [...lastQuestion.content].length <= MAX_QUERY_CHARS

  const send = async (retry?: { messageId: string; question: string }) => {
    if (sendFlight.current || (retry ? !canRetry || retry.messageId !== lastAnswer?.id : !canSend)) return
    const question = retry?.question ?? query
    const scope = fence()
    sendFlight.current = true
    setSending(true)
    setNotice(null)
    let sessionId = selectedId
    try {
      if (!sessionId) {
        const created = await knowledgeHubChatApi.createSession(serverId, {
          connectionId,
          kbIds: turnKbs,
        })
        if (!scope.accept(created)) return
        sessionId = created.session.id
        const needsHistory = sessionPager.getSnapshot().page === null
        sessionPager.updateItems(items => [created.session, ...items.filter(item => item.id !== created.session.id)])
        if (needsHistory) void loadSessions()
        attempted.current.add(sessionId)
        setMessages({ sessionId, items: [], next: null })
        select(sessionId)
      }
      const local = beginKnowledgeHubChatTurn({
        serverId,
        connectionId,
        workspaceId,
        sessionId,
        question: retry ? null : question,
        retryMessageId: retry?.messageId,
      })
      if (!retry) setDraft('')
      try {
        const started = await knowledgeHubChatApi.start(serverId, {
          connectionId,
          sessionId,
          query: question,
          kbIds: turnKbs,
          ...(retry ? { retryMessageId: retry.messageId } : {}),
        })
        if (!scope.accept(started) || !started.streamId) {
          if (started.streamId)
            void knowledgeHubChatApi.detach(serverId, started.streamId).catch(() => {})
          dropKnowledgeHubChatTurn(local.key)
          return
        }
        bindKnowledgeHubChatStream(local.key, started.streamId)
      } catch (cause) {
        const failure = report(cause, scope)
        if (!failure) {
          dropKnowledgeHubChatTurn(local.key)
          return
        }
        updateKnowledgeHubChatTurn(local.key, current => ({
          ...current,
          status: 'failed',
          failure,
        }))
        if (failure.kind === 'timeout' || (failure.kind === 'unknown' && !failure.error)) {
          // The outcome is unknown and the run may exist: attach to it if it is generating,
          // otherwise read the saved messages. Never resend the question.
          void attach(sessionId, retry ? local : null, failure)
        } else if (retry) {
          dropKnowledgeHubChatTurn(local.key)
          setNotice(failure)
          void loadMessages(sessionId)
        } else {
          setDraft(current => current || question)
        }
      }
    } catch (cause) {
      const failure = report(cause, scope)
      if (failure) setNotice(failure)
    } finally {
      sendFlight.current = false
      if (scope.current()) setSending(false)
    }
  }

  const stop = async () => {
    if (!turn?.streamId || turn.stopping || turn.status !== 'streaming') return
    const key = turn.key
    const streamId = turn.streamId
    const scope = fence()
    updateKnowledgeHubChatTurn(key, current => ({ ...current, stopping: true }))
    try {
      await knowledgeHubChatApi.stop(serverId, streamId)
      // The stream ends with `complete` (finish reason `cancelled`).
    } catch (cause) {
      const failure = report(cause, scope)
      updateKnowledgeHubChatTurn(key, current => ({ ...current, stopping: false, failure }))
    }
  }

  const removeSession = async (
    session: KnowledgeHubChatSession
  ): Promise<KnowledgeHubFailure | null> => {
    const scope = fence()
    try {
      const result = await knowledgeHubChatApi.deleteSession(serverId, connectionId, session.id)
      if (!scope.accept(result)) return null
      const key = chatTurnKey(serverId, connectionId, session.id)
      const existing = getKnowledgeHubChatTurn(key)
      if (existing?.streamId && isLiveTurn(existing))
        void knowledgeHubChatApi.detach(serverId, existing.streamId).catch(() => {})
      dropKnowledgeHubChatTurn(key)
      sessionPager.updateItems(items => items.filter(item => item.id !== session.id))
      if (selectedId === session.id) select(null)
      setDeleting(null)
      return null
    } catch (cause) {
      return report(cause, scope) ?? classifyKnowledgeHubFailure(cause)
    }
  }

  const updateSession = async (
    session: KnowledgeHubChatSession, changes: { title: string } | { chatModelId: string }
  ): Promise<KnowledgeHubFailure | null> => {
    const scope = fence()
    try {
      const updated = await knowledgeHubChatApi.updateSession(serverId, {
        connectionId, sessionId: session.id, ...changes,
      })
      if (!scope.current()) return null
      if (updated.id !== session.id || updated.workspaceId !== workspaceId)
        throw new Error('Knowledge Hub session update returned a different session or workspace')
      sessionPager.updateItems(items => items.map(item => item.id === updated.id ? updated : item))
      if ('title' in changes) {
        updateKnowledgeHubChatTurn(chatTurnKey(serverId, connectionId, updated.id), current => ({
          ...current, title: updated.title,
        }))
      } else if (turn?.failure?.error?.reason === 'chat_model_mismatch') {
        dropKnowledgeHubChatTurn(turn.key)
      }
      setNotice(null)
      return null
    } catch (cause) {
      return report(cause, scope)
    }
  }

  const safeHistory = accessLost && accessReadAt !== interruptedStartedAt
    ? stored.filter(message => message.role === 'user') : stored
  const history = visibleHistory(safeHistory, turn)
  const showModelMismatch = modelMismatch || turn?.failure?.error?.reason === 'chat_model_mismatch' ||
    notice?.error?.reason === 'chat_model_mismatch'
  const nextSessionCursor = sessions?.next
  const loadMoreSessions = () => {
    if (nextSessionCursor) void loadSessions(nextSessionCursor)
  }
  const sessionFailureNotice = sessionsFailure && (
    <KnowledgeHubFailureLine
      failure={sessionsFailure.cause}
      target={targetName}
      retrying={sessionsLoading}
      onRetry={() => void loadSessions(sessionsFailure.cursor)}
    />
  )
  const sessionTitle = (session: KnowledgeHubChatSession) => {
    const liveTitle = getKnowledgeHubChatTurn(
      chatTurnKey(serverId, connectionId, session.id)
    )?.title
    return liveTitle || session.title || t('chat.untitled')
  }

  return (
    <div
      className="flex min-h-0 flex-1 gap-4 max-md:flex-col max-md:gap-2"
      data-testid="knowledge-hub-chat"
    >
      <aside
        aria-label={t('chat.sessions')}
        className="flex w-56 shrink-0 flex-col gap-2 border-r border-border/50 pr-3 max-md:hidden"
      >
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="justify-start"
          data-testid="knowledge-hub-chat-new"
          onClick={() => select(null)}
        >
          <MessageSquarePlus aria-hidden="true" />
          {t('chat.newSession')}
        </Button>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {sessionFailureNotice}
          {sessions === null && !sessionsFailure ? (
            <LoadingLine label={t('chat.loadingSessions')} />
          ) : sessionItems.length === 0 ? (
            <p
              className="px-2 py-4 text-sm text-text-secondary"
              data-testid="knowledge-hub-chat-no-sessions"
            >
              {t('chat.noSessions')}
            </p>
          ) : (
            <ul className="space-y-0.5" data-testid="knowledge-hub-chat-sessions">
              {sessionItems.map(session => (
                <li key={session.id} className="group relative">
                  <button
                    type="button"
                    aria-current={session.id === selectedId ? 'true' : undefined}
                    data-testid={`knowledge-hub-chat-session-${session.id}`}
                    className={cn(
                      'flex w-full min-w-0 flex-col rounded-lg py-1.5 pl-3 pr-16 text-left hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50',
                      session.id === selectedId && 'bg-surface'
                    )}
                    onClick={() => select(session.id)}
                  >
                    <span className="truncate text-sm text-text-primary">
                      {sessionTitle(session)}
                    </span>
                    <span className="truncate text-xs text-text-muted">
                      {live.has(session.id)
                        ? t('chat.answering')
                        : formatDate(session.lastMessageAt ?? session.updatedAt, i18n.language)}
                    </span>
                  </button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="absolute right-8 top-1/2 h-7 w-7 -translate-y-1/2 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
                    aria-label={t('chat.renameNamed', { title: sessionTitle(session) })}
                    disabled={live.has(session.id) || session.running === true}
                    onClick={() => setRenaming(session)}
                  >
                    <Pencil aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 max-md:opacity-100"
                    aria-label={t('chat.deleteNamed', { title: sessionTitle(session) })}
                    data-testid={`knowledge-hub-chat-delete-${session.id}`}
                    onClick={() => setDeleting(session)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {nextSessionCursor && (
            <Button type="button" size="sm" variant="ghost" className="mt-1 w-full"
              disabled={sessionsLoading} data-testid="knowledge-hub-chat-sessions-more" onClick={loadMoreSessions}>
              {t(sessionsLoading ? 'chat.loadingSessions' : 'actions.loadMore')}
            </Button>
          )}
        </div>
      </aside>
      <div className="hidden items-center gap-2 max-md:flex">
        <SettingsSelect
          density="compact"
          aria-label={t('chat.sessions')}
          className="min-w-0 flex-1"
          value={selectedId ?? ''}
          onChange={event => select(event.target.value || null)}
        >
          <option value="">{t('chat.newSession')}</option>
          {sessionItems.map(session => (
            <option key={session.id} value={session.id}>
              {sessionTitle(session)}
            </option>
          ))}
        </SettingsSelect>
        {selectedSession && (
          <Button type="button" size="icon" variant="ghost" className="h-11 w-11"
            aria-label={t('chat.renameNamed', { title: sessionTitle(selectedSession) })}
            disabled={live.has(selectedSession.id) || selectedSession.running === true}
            onClick={() => setRenaming(selectedSession)}>
            <Pencil aria-hidden="true" />
          </Button>
        )}
        {nextSessionCursor && (
          <Button type="button" size="sm" variant="ghost" className="h-11 shrink-0"
            disabled={sessionsLoading} data-testid="knowledge-hub-chat-sessions-more-compact" onClick={loadMoreSessions}>
            {t(sessionsLoading ? 'chat.loadingSessions' : 'actions.loadMore')}
          </Button>
        )}
        {selectedSession && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-11 w-11"
            aria-label={t('chat.deleteNamed', { title: sessionTitle(selectedSession) })}
            onClick={() => setDeleting(selectedSession)}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        )}
      </div>
      {sessionFailureNotice && <div className="hidden max-md:block">{sessionFailureNotice}</div>}
      <section
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
        aria-label={t('chat.conversation')}
      >
        <div
          ref={transcript}
          className="min-h-0 flex-1 overflow-y-auto"
          data-testid="knowledge-hub-chat-transcript"
        >
          <div className="mx-auto flex w-full max-w-[52rem] flex-col gap-5 pb-2">
            {selectedId && messages?.sessionId === selectedId && messages.next && (
              <div className="flex justify-center">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={loadingMessages}
                  data-testid="knowledge-hub-chat-load-earlier"
                  onClick={() => void loadMessages(selectedId, messages.next)}
                >
                  {t('chat.loadEarlier')}
                </Button>
              </div>
            )}
            {messagesFailure && selectedId && (
              <KnowledgeHubFailureLine
                failure={messagesFailure}
                target={targetName}
                onRetry={() => void loadMessages(selectedId)}
              />
            )}
            {selectedId && !messages && loadingMessages && (
              <LoadingLine label={t('chat.loadingMessages')} />
            )}
            {!selectedId && !turn && (
              <p
                className="py-10 text-center text-sm text-text-secondary"
                data-testid="knowledge-hub-chat-empty"
              >
                {t('chat.empty')}
              </p>
            )}
            {history.map(message =>
              message.role === 'user' ? (
                <KnowledgeHubChatQuestion key={message.id} text={message.content} />
              ) : (
                <KnowledgeHubChatAnswer
                  key={message.id}
                  serverId={serverId}
                  view={{
                    answer: message.content,
                    thinking: '',
                    references: message.references,
                    phase: 'done',
                    stage: null,
                    finishReason:
                      message.status === 'cancelled'
                        ? 'cancelled'
                        : message.status === 'failed'
                          ? 'error'
                          : null,
                    serverError:
                      message.error ??
                      (message.status === 'failed' ? { code: 'failed', message: '' } : null),
                  }}
                  footer={canRetry && message.id === lastAnswer.id ? (
                    <Button type="button" variant="ghost" size="sm" data-testid="knowledge-hub-chat-retry-answer"
                      onClick={() => void send({ messageId: message.id, question: lastQuestion.content })}>
                      {t('chat.retryAnswer')}
                    </Button>
                  ) : undefined}
                />
              )
            )}
            {turn && (
              <LiveTurn
                turn={turn}
                serverId={serverId}
                reconnecting={reconnecting}
                onReadSaved={() => setReplayRead(current => current + 1)}
                onReconnect={async () => {
                  setReconnecting(true)
                  try {
                    await attach(turn.sessionId, turn)
                  } finally {
                    setReconnecting(false)
                  }
                }}
              />
            )}
          </div>
        </div>
        {notice && notice.error?.reason !== 'chat_model_mismatch' && (
          <div className="mx-auto w-full max-w-[52rem]">
            <KnowledgeHubFailureLine failure={notice} target={targetName} />
          </div>
        )}
        {showModelMismatch && (
          <div role="status" className="mx-auto flex w-full max-w-[52rem] items-center gap-2 text-sm text-text-secondary"
            data-testid="knowledge-hub-chat-model-mismatch">
            <span>{t('chat.modelMismatch')}</span>
            {selectedSession?.chatModelId && (
              <Button type="button" variant="ghost" size="sm" disabled={busy}
                onClick={() => void updateSession(selectedSession, { chatModelId: '' }).then(failure => {
                  if (failure) setNotice(failure)
                })}>
                {t('chat.useKnowledgeBaseModel')}
              </Button>
            )}
          </div>
        )}
        <form
          className="mx-auto w-full max-w-[52rem] rounded-[20px] border border-border/40 bg-background px-3 pb-2 pt-2 shadow-card"
          data-testid="knowledge-hub-chat-composer"
          noValidate
          onSubmit={event => {
            event.preventDefault()
            void send()
          }}
        >
          <label htmlFor="knowledge-hub-chat-input" className="sr-only">
            {t('chat.question')}
          </label>
          <ChatInput
            value={draft}
            disabled={sending}
            placeholder={t('chat.placeholder')}
            onValue={setDraft}
          />
          <div className="flex items-center gap-2 pt-1">
            <KnowledgeHubKbPicker
              testId="knowledge-hub-chat"
              kbs={readable}
              selection={turnKbs}
              onChange={ids => {
                onSelectionChange(ids)
                if (turn?.failure?.error?.reason === 'chat_model_mismatch') dropKnowledgeHubChatTurn(turn.key)
                if (notice?.error?.reason === 'chat_model_mismatch') setNotice(null)
              }}
              disabled={busy}
            />
            <span className="min-w-0 flex-1" />
            {[...query].length > MAX_QUERY_CHARS && (
              <span className="text-xs text-destructive">
                {t('chat.tooLong', { count: MAX_QUERY_CHARS })}
              </span>
            )}
            {isLiveTurn(turn) && turn?.status === 'streaming' ? (
              <Button
                type="button"
                size="icon"
                variant="secondary"
                className="h-8 w-8 rounded-full max-md:h-11 max-md:w-11"
                aria-label={turn.stopping ? t('chat.stopping') : t('chat.stop')}
                title={turn.stopping ? t('chat.stopping') : t('chat.stop')}
                data-testid="knowledge-hub-chat-stop"
                disabled={turn.stopping || !turn.streamId}
                onClick={() => void stop()}
              >
                <Square aria-hidden="true" className="fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon"
                className="h-8 w-8 rounded-full max-md:h-11 max-md:w-11"
                aria-label={t('chat.send')}
                title={t('chat.send')}
                data-testid="knowledge-hub-chat-send"
                disabled={!canSend}
              >
                <ButtonPendingContent pending={sending}>
                  <ArrowUp aria-hidden="true" />
                </ButtonPendingContent>
              </Button>
            )}
          </div>
        </form>
      </section>
      {deleting && (
        <DeleteSessionDialog
          title={sessionTitle(deleting)}
          onClose={() => setDeleting(null)}
          onConfirm={() => removeSession(deleting)}
          targetName={targetName}
        />
      )}
      {renaming && (
        <RenameSessionDialog
          title={renaming.title ?? ''}
          onClose={() => setRenaming(null)}
          onConfirm={async title => {
            const failure = await updateSession(renaming, { title })
            if (!failure) setRenaming(null)
            return failure
          }}
          targetName={targetName}
        />
      )}
    </div>
  )
}

function LiveTurn({
  turn,
  serverId,
  reconnecting,
  onReconnect,
  onReadSaved,
}: {
  turn: KnowledgeHubChatTurn
  serverId: string
  reconnecting: boolean
  onReconnect: () => void
  onReadSaved: () => void
}) {
  const { t } = useTranslation('knowledgeHub')
  const phase =
    turn.status === 'complete' || turn.status === 'interrupted' || turn.status === 'failed'
      ? 'done'
      : turn.lastSeq === 0 && !turn.answer
        ? 'pending'
        : 'streaming'
  return (
    <div
      className="flex flex-col gap-5"
      data-testid="knowledge-hub-chat-live"
      data-status={turn.status}
    >
      {turn.question !== null && <KnowledgeHubChatQuestion text={turn.question} />}
      <KnowledgeHubChatAnswer
        serverId={serverId}
        referencesSettled={turn.status === 'complete'}
        view={{
          answer: turn.answer,
          thinking: turn.thinking,
          references: turn.references,
          diagnostics: turn.diagnostics,
          phase,
          stage: turn.stage,
          finishReason: turn.finishReason,
          serverError: turn.serverError,
          thinkingStartedAt: turn.thinkingStartedAt,
          thinkingCompletedAt: turn.thinkingCompletedAt,
        }}
        footer={
          knowledgeHubChatAccessLost(turn.interruption) ? (
            <p role="alert" className="text-sm text-destructive" data-testid="knowledge-hub-chat-access-lost">
              {t('chat.accessLost')}
            </p>
          ) : knowledgeHubChatReplayUnavailable(turn.interruption) ? (
            <KnowledgeHubChatNotice testId="knowledge-hub-chat-replay-unavailable" text={t('chat.replayUnavailable')}
              action={t('chat.readSaved')} onAction={onReadSaved} />
          ) : turn.status === 'interrupted' ? (
            <KnowledgeHubChatNotice
              testId="knowledge-hub-chat-interrupted"
              text={t('chat.interrupted')}
              action={t('chat.reconnect')}
              pending={reconnecting}
              onAction={onReconnect}
            />
          ) : turn.failure?.error?.reason === 'chat_model_mismatch' ? null : turn.status === 'failed' && turn.failure ? (
            <KnowledgeHubFailureLine failure={turn.failure} testId="knowledge-hub-chat-failure" />
          ) : turn.failure ? (
            <p
              role="status"
              className="text-sm text-destructive"
              data-testid="knowledge-hub-chat-stop-failure"
            >
              {knowledgeHubFailureText(t, turn.failure)}
            </p>
          ) : null
        }
      />
    </div>
  )
}

function ChatInput({
  value,
  disabled,
  placeholder,
  onValue,
}: {
  value: string
  disabled: boolean
  placeholder: string
  onValue: (value: string) => void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useAutoResizeTextarea(value, PROJECT_COMPOSER_INPUT_MAX_HEIGHT, ref)
  const composing = useRef(false)
  return (
    <textarea
      ref={ref}
      id="knowledge-hub-chat-input"
      data-testid="knowledge-hub-chat-input"
      rows={2}
      className={PROJECT_COMPOSER_INPUT_CLASS}
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      onChange={event => onValue(event.currentTarget.value)}
      onCompositionStart={() => {
        composing.current = true
      }}
      onCompositionEnd={() => {
        composing.current = false
      }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
          return
        if (event.key !== 'Enter' || event.shiftKey || event.altKey) return
        event.preventDefault()
        const form = event.currentTarget.form
        const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]')
        if (submit && !submit.disabled) form?.requestSubmit(submit)
      }}
    />
  )
}

function RenameSessionDialog({ title, onClose, onConfirm, targetName }: {
  title: string
  onClose: () => void
  onConfirm: (title: string) => Promise<KnowledgeHubFailure | null>
  targetName: string
}) {
  const { t } = useTranslation('knowledgeHub')
  const id = useId()
  const [value, setValue] = useState(title)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const inFlight = useRef(false)
  const name = value.trim()
  return (
    <ModalDialog title={t('chat.renameTitle')} testId="knowledge-hub-chat-rename-dialog" pending={pending}
      onClose={onClose} closeLabel={t('actions.close')}>
      <form className="mt-3 space-y-3" onSubmit={async event => {
        event.preventDefault()
        if (inFlight.current || !name || name === title) return
        inFlight.current = true
        setPending(true)
        setFailure(null)
        try {
          setFailure(await onConfirm(name))
        } finally {
          inFlight.current = false
          setPending(false)
        }
      }}>
        <label className="text-sm" htmlFor={id}>{t('chat.sessionTitle')}</label>
        <input id={id} className={FIELD_CLASS} value={value} disabled={pending}
          onChange={event => setValue(event.target.value)} />
        {failure && <KnowledgeHubFailureLine failure={failure} target={targetName} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>{t('actions.cancel')}</Button>
          <Button type="submit" disabled={pending || !name || name === title}>
            <ButtonPendingContent pending={pending}>{t('chat.renameAction')}</ButtonPendingContent>
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}

function DeleteSessionDialog({
  title,
  onClose,
  onConfirm,
  targetName,
}: {
  title: string
  onClose: () => void
  onConfirm: () => Promise<KnowledgeHubFailure | null>
  targetName: string
}) {
  const { t } = useTranslation('knowledgeHub')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const inFlight = useRef(false)
  return (
    <ModalDialog
      title={t('chat.deleteTitle')}
      testId="knowledge-hub-chat-delete-dialog"
      pending={pending}
      onClose={onClose}
      closeLabel={t('actions.close')}
    >
      <p className="mt-3 text-sm text-text-secondary">{t('chat.deleteDescription', { title })}</p>
      {failure && (
        <div className="mt-3">
          <KnowledgeHubFailureLine failure={failure} target={targetName} />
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
          data-testid="knowledge-hub-chat-delete-confirm"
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
          <ButtonPendingContent pending={pending}>{t('chat.deleteAction')}</ButtonPendingContent>
        </Button>
      </div>
    </ModalDialog>
  )
}
