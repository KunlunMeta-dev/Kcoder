import { GroupMentionScope } from './GroupAvatarMention'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useCallback, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Hash, Pencil } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { RetainedPageActive, useRetainedPageActive, useRetainedPageVisible } from '@/components/layout/retainedPageState'
import { useTranslation } from '@/hooks/useTranslation'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupArbitrationSwitch } from './GroupArbitrationSwitch'
import { GroupAttentionBanner } from './GroupAttentionBanner'
import { GroupConsult, type GroupConsultPrefill } from './GroupConsultPanel'
import { GroupMeetingView } from './GroupMeetingView'
import { projectMeeting } from './groupMeetingTimeline'
import { GroupRoomControls } from './GroupRoomControls'
import { isTerminalPhase, decisionsWaitingForUser } from './groupRoomRecord'
import { GroupMemberConversation } from './GroupMemberConversation'
import { canReadGroupProcess } from './groupCallProcess'

/** A single room timeline for questions, meeting work and follow-up. */
export function GroupRoomView({
  client,
  snapshot,
  room: storedRoom,
  ready,
  isCurrent,
  joining,
  onJoinMember,
  onDelete,
  displayName,
  onRename,
  onBackToRooms,
  refresh,
}: {
  client: GatewayClient | null
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
  ready: boolean
  isCurrent: () => boolean
  joining: boolean
  onJoinMember: () => void
  displayName?: string
  onBackToRooms?: () => void
  onRename?: () => void
  onDelete?: () => void
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const pageActive = useRetainedPageActive()
  const pageVisible = useRetainedPageVisible()
  const room = useMemo(() => ({...storedRoom, members: storedRoom.members.map((member, index) => {
    const {displayName, modelSelection} = member.profile
    const shortName = displayName.replace(/\s+·\s+r\d+-[\w-]+-[\da-f]{6,}\s*$/iu, '')
    const label = modelSelection.model + ' · ' + modelSelection.provider
    if (member.profile.role === 'recorder' || (displayName !== label && !(displayName.startsWith(label + ' ') && /^\d+$/.test(displayName.slice(label.length + 1))))) return shortName === displayName ? member : {...member, profile:{...member.profile, displayName:shortName}}
    return {...member, profile: {...member.profile, displayName: t('memberNumber', {number: index + 1})}}
  })}), [storedRoom, t])
  const [showSource, setShowSource] = useState(false)
  const source = room.charter.source
  const timeline = useMemo(() => projectMeeting(snapshot.events, room), [snapshot.events, room])
  const [jump, setJump] = useState<{sequence: number; nonce: number} | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [consultPrefill, setConsultPrefill] = useState<GroupConsultPrefill | null>(null)
  function consultAbout(quote: Omit<GroupConsultPrefill, 'nonce'>) {
    setConsultPrefill(current => ({ ...quote, nonce: (current?.nonce ?? 0) + 1 }))
    setSelected(null)
  }
  const [recordFocus, setRecordFocus] = useState<{ heading: string; nonce: number } | null>(null)
  const [selection, setSelection] = useState<{ client: GatewayClient; roomId: string; memberId: string; callId?: string } | null>(null)
  const roomPane = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const openProcess = (memberId: string, callId?: string) => {
    if (!canReadGroupProcess(client) || !isCurrent()) return
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSelected(null)
    setSelection({ client, roomId: room.roomId, memberId, callId })
  }
  const closeProcess = useCallback(() => {
    setSelection(null)
    requestAnimationFrame(() => {
      const previous = returnFocus.current
      if (previous?.isConnected && roomPane.current?.contains(previous)) previous.focus({ preventScroll: true })
      else roomPane.current?.querySelector<HTMLElement>('[data-testid="group-chat-messages"]')?.focus({ preventScroll: true })
    })
  }, [])
  const process = pageActive && selection?.roomId === room.roomId && selection.client === client && canReadGroupProcess(client) ? selection : null
  const setup = room.phase === 'configuring'
  const waiting = decisionsWaitingForUser(room).length
  const reviewPlan = !room.paused && room.phase === 'awaiting_final' && !!room.plan
  const reviewIssues = room.phase !== 'finalized' && room.plan?.audits.some(audit => !audit.report.faithful)
  const confirmDecisions = !room.paused && room.phase === 'listing_decisions' && room.policy.autoAdoptDecisions !== true && room.decisions.length > 0

  function openRecord(heading: string) {
    setSelected(null)
    setRecordFocus(current => ({ heading, nonce: (current?.nonce ?? 0) + 1 }))
  }

  return (
    <GroupMentionScope>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <RetainedPageActive.Provider value={pageActive && !process}>
      <div ref={roomPane} inert={!!process} aria-hidden={!!process || undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <GroupAttentionBanner snapshot={snapshot} ready={ready} isCurrent={isCurrent} />
      {showSource && source && (
        <ModalDialog testId="group-chat-source-dialog" title={t('source.heading')}
          closeLabel={t('close')} onClose={() => setShowSource(false)} wide>
          <p className="my-3 text-sm text-text-secondary">
            {t('source.summary', { title: source.title || t('source.untitled'), count: source.messages })}
          </p>
          {source.truncated && <p className="text-text-secondary">{t('source.earlierOmitted')}</p>}
          <p className="whitespace-pre-wrap break-words">{source.transcript}</p>
        </ModalDialog>
      )}
      <GroupRoomControls
        client={client}
        snapshot={snapshot}
        room={room}
        ready={ready}
        joining={joining}
        onJoinMember={onJoinMember}
        refresh={refresh}
        heading={<div className="group flex min-w-0 items-center gap-2">
          {onBackToRooms && <Button type="button" size="icon" variant="ghost" className="group-room-back"
            onClick={onBackToRooms} aria-label={t('rooms')}><ArrowLeft className="size-4" /></Button>}
          <Hash aria-hidden="true" className="size-5 shrink-0 text-text-muted" />
          <h2 className="truncate text-base font-semibold" title={displayName || room.charter.topic}>
            {displayName || room.charter.topic.trim() || t('untitledRoom')}
          </h2>
          {setup && <span className="shrink-0 text-xs text-text-secondary" data-testid="group-open-discussion-mode">{t('casual.mode')}</span>}
          {onRename && <Button type="button" size="icon" variant="ghost" aria-label={t('renameRoom')} title={t('renameRoom')} onClick={onRename}
            className="size-7 text-text-secondary opacity-60 group-hover:opacity-100 focus-visible:opacity-100"><Pencil className="size-3.5" /></Button>}
          {source && <Button type="button" variant="ghost" size="sm" aria-haspopup="dialog"
            data-testid="group-chat-view-source" className="shrink-0 text-text-secondary"
            onClick={() => setShowSource(true)}>{t('source.heading')}</Button>}
      {!snapshot.readOnly && (waiting > 0 || reviewIssues || reviewPlan || confirmDecisions) && (
        <Button
          type="button"
          variant="secondary" size="sm"
          data-testid="group-chat-attention-open"
          className="ml-auto shrink-0"
          onClick={() => openRecord(waiting > 0 || confirmDecisions ? 'group-decision-heading' : reviewIssues ? 'group-plan-audits' : 'group-plan-heading')}
        >
          {waiting > 0 ? t('attention.choose', { count: waiting }) : confirmDecisions ? t('decision.confirm') : reviewIssues ? t('plan.auditIssues') : t('attention.reviewPlan')}
        </Button>
      )}
        </div>}
        onDelete={onDelete}
        onOpenProcess={canReadGroupProcess(client) ? openProcess : undefined}
        phaseStarts={timeline.first}
        onPhaseJump={sequence => {
          setSelected(null)
          setJump(current => ({ sequence, nonce: (current?.nonce ?? 0) + 1 }))
        }}
        steeringVisible={!isTerminalPhase(room) && !consultPrefill}
      >
        {room.phase === 'closed' && reviewIssues && <div role="status" className="mx-5 my-2 text-sm">
          <p>{t('attention.endedWithoutApproval')}</p>
          <ul className="list-disc pl-5 text-text-secondary">
            {[...new Set(room.plan?.audits.flatMap(audit => audit.report.issues.map(issue => issue.problem)))]
              .filter(Boolean).slice(0, 2).map(problem => <li key={problem}>{problem}</li>)}
          </ul>
        </div>}
        {(!setup || timeline.rows.length > 0) && <div data-testid="group-chat-meeting" className="min-h-0 min-w-0 flex-1">
          <GroupMeetingView client={client} snapshot={snapshot} room={room} ready={ready} refresh={refresh}
            selected={selected} onSelect={setSelected} onConsult={consultAbout}
            prepared={timeline} recordFocus={recordFocus} jump={jump}
            onOpenProcess={canReadGroupProcess(client) ? openProcess : undefined} />
        </div>}
        {(isTerminalPhase(room) || consultPrefill) && <div className="shrink-0" data-testid="group-chat-follow-up">
          <GroupConsult composerOnly client={client} room={room} snapshot={snapshot} ready={ready} refresh={refresh}
            prefill={consultPrefill} onCloseQuote={consultPrefill ? () => setConsultPrefill(null) : undefined}
            tools={<GroupArbitrationSwitch client={client} room={room} writable={!!client && ready && !snapshot.readOnly} refresh={refresh} compact />} />
        </div>}
      </GroupRoomControls>
      </div>
      </RetainedPageActive.Provider>
      {process && <GroupMemberConversation key={`${room.roomId}:${process.memberId}`} room={room} events={snapshot.events}
        connection={{ client: process.client, roomId: room.roomId, ready: ready && pageVisible }} memberId={process.memberId}
        initialCallId={process.callId} onClose={closeProcess} />}
      </div>
    </GroupMentionScope>
  )
}
