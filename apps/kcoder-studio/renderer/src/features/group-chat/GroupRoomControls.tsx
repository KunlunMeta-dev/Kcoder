import { useEffect, useRef, useState, type ReactNode } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupPhase, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupPhaseBar } from './GroupPhaseBar'
import { GroupMemberAvatar } from './GroupMemberBadge'
import { GroupArbitrationSwitch } from './GroupArbitrationSwitch'
import { GroupBudgetExtension } from './GroupBudgetExtension'
import { GroupTopicComposer } from './GroupTopicComposer'
import { consultThread } from './groupConsult'
import { latestMeetingSuggestion } from './groupMeetingTimeline'
import { GroupCharterEditor } from './GroupCharterEditor'
import { GroupCorrectionBox } from './GroupCorrectionBox'
import { GroupQuestionDialog } from './GroupQuestionDialog'
import { GroupMemberList } from './GroupMemberList'
import { DESKTOP_CHAT_CONTENT_BASE_CLASS } from '@/components/layout/workbench/paneLayoutStyles'
import { focusGroupControl } from './groupControlFocus'
import { groupModelErrorKey } from './groupModelError'
import { openGroupQuestions } from './groupRoomPresentation'
import { hasExtendableBudget, isTerminalPhase } from './groupRoomRecord'

type Command = 'start' | 'pause' | 'resume' | 'advance' | 'abandonStep' | 'close'
type Action = Command | 'skip' | 'removeMember' | 'restoreMember' | 'setAuthor'

/**
 * The user's steering surface. Correcting the room is the primary action; step,
 * budget, charter and member controls sit behind one disclosure.
 */
export function GroupRoomControls({
  client,
  snapshot,
  room,
  ready,
  onJoinMember,
  joining = false,
  refresh,
  children,
  heading,
  onDelete,
  steeringVisible = true,
  phaseStarts,
  onPhaseJump,
  onOpenProcess,
}: {
  client: GatewayClient | null
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
  ready: boolean
  onJoinMember?: () => void
  joining?: boolean
  refresh: () => void
  heading?: ReactNode
  onDelete?: () => void
  children?: ReactNode
  phaseStarts?: ReadonlyMap<GroupPhase, number>
  onPhaseJump?: (sequence: number) => void
  onOpenProcess?: (memberId: string) => void
  steeringVisible?: boolean
}) {
  const { t } = useTranslation('groupChat')
  const visible = useRetainedPageActive()
  const [current, setCurrent] = useState<{
    client: GatewayClient
    action: Action
  } | null>(null)
  const [confirmation, setConfirmation] = useState<{
    action: 'abandonStep' | 'close'
    client: GatewayClient
    roomId: string
    phaseGeneration: number
  } | null>(null)
  const [advanceAttempt, setAdvanceAttempt] = useState<{
    client: GatewayClient
    roomId: string
    phaseGeneration: number
  } | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)
  const operation = useRef<AbortController | null>(null)
  const joinButton = useRef<HTMLButtonElement>(null)
  const returnJoinFocus = useRef(false)
  const phaseHeading = useRef<HTMLParagraphElement>(null)
  const typing = useRef<AbortController | null>(null)
  const controls = useRef<HTMLElement>(null)
  useEffect(() => {
    const details = controls.current?.querySelector<HTMLDetailsElement>(':scope > details')
    if (!details) return
    // Advanced controls float over the chat. Moving to the composer or another
    // page action dismisses them. Portaled editors remain usable after dismissal.
    const dismissOutside = (event: Event) => {
      const target = event.target
      if (!details.open || !(target instanceof Element) ||
        details.contains(target)) return
      details.open = false
    }
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !details.open ||
        document.activeElement?.closest('[role="dialog"]')) return
      event.preventDefault()
      event.stopPropagation()
      details.open = false
      details.querySelector('summary')?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('focusin', dismissOutside)
    details.addEventListener('keydown', dismissEscape)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('focusin', dismissOutside)
      details.removeEventListener('keydown', dismissEscape)
    }
  }, [])
  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
      typing.current?.abort()
      typing.current = null
    },
    [client, room.roomId]
  )

  const pending = current?.client === client ? current.action : null
  // Feed reconciliation pauses writes. It must not blur a local draft or interrupt an IME.
  const draftEditable = !!client && !snapshot.readOnly && !pending
  const writable = draftEditable && ready
  useEffect(() => {
    if (joining || !writable || !returnJoinFocus.current) return
    returnJoinFocus.current = false
    if (document.activeElement === document.body || document.activeElement === joinButton.current)
      focusGroupControl(joinButton.current)
  }, [joining, writable])
  const terminal = isTerminalPhase(room)
  const opening = room.phase === 'proposing' && consultThread(snapshot.events, room)
    .find(row => row.clientRequestId === `chair-opening-${room.phaseGeneration}-${room.charterRevision}`)
  const openingReply = opening && !snapshot.events.some(event => !('withheld' in event)
    && event.kind === 'UserMessage' && event.payload.clientMessageId === 'chair-reply-' + opening.questionSequence)
    && opening.slots.find(slot => slot.memberId === room.author)
  const recorderStalled = room.paused === 'recorder_unavailable' && !terminal
  const pausedModelErrors: string[] = []
  const authorStalled = room.paused === 'author_unavailable'
  if (recorderStalled || authorStalled || room.paused === 'insufficient_results') {
    const participants = room.members.filter(({ profile, status }) =>
      status.state !== 'removed' && (profile.role === 'recorder') === recorderStalled)
    const settled = new Set<string>()
    for (let index = snapshot.events.length - 1; index >= 0; index--) {
      const event = snapshot.events[index]
      if (!('kind' in event)) continue
      if (event.kind === 'PhaseChanged') break
      if (event.kind !== 'CallSettled' || event.payload.outcome === 'cancelled') continue
      if (authorStalled && !['list_decisions', 'draft'].includes(event.payload.purpose.type)) continue
      const { memberId, providerFailure } = event.payload
      if (settled.has(memberId)) continue
      settled.add(memberId)
      const member = participants.find(item => item.profile.memberId === memberId)?.profile
      if (!member || !providerFailure) continue
      pausedModelErrors.push(t(providerFailure === 'model_protocol_error' ? 'pauseModelFormat' : 'pauseModelFailure', {
        member: member.displayName, model: member.modelSelection.model,
        reason: t(`advanced.providerFailure.${providerFailure}`),
      }))
    }
    if (!pausedModelErrors.length && participants.length) {
      const models = [...new Set(participants.map(({ profile }) => profile.modelSelection.model))]
      pausedModelErrors.push(t('pauseModelList', { models: models.join(', ') }))
    }
  }
  const running = !room.paused && room.phase !== 'configuring' && !terminal
  const quiet = running ? room.floor.quiet : null
  const quietStart =
    quiet && snapshot.events.find(event => event.sequence === quiet.startedAtSequence)?.atMs
  useEffect(() => {
    if (!visible || !quietStart) return
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [quietStart, visible])
  const parallelPhase = ['proposing', 'reviewing', 'voting', 'auditing'].includes(room.phase)
  const reviseRejected = room.phase === 'awaiting_final' && !room.paused && !!room.plan &&
    !room.plan.editedByUserAfterAudit && room.plan.audits.some(audit => !audit.report.faithful)
  const missingAudit = room.phase === 'awaiting_final' && !room.paused && !!room.plan &&
    !room.plan.editedByUserAfterAudit && room.plan.audits.length === 0
  const canAdvance =
    (running && !['user_resolving', 'awaiting_final'].includes(room.phase)) ||
    (room.paused === 'insufficient_results' && parallelPhase) ||
    (room.paused === 'budget_reached' && (parallelPhase || room.phase === 'discussing'))
  const advanceConfirmed =
    advanceAttempt?.client === client &&
    advanceAttempt.roomId === room.roomId &&
    advanceAttempt.phaseGeneration < room.phaseGeneration
  const currentFailure = failure === 'commandUnconfirmed' && advanceConfirmed ? null : failure
  const canAbandon =
    client?.supportsExperimental?.('groupChatAbandonStepV1') === true &&
    ['proposing', 'reviewing', 'listing_decisions', 'voting', 'drafting', 'auditing'].includes(
      room.phase
    )
  const canClose = client?.supportsExperimental?.('groupChatCloseV1') === true && !terminal
  const confirming =
    confirmation?.client === client &&
    confirmation?.roomId === room.roomId &&
    confirmation.phaseGeneration === room.phaseGeneration &&
    (confirmation.action === 'close' ? canClose : canAbandon)
      ? confirmation.action
      : null

  async function execute(
    action: Action,
    { messageSequence, memberId }: { messageSequence?: number; memberId?: string } = {}
  ) {
    if (!client || !writable || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setCurrent({ client, action })
    setAdvanceAttempt(
      action === 'advance'
        ? { client, roomId: room.roomId, phaseGeneration: room.phaseGeneration }
        : null
    )
    setFailure(null)
    const group = createGatewayGroupChat(client)
    const location = { roomId: room.roomId, expectedSequence: room.lastSequence }
    try {
      if (action === 'skip') {
        if (messageSequence !== undefined)
          await group.skipQuestion({ ...location, messageSequence }, controller.signal)
      } else if (
        action === 'removeMember' ||
        action === 'restoreMember' ||
        action === 'setAuthor'
      ) {
        if (!memberId) return
        if (action === 'setAuthor') await group.withCurrentSequence(room,
          current => group.setAuthor({ ...current, memberId }, controller.signal), controller.signal)
        else await group.withCurrentMember(room, memberId,
          current => group[action]({ ...current, memberId }, controller.signal), controller.signal)
      } else {
        if (action === 'advance') await group.advance(room, controller.signal)
        else if (action === 'pause') await group.pause(room, controller.signal)
        else await group.control(action, location, controller.signal)
        if (action === 'close' && operation.current === controller) {
          phaseHeading.current?.focus({ preventScroll: true })
        }
      }
    } catch (error) {
      if (operation.current === controller) {
        const reason = error instanceof Error ? error.message : ''
        const known: Record<string, string> = {
          GROUP_CHAT_MEMBER_RESTORE_UNAVAILABLE: 'memberRestoreUnavailable',
          GROUP_CHAT_STALE: 'roomChanged',
          GROUP_CHAT_INVALID_STATE: 'commandRejected',
          GROUP_CHAT_INVALID_COMMAND: 'commandRejected',
          GROUP_CHAT_CHARTER_TOO_LARGE: 'charterTooLarge',
        }
        setFailure(groupModelErrorKey(error) ?? known[reason] ?? 'commandUnconfirmed')
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setCurrent(null)
        refresh()
      }
    }
  }

  // Keeps a discussion open past its quiet countdown at the user's explicit request.
  const continueDiscussion = () => {
    if (!client || !running || !writable || room.phase !== 'discussing' || typing.current) return
    setFailure(null)
    const controller = new AbortController()
    typing.current = controller
    void createGatewayGroupChat(client)
      .control('typing', { roomId: room.roomId }, controller.signal)
      .then(() => {
        if (typing.current === controller) phaseHeading.current?.focus()
      })
      .catch(() => {
        if (typing.current === controller) setFailure('commandUnconfirmed')
      })
      .finally(() => {
        if (typing.current !== controller) return
        typing.current = null
        refresh()
      })
  }
  const used = room.usage.measuredTokens + room.usage.estimatedTokens
  // A room created with only its members waits here until the user gives a topic.
  const hasTopic = room.charter.topic.trim().length > 0
  const setup = room.phase === 'configuring'
  const emptyChat = setup && !snapshot.events.some(e => !('withheld' in e) && e.kind === 'ConsultAsked' && e.payload.meetingFollowUp)
  const chat = setup ? consultThread(snapshot.events, room).filter(exchange =>
    exchange.meetingFollowUp && exchange.question && !exchange.clientRequestId?.startsWith('chair-opening-')) : []
  const latestChat = chat.findLast(exchange => exchange.slots.some(slot => slot.state === 'answered'))
  const suggestion = setup ? latestMeetingSuggestion(snapshot.events, room) : undefined
  const members = room.members.filter(member => member.status.state !== 'removed')
  const switchControl = steeringVisible && <GroupArbitrationSwitch client={client} room={room} writable={writable} refresh={refresh} compact />
  return (
    <section ref={controls} className="group-chat-room-controls flex min-h-0 flex-1 flex-col" data-testid="group-chat-room-controls">
      {heading && <header className="group-room-heading">{heading}</header>}
      <div hidden={setup || terminal} className="group-chat-control-header flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-2">
        <div className="space-y-1">
          {!setup && !terminal && <GroupPhaseBar ref={phaseHeading} phase={room.phase} first={phaseStarts} onJump={onPhaseJump} />}
          <p className="sr-only">
            {room.budget.totalTokens == null
              ? t('usageUnlimited', { used })
              : t('usage', { used, total: room.budget.totalTokens })}
          </p>
          {quiet && quietStart ? (
            <p className="text-text-secondary">
              {t('quietCountdown', {
                seconds: Math.max(
                  0,
                  Math.min(
                    Math.ceil(quiet.durationMs / 1000),
                    Math.ceil((quietStart + quiet.durationMs - now) / 1000)
                  )
                ),
              })}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {running && (
            <Button
              type="button"
              variant="outline"
              disabled={!writable}
              onClick={() => void execute('pause')}
            >
              {t('pauseAction')}
            </Button>
          )}
          {quiet && (
            <Button
              type="button"
              variant="outline"
              disabled={!writable}
              onClick={continueDiscussion}
            >
              {t('continueDiscussion')}
            </Button>
          )}
        </div>
      </div>
      {recorderStalled && (
        <div
          role="alert"
          data-testid="group-chat-recorder-paused"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface p-3"
        >
          <div className="min-w-0 break-words">
            <p>{t('pause.recorder_unavailable')}</p>
            {pausedModelErrors.map((message, index) => <p key={index} className="text-xs">{message}</p>)}
          </div>
          {/* Resuming makes the recorder retry the missing record before the meeting moves on. */}
          <Button
            type="button"
            disabled={!writable}
            className="max-md:min-h-11"
            onClick={() => void execute('resume')}
          >
            {t('retry')}
          </Button>
        </div>
      )}
      {confirming && (
        <div className="space-y-2 rounded-lg border border-border p-2">
          <p role="alert">
            {t(confirming === 'close' ? 'endRoomExplanation' : 'abandonStepExplanation')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="destructive"
              disabled={!writable}
              onClick={() => {
                setConfirmation(null)
                void execute(confirming)
              }}
            >
              {t(confirming === 'close' ? 'confirmEndRoom' : 'confirmAbandonStep')}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setConfirmation(null)}>
              {t('close')}
            </Button>
          </div>
        </div>
      )}
      <div role="status" className="shrink-0 px-5 text-sm text-text-secondary">
        {snapshot.readOnly && t('roomReadOnly')}
        {pending && t('working')}
        {currentFailure && t(currentFailure)}
      </div>
      {client && visible && steeringVisible && !room.paused && opening && openingReply && openingReply.state === 'answered'
        && openingReply.markdown.trimStart().startsWith('[ASK_USER]') && <GroupQuestionDialog opening
          key={opening.questionSequence} client={client} room={room} sequence={opening.questionSequence}
          text={openingReply.markdown.trimStart().slice('[ASK_USER]'.length).trim()} writable={writable} refresh={refresh} />}
      {running &&
        room.phase === 'discussing' && snapshot.pendingQuestion &&
        openGroupQuestions(snapshot.events).slice(-1).map(([sequence]) => (
          <div
            key={sequence}
            className="flex justify-end gap-2 px-4"
          >
            {client && visible && steeringVisible && snapshot.pendingQuestion && <GroupQuestionDialog
              client={client} room={room} sequence={sequence} text={snapshot.pendingQuestion} writable={writable} refresh={refresh} />}
          </div>
        ))}
      {room.budget.totalTokens != null && used >= room.budget.totalTokens * 0.8 && (
        <p role="status" className="text-text-secondary">
          {t('budgetNearLimit')}
        </p>
      )}
      {emptyChat && <div className="group-room-welcome" data-testid="group-chat-welcome">
        <div className="group-room-welcome-content">
          <div className="mb-4 flex justify-center -space-x-2" aria-hidden="true">
            {members.slice(0, 5).map(member => <GroupMemberAvatar key={member.profile.memberId}
              color={room.members.indexOf(member) % 8} name={member.profile.displayName} className="size-12 ring-2 ring-background" />)}
          </div>
          <h3 className="text-2xl font-semibold tracking-tight">{t('casual.welcome')}</h3>
          <p className="mt-2 text-sm text-text-secondary">{t('topicComposer.roster', {count: members.length})}</p>
        </div>
      </div>}
      {children}
      {room.paused && !terminal && !recorderStalled && steeringVisible && (
        <aside aria-label={t('recovery.label')} className="mx-4 my-1 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          <p className="font-semibold">{t(room.paused === 'insufficient_results' && !room.policy.autoAdoptDecisions ? 'hostQuestion' : `pause.${room.paused}`)}</p>
          <p>{t(room.paused === 'insufficient_results'
            ? room.phase === 'auditing' ? 'recovery.audit' : room.policy.autoAdoptDecisions ? 'recovery.auto' : 'recovery.manual'
            : `recovery.${room.paused}`)}</p>
          {pausedModelErrors.length > 0 && <div role="status" className="mt-1 break-words text-xs">
            {pausedModelErrors.map((message, index) => <p key={index}>{message}</p>)}
          </div>}
          <div className="mt-1 flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={!writable} onClick={() => void execute('resume')}>
              {t(authorStalled ? 'recovery.retryAuthor' : room.paused === 'insufficient_results' ? 'recovery.retry' : 'resume')}
            </Button>
            {room.paused === 'insufficient_results' && !room.policy.autoAdoptDecisions &&
              ['proposing', 'reviewing', 'voting'].includes(room.phase) && (
              <Button type="button" size="sm" variant="outline" disabled={!writable} onClick={() => void execute('advance')}>
                {t(room.phase === 'voting' ? 'recovery.choose' : 'recovery.proceed')}
              </Button>
            )}
            {['budget_reached', 'all_offline', 'too_few_members', 'author_unavailable', 'insufficient_results'].includes(room.paused) && (
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                const details = controls.current?.querySelector<HTMLDetailsElement>(':scope > details')
                if (details) { details.open = true; details.querySelector('summary')?.focus() }
              }}>{t('more.title')}</Button>
            )}
          </div>
        </aside>
      )}
      {(missingAudit || reviseRejected) && steeringVisible && (
        <aside aria-label={t('recovery.label')} className="mx-4 my-1 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 px-4 py-2 text-sm">
          <div className="min-w-0 flex-1">
            <p>{t(missingAudit ? 'plan.missingAudit' : 'plan.reviewBlocked', {version: room.plan?.version})}</p>
            {reviseRejected && <ul className="list-disc ps-5">
              {Array.from(new Set(room.plan?.audits.filter(audit => !audit.report.faithful)
                .flatMap(audit => audit.report.issues.map(issue => issue.problem)))).map(problem =>
                  <li key={problem} className="break-words">{problem}</li>)}
            </ul>}
          </div>
          <Button type="button" size="sm" disabled={!writable} onClick={() => void execute('advance')}>{t(missingAudit ? 'plan.requestReview' : 'reviseRejected')}</Button>
        </aside>
      )}
      <div hidden={!steeringVisible} className={`group-chat-composer shrink-0 pb-4 pt-2 ${DESKTOP_CHAT_CONTENT_BASE_CLASS}`}>
        {/* Who decides stays beside the meeting composer, outside advanced controls. */}
        {client &&
        client.supportsExperimental?.('groupChatCharterUpdateV1') === true &&
        !terminal &&
        setup ? (
            <GroupTopicComposer draftEditable={draftEditable} key={room.roomId} client={client} room={room} writable={writable}
              refresh={refresh} tools={switchControl} suggestion={suggestion} latestChat={latestChat} latestTurn={chat.at(-1)} />
        ) : client && client.supportsExperimental?.('groupChatCharterUpdateV1') && !terminal && hasTopic ? (
          <GroupCorrectionBox
            answering={!room.paused && !!snapshot.pendingQuestion}
            draftEditable={draftEditable}
            key={`correction-${room.roomId}`}
            client={client}
            room={room}
            writable={writable}
            refresh={refresh}
            tools={switchControl}
          />
        ) : steeringVisible && (
          <GroupArbitrationSwitch
            key={`arbitration-${room.roomId}`}
            client={client}
            room={room}
            writable={writable}
            refresh={refresh}
            compact
          />
        )}
      </div>
      <DisclosureSection
        title={t('more.title')}
        description={t('more.description')}
        icon={<SlidersHorizontal />}
        testId="group-chat-more"
        tone="neutral"
      >
        <div className="min-w-0 space-y-3">
          {canClose && client && !confirming && (
            <Button
              type="button"
              variant="outline"
              disabled={!writable}
              onClick={() =>
                setConfirmation({
                  action: 'close',
                  client,
                  roomId: room.roomId,
                  phaseGeneration: room.phaseGeneration,
                })
              }
            >
              {t('endRoom')}
            </Button>
          )}
          {onDelete && <Button type="button" variant="ghost" disabled={!writable} onClick={onDelete}>
            {t(terminal ? 'deleteRoom' : 'closeAndDeleteRoom')}
          </Button>}
          <p className="text-sm text-text-secondary">
            {room.budget.totalTokens == null ? t('usageUnlimited', { used }) : t('usage', { used, total: room.budget.totalTokens })}
          </p>
          {!terminal && (
            <div className="flex flex-wrap gap-2">
              {canAdvance && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={!writable}
                  onClick={() => void execute('advance')}
                >
                  {t('advance')}
                </Button>
              )}
              {canAbandon && client && !confirming && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={!writable}
                  onClick={() =>
                    setConfirmation({
                      action: 'abandonStep',
                      client,
                      roomId: room.roomId,
                      phaseGeneration: room.phaseGeneration,
                    })
                  }
                >
                  {t('abandonStep')}
                </Button>
              )}
              {client?.supportsExperimental?.('groupChatBudgetExtensionV1') === true &&
                hasExtendableBudget(room) && (
                  <GroupBudgetExtension
                    client={client}
                    room={room}
                    events={snapshot.events}
                    writable={writable}
                    refresh={refresh}
                  />
                )}
              {client?.supportsExperimental?.('groupChatCharterUpdateV1') === true && (
                <GroupCharterEditor
                  key={room.roomId}
                  client={client}
                  room={room}
                  writable={writable}
                  refresh={refresh}
                />
              )}
              {onJoinMember &&
                client?.supportsExperimental?.('groupChatMemberJoinV1') === true &&
                (room.phase === 'discussing' || room.paused) && (
                  <Button
                    ref={joinButton}
                    type="button"
                    variant="outline"
                    disabled={!writable}
                    onClick={() => {
                      returnJoinFocus.current = true
                      onJoinMember()
                    }}
                  >
                    {t('joinMember')}
                  </Button>
                )}
            </div>
          )}
          <GroupMemberList
            room={room}
            onOpenProcess={onOpenProcess}
            writable={
              writable &&
              client?.supportsExperimental?.('groupChatMemberControlV1') === true &&
              !terminal
            }
            onRemove={memberId => void execute('removeMember', { memberId })}
            onRestore={memberId => void execute('restoreMember', { memberId })}
            onSetAuthor={
              writable &&
              client?.supportsExperimental?.('groupChatAuthorControlV1') === true &&
              !terminal
                ? memberId => void execute('setAuthor', { memberId })
                : undefined
            }
          />
        </div>
      </DisclosureSection>
    </section>
  )
}
