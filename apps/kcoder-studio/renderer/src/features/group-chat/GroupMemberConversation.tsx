import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import { ConversationWidgetsContext } from '@/components/chat/widgets/widgetContext'
import { DESKTOP_MESSAGE_LIST_CLASS, DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS } from '@/components/layout/workbench/paneLayoutStyles'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { Button } from '@/components/ui/button'
import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { GroupMemberAvatar } from './GroupMemberBadge'
import type { GroupProcessConnection } from './groupCallProcess'
import { memberCalls, memberTranscript, type CallProcessPage, type MemberCall } from './groupMemberTranscript'
import { useGroupCallProcess } from './useGroupCallProcess'

const CALLS_PER_PAGE = 4

function firstCall(calls: readonly MemberCall[], anchor: string) {
  const selected = calls.findIndex(call => call.start.payload.callId === anchor)
  const last = selected < 0 ? calls.length - 1 : selected
  return calls[Math.max(last + 1 - CALLS_PER_PAGE, 0)]?.start.sequence ?? 0
}

export function GroupMemberConversation({ connection, room, events: liveEvents, memberId, initialCallId, onClose }: {
  connection: GroupProcessConnection
  room: GroupRoomState
  events: readonly PublicGroupEvent[]
  memberId: string
  initialCallId?: string
  onClose: () => void
}) {
  const { t, i18n } = useTranslation('groupChat')
  const [anchor, setAnchor] = useState(initialCallId ?? '')
  const [floor, setFloor] = useState(() => firstCall(memberCalls(liveEvents, memberId), initialCallId ?? ''))
  const [earlier, setEarlier] = useState<readonly PublicGroupEvent[]>([])
  const [previousLive, setPreviousLive] = useState(liveEvents)
  // Retain the prefix that slides out of a contiguous live window while this view is open.
  if (liveEvents !== previousLive && liveEvents.length) {
    setPreviousLive(liveEvents)
    const first = liveEvents[0].sequence
    if (first > (previousLive.at(-1)?.sequence ?? 0) + 1) setEarlier([])
    else if (previousLive.length && first > previousLive[0].sequence) {
      setEarlier([...earlier.filter(event => event.sequence < previousLive[0].sequence),
        ...previousLive.filter(event => event.sequence < first)])
    }
  }
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const back = useRef<HTMLButtonElement>(null)
  useEscapeKey(onClose)
  useLayoutEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => () => {
    pending.current?.abort()
  }, [connection.ready])

  const events = useMemo(() => {
    const first = previousLive[0]?.sequence ?? Infinity
    return [...earlier.filter(event => event.sequence < first), ...previousLive]
  }, [earlier, previousLive])
  const calls = useMemo(() => memberCalls(events, memberId), [events, memberId])
  const through = calls.find(call => call.start.payload.callId === anchor)?.start.sequence ?? Infinity
  const window = useMemo(() => calls.filter(call => call.start.sequence >= floor && call.start.sequence <= through), [calls, floor, through])
  const before = events[0]?.sequence ?? 1
  const canLoadEarlier = calls.some(call => call.start.sequence < floor) || before > 1
  const index = room.members.findIndex(member => member.profile.memberId === memberId)
  const profile = room.members[index]?.profile
  const name = profile?.displayName ?? t('unknownMember')
  const model = window.at(-1)?.start.payload.modelSelection ?? profile?.modelSelection
  const time = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }), [i18n.resolvedLanguage])

  const loadEarlier = async () => {
    if (pending.current || !connection.ready) return
    const previous = calls.filter(call => call.start.sequence < floor).slice(-CALLS_PER_PAGE)[0]
    if (previous) {
      setFloor(previous.start.sequence)
      return
    }
    if (before <= 1) return
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    setFailed(false)
    try {
      const transport = createGatewayGroupChat(connection.client)
      const added: PublicGroupEvent[] = []
      let after = Math.max(0, before - 17)
      while (after < before - 1) {
        const page = await transport.read(connection.roomId, after, controller.signal)
        const next = page.events.filter(event => event.sequence < before)
        if (!next.length || next[0].sequence !== after + 1) throw new Error('GROUP_CHAT_INVALID_PAGE')
        added.push(...next)
        after = next[next.length - 1].sequence
      }
      if (controller.signal.aborted) return
      setEarlier(current => [...added, ...current.filter(event => event.sequence >= before)])
      const previous = memberCalls(added, memberId)[0]
      if (previous) setFloor(previous.start.sequence)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setLoading(false)
      }
    }
  }

  return (
    <section aria-label={t('process.memberTitle', { name })} data-testid="group-member-conversation"
      className="absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col bg-background text-text-primary">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 md:px-6">
        <Button ref={back} type="button" size="sm" variant="ghost" onClick={onClose} className="max-md:min-h-11" data-testid="group-member-conversation-back">
          <ArrowLeft className="size-4" aria-hidden="true" />{t('detail.close')}
        </Button>
        <div className="flex min-w-0 grow basis-32 items-center gap-2">
          <GroupMemberAvatar name={name} color={index >= 0 ? index % 8 : undefined} className="size-7" />
          <h2 className="min-w-0 truncate font-medium" title={name}>{name}</h2>
          {model && <span className="min-w-0 truncate text-xs text-text-secondary" title={model.model}>{model.model}</span>}
        </div>
        {calls.length > 0 && (
          <div className="ml-auto flex min-w-0 max-w-full">
            <SettingsSelect
              density="compact"
              surfaceClassName="h-9"
              aria-label={t('process.call')}
              value={anchor}
              onChange={event => {
                pending.current?.abort()
                pending.current = null
                setLoading(false)
                setFailed(false)
                setAnchor(event.target.value)
                setFloor(firstCall(calls, event.target.value))
              }}
            >
              <option value="">{t('process.recent')}</option>
              {calls.slice().reverse().map(({ start }) => <option key={start.payload.callId} value={start.payload.callId}>
                {t(`advanced.purpose.${start.payload.purpose.type}`)} · {time.format(start.atMs)}
              </option>)}
            </SettingsSelect>
          </div>
        )}
      </header>
      {failed && <p role="alert" className="px-4 py-2 text-sm text-destructive">{t('process.readFailed')}</p>}
      {window.length ? <MemberMessages key={anchor} connection={connection} room={room} events={events} calls={window}
        conversationKey={JSON.stringify(['group-member', room.roomId, memberId, anchor])}
        hasMoreBefore={canLoadEarlier} loadingMoreBefore={loading} loadEarlier={loadEarlier} /> : (
          <div className="grid flex-1 place-content-center justify-items-center gap-2 px-4 text-sm text-text-secondary">
            <p role="status">{t('process.noCalls')}</p>
            {canLoadEarlier && <Button type="button" size="sm" variant="outline" pending={loading} disabled={!connection.ready}
              onClick={() => void loadEarlier()}>{t('process.earlier')}</Button>}
          </div>
        )}
    </section>
  )
}

function MemberMessages({ connection, room, events, calls, conversationKey, hasMoreBefore, loadingMoreBefore, loadEarlier }: {
  connection: GroupProcessConnection
  room: GroupRoomState
  events: readonly PublicGroupEvent[]
  calls: readonly MemberCall[]
  conversationKey: string
  hasMoreBefore: boolean
  loadingMoreBefore: boolean
  loadEarlier: () => Promise<void>
}) {
  const { t } = useTranslation('groupChat')
  const [traces, setTraces] = useState<ReadonlyMap<string, CallProcessPage>>(new Map())
  const [retry, setRetry] = useState(0)
  const report = useCallback((id: string, page: CallProcessPage) => {
    setTraces(current => current.get(id) === page ? current : new Map(current).set(id, page))
  }, [])
  const messages = useMemo(() => memberTranscript(calls, events, room, traces, t), [calls, events, room, traces, t])

  return (
    <ConversationWidgetsContext.Provider value={null}>
      {calls.map(({ start, end }) => <CallCapture key={start.payload.callId} connection={connection} callId={start.payload.callId}
        settled={!!end} retry={retry} report={report} />)}
      {calls.some(call => traces.get(call.start.payload.callId)?.failed) && <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm">
        {t('process.readFailed')}
        <Button type="button" size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>{t('process.retry')}</Button>
      </div>}
      <ScrollableMessageArea messages={messages} conversationKey={conversationKey}
        scrollTestId="group-member-conversation-scroll" className="min-w-0" scrollerClassName="pb-12 md:pb-16"
        messageListClassName={DESKTOP_MESSAGE_LIST_CLASS}
        scrollButtonClassName={DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS} hideRequestUserInputBlocks showTransientToolStatus={false}
        hasMoreBefore={hasMoreBefore && connection.ready} loadingMoreBefore={loadingMoreBefore} onLoadMoreBefore={loadEarlier} />
    </ConversationWidgetsContext.Provider>
  )
}

function CallCapture({ connection, callId, settled, retry, report }: {
  connection: GroupProcessConnection
  callId: string
  settled: boolean
  retry: number
  report: (id: string, page: CallProcessPage) => void
}) {
  const capture = useGroupCallProcess(connection, callId, settled, retry)
  useEffect(() => { if (capture) report(callId, capture) }, [callId, capture, report])
  return null
}
