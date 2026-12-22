import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GroupMeetingRecord } from './GroupMeetingRecord'
import { executionMarkdown } from './executionMarkdown'
import { FileCheck2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useTranslation } from '@/hooks/useTranslation'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import type { GroupConsultPrefill } from './GroupConsultPanel'
import { projectMeeting } from './groupMeetingTimeline'
import { thinkingMembers } from './groupThinking'
import { GroupMessageDetail } from './GroupMessageDetail'
import { GroupMessageList, type GroupFeedFocus } from './GroupMessageList'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { GroupPlanHandoff } from './GroupPlanHandoff'
import { GroupMinutesHeader } from './GroupMinutesHeader'
import { groupEventTimes, latestMinutes } from './groupRoomPresentation'
import { activeRecorder, decisionsWaitingForUser, finalPlanForRecord } from './groupRoomRecord'
import { hasVisibleCallProcess } from './groupCallProcess'

/**
 * The meeting tab: minutes above the chat and item details beside it. The full record
 * opens as a separate view and retains its editors when the reader returns to the chat.
 */
export function GroupMeetingView({
  client,
  snapshot,
  room,
  ready,
  refresh,
  selected,
  onSelect,
  onConsult,
  recordFocus,
  prepared,
  jump,
  onOpenProcess,
}: {
  client: GatewayClient | null
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
  ready: boolean
  refresh: () => void
  /** Sequence of the item whose detail is open; owned by the room so it can close it. */
  selected: number | null
  onSelect: (sequence: number | null) => void
  /** Asks about a message in the consult tab. */
  onConsult?: (quote: Omit<GroupConsultPrefill, 'nonce'>) => void
  prepared?: ReturnType<typeof projectMeeting>
  jump?: GroupFeedFocus | null
  recordFocus?: { heading: string; nonce: number } | null
  onOpenProcess?: (memberId: string, callId: string) => void
}) {
  const { t } = useTranslation('groupChat')
  const [focus, setFocus] = useState<GroupFeedFocus | null>(null)
  const [recordOpen, setRecordOpen] = useState(false)
  useEffect(() => {
    if (!jump) return
    const frame = requestAnimationFrame(() => {
      setRecordOpen(false)
      setFocus(jump)
    })
    return () => cancelAnimationFrame(frame)
  }, [jump])
  const record = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const closeRecord = useCallback(() => {
    setRecordOpen(false)
    requestAnimationFrame(() => returnFocus.current?.isConnected && returnFocus.current.focus({ preventScroll: true }))
  }, [])
  useEscapeKey(closeRecord, recordOpen)
  useEffect(() => {
    if (!recordFocus) return
    const frame = requestAnimationFrame(() => {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setRecordOpen(true)
      requestAnimationFrame(() => {
        const heading = record.current?.querySelector<HTMLElement>(`#${recordFocus.heading}`)
        heading?.scrollIntoView?.({ block: 'start' })
        heading?.focus({ preventScroll: true })
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [recordFocus])
  const summarized = !!activeRecorder(room)
  const timeline = useMemo(() => prepared ?? projectMeeting(snapshot.events, room, summarized), [prepared, snapshot.events, room, summarized])
  const rows = timeline.rows
  const thinking = useMemo(() => thinkingMembers(snapshot.events, room, true), [snapshot.events, room])
  const minutes = useMemo(() => latestMinutes(snapshot.events), [snapshot.events])
  const times = useMemo(() => groupEventTimes(snapshot.events), [snapshot.events])
  const [openedRow, setOpenedRow] = useState<(typeof rows)[number]>()
  const detail = selected === null ? undefined : rows.find(row => row.sequence === selected)
    ?? (openedRow?.sequence === selected ? openedRow : undefined)
  const workHistory = useMemo(() => {
    if (selected === null) return []
    const settlement = snapshot.events.find(event => event.sequence === selected)
    if (!settlement || 'withheld' in settlement || settlement.kind !== 'CallSettled') return []
    return snapshot.events.flatMap(event => !('withheld' in event) && event.kind === 'CallActivity' &&
      event.payload.callId === settlement.payload.callId ? [event.payload] : [])
  }, [selected, snapshot.events])
  const outcomes = useMemo(() => new Map(snapshot.events.flatMap(event =>
    !('withheld' in event) && event.kind === 'CallSettled' ? [[event.payload.callId, event.payload.outcome] as const] : []
  )), [snapshot.events])
  const processCalls = useMemo(() => {
    const started = new Set<string>()
    const calls = new Map<number, { memberId: string; callId: string }>()
    for (const event of snapshot.events) {
      if (!('kind' in event)) continue
      if (event.kind === 'CallStarted' && hasVisibleCallProcess(event.payload)) started.add(event.payload.callId)
      if (event.kind === 'CallSettled' && started.has(event.payload.callId)) calls.set(event.sequence, event.payload)
    }
    return calls
  }, [snapshot.events])
  const selectedCall = selected === null ? undefined : processCalls.get(selected)
  const final = finalPlanForRecord(room, snapshot)
  const host = room.members.find(member => member.profile.memberId === room.author)?.profile.displayName
  const decision = decisionsWaitingForUser(room)[0]
  const recordTitle = t(final ? 'finalPlanTitle' : 'minutes.dialog')
  const close = useCallback(() => onSelect(null), [onSelect])
  return (
    <div className="group-chat-meeting-layout flex min-h-0 min-w-0 flex-1 flex-col">
      {room.phase !== 'configuring' && <GroupMinutesHeader final={!!final} room={room} events={snapshot.events} onOpenRecord={() => {
        returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        setRecordOpen(true)
        requestAnimationFrame(() => record.current?.querySelector<HTMLButtonElement>('button')?.focus())
      }} />}
      <div hidden={recordOpen} className="group-chat-feed-layout grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-hidden" data-detail={!!detail?.item}>
        <GroupMessageList
          hostQuestion={room.paused ? undefined : decision ? {
            host, text: decision.draft.question,
            action: <Button type="button" variant="outline" size="sm" onClick={() => {
              returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
              setRecordOpen(true)
              requestAnimationFrame(() => record.current?.querySelector<HTMLElement>('#group-decision-heading')?.focus())
            }}>{t('recovery.choose')}</Button>,
          } : snapshot.pendingQuestion ? { host, text: snapshot.pendingQuestion } : undefined}
          finalMessage={final ? {
            key: `final-${final.version}-${final.sha256}`,
            content: (
              <div className="mx-auto max-w-3xl space-y-3 rounded-xl border border-border border-s-4 border-s-focus bg-background p-5 shadow-sm">
                <header className="flex items-center gap-2 border-b border-border bg-background py-2">
                  <FileCheck2 className="size-5 text-focus" aria-hidden="true" />
                  <h3 className="heading-sm">{t('finalPlanTitle')}</h3>
                  {host && <span className="ms-auto text-xs text-text-secondary">{host}</span>}
                </header>
                {final.actions?.length ? (
                  <ol className="list-decimal space-y-3 ps-5">
                    {final.actions.map((action, index) => <li key={index} className="break-words">
                      <p>{action.step}</p>
                      {action.verification && <p className="text-sm text-text-secondary">{t('plan.verification', { verification: action.verification })}</p>}
                    </li>)}
                  </ol>
                ) : <AssistantMarkdown content={final.conclusion ? final.markdown : executionMarkdown(final.markdown)} />}
                {!recordOpen && <GroupPlanHandoff {...{ room, snapshot, client, ready, refresh }} compact />}
              </div>
            ),
          } : undefined}
          rows={rows}
          times={times}
          members={room.members}
          hasOlderEvents={snapshot.hasOlderEvents}
          focus={focus}
          thinking={thinking}
          outcomes={outcomes}
          processCalls={processCalls}
          onOpenProcess={onOpenProcess}
          selected={detail ? detail.sequence : null}
          onOpen={sequence => {
            setOpenedRow(rows.find(row => row.sequence === sequence))
            onSelect(sequence)
          }}
          onConsult={onConsult}
        />
        {detail?.item && (
          <GroupMessageDetail row={{ ...detail, item: detail.item }} room={room} workHistory={workHistory} onClose={close}
            onOpenProcess={selectedCall && onOpenProcess ? () => onOpenProcess(selectedCall.memberId, selectedCall.callId) : undefined} />
        )}
      </div>
      {/* One record instance retains editors while the chat and full record switch views. */}
      <div ref={record} hidden={!recordOpen} data-testid="group-chat-minutes-dialog"
        role="dialog" aria-modal="false" aria-label={recordTitle}
        className="group-chat-record-sheet">
        <div className="sticky top-0 flex items-center justify-between gap-3 border-b border-border bg-background pb-3">
          <h3 className="heading-sm">{recordTitle}</h3>
          <Button type="button" variant="ghost" data-testid="group-chat-record-back" onClick={closeRecord}>{t('record.backToChat')}</Button>
        </div>
        <div className="group-chat-record-content mx-auto w-full max-w-5xl space-y-5 py-5">
          <GroupMeetingRecord {...{client,snapshot,room,ready,refresh,rows,minutes}} showHandoff={recordOpen}
            showSource={sequence => {
              onSelect(null)
              setRecordOpen(false)
              setFocus(current => ({sequence, nonce:(current?.nonce ?? 0)+1}))
            }}/>
        </div>
      </div>
    </div>
  )
}
