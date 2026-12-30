import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ArrowUp } from 'lucide-react'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { splitTopic } from './groupChatDraft'
import { createRandomUuid } from '@/lib/random-id'
import { redirectsRoom } from './groupDirection'
import { GroupMentionInput } from './GroupMentionInput'
import { mentionedMembers } from './groupMentions'
import type { ConsultExchange } from './groupConsult'
import { GROUP_ATTACHMENT_MAX_FILES, useGroupAttachmentUploader } from './groupAttachments'
import { GroupAttachmentButton, GroupAttachmentList } from './GroupAttachmentTray'
import { useGroupAttachments } from './useGroupAttachments'
import { groupModelErrorKey } from './groupModelError'

const known: Record<string, string> = {
  GROUP_CHAT_BUSY_WORKSPACE: 'issue.GROUP_CHAT_BUSY_WORKSPACE',
  GROUP_CHAT_STALE: 'roomChanged',
  GROUP_CHAT_CHARTER_TOO_LARGE: 'charterTooLarge',
  GROUP_CHAT_ATTACHMENT_UNAVAILABLE: 'charterAttachmentDenied',
  GROUP_CHAT_INVALID_COMMAND: 'commandRejected',
  GROUP_CHAT_INVALID_STATE: 'commandRejected',
}

/**
 * Normal messages stay in the room's chat. Only the separate meeting action writes
 * the charter and starts the phase pipeline.
 */
export function GroupTopicComposer({
  client,
  room,
  writable,
  draftEditable = writable,
  refresh,
  tools,
  suggestion,
  latestChat,
  latestTurn,
}: {
  client: GatewayClient
  room: GroupRoomState
  writable: boolean
  draftEditable?: boolean
  tools?: ReactNode
  suggestion?: ConsultExchange
  latestChat?: ConsultExchange
  latestTurn?: ConsultExchange
  refresh: () => void
}) {
  const { t } = useTranslation('groupChat')
  const hint = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState('')
  const [meetingDraft, setMeetingDraft] = useState<string | null>(null)
  const [meetingContext, setMeetingContext] = useState<{
    exchange?: ConsultExchange; base: string; include?: boolean
  }>({ base: '' })
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [directionReceived, setDirectionReceived] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  const existing = room.charter.attachments.map(item => item.path)
  const attachments = useGroupAttachments(
    useGroupAttachmentUploader(),
    room.roomId,
    GROUP_ATTACHMENT_MAX_FILES - existing.length,
    writable && pending !== client
  )
  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client, room.roomId]
  )

  const chatRequest = useRef<{key: string; id: string} | null>(null)
  const message = text.trim() || (attachments.paths.length ? t('attachmentTray.read') : '')
  const { topic, background } = splitTopic(meetingDraft ?? '')
  const busy = pending === client
  const canSend = writable && !busy && attachments.items.every(item => item.status === 'ready')
  const canSubmit = canSend && !!message && [...message].length <= 4000
  const canSummarize = !message && canSend && latestTurn && !latestTurn.slots.some(slot => slot.state === 'pending') &&
    latestTurn.slots.filter(slot => slot.state === 'answered' && slot.memberId !== room.author).length >= 2
  const files = [...new Set([...existing, ...attachments.paths])]

  function openMeeting() {
    setFailure(null)
    setMeetingDraft(!text.trim() && suggestion?.question ? suggestion.question : '')
    setMeetingContext({ exchange: latestChat, base: room.charter.background ?? '' })
  }

  const recent = meetingContext.exchange
  const refersToChat = !!topic && (topic === recent?.question ||
    /刚才|刚刚|上述|上文|上面|前面|前述|之前的|上(?:一|次)(?:条|个|份|轮|次)|\b(?:above|previous|earlier|just (?:discussed|proposed|wrote))\b/iu.test(meetingDraft ?? ''))
  const includeChat = meetingContext.include ?? refersToChat

  function agendaBackground() {
    const base = background || meetingContext.base
    if (!includeChat || !recent?.question) return base
    const answers = recent.slots.flatMap(slot => slot.state === 'answered'
      ? [slot.markdown.replace(/(?:^|\n)\[SUGGEST_MEETING\]\s*$/u, '').trim()] : [])
    const quote = [t('casual.quotedChat'), recent.question, ...answers].join('\n\n')
    const prefix = base ? base + '\n\n' : ''
    const used = [topic, room.charter.goal, prefix, ...(room.charter.corrections ?? [])]
      .reduce((sum, value) => sum + [...(value ?? '')].length, 0)
    const available = room.policy.maxCharterChars - used
    const chars = [...quote]
    if (chars.length <= available) return prefix + quote
    if (available < 32) throw new Error('GROUP_CHAT_CHARTER_TOO_LARGE')
    return prefix + chars.slice(0, available - 1).join('') + '…'
  }

  async function submit(meeting = false) {
    if (operation.current || (meeting ? !canSend || !topic : !canSubmit)) return
    const controller = new AbortController()
    operation.current = controller
    setPending(client)
    setFailure(null)
    const api = createGatewayGroupChat(client)
    try {
      if (!meeting) {
        const targets = mentionedMembers(message, room.members)
        const key = JSON.stringify([message, targets, attachments.paths])
        if (chatRequest.current?.key !== key) chatRequest.current = {key, id: createRandomUuid()}
        await api.consult({roomId: room.roomId, expectedSequence: room.lastSequence,
          clientRequestId: chatRequest.current.id, question: message, targets, meetingFollowUp: true,
          ...(attachments.paths.length > 0 && {attachments: attachments.paths})}, controller.signal)
        if (operation.current === controller) {
          setDirectionReceived(!targets.length && redirectsRoom(message))
          setText('')
          attachments.clear()
          chatRequest.current = null
        }
        return
      }
      const meetingFiles = files
      const meetingBackground = agendaBackground()
      const reuseCharter = topic === room.charter.topic && (room.charter.background ?? '') === meetingBackground &&
        meetingFiles.length === existing.length && meetingFiles.every(path => existing.includes(path))
      const updated = reuseCharter ? { room } : await api.updateCharter(
        {
          roomId: room.roomId,
          expectedSequence: room.lastSequence,
          charter: {
            topic,
            goal: room.charter.goal,
            ...(meetingBackground ? { background: meetingBackground } : {}),
            ...(meetingFiles.length ? { attachments: meetingFiles } : {}),
            corrections: room.charter.corrections ?? [],
          },
        },
        controller.signal
      )
      if (operation.current !== controller) return
      await api.control(
        'start',
        { roomId: room.roomId, expectedSequence: updated.room.lastSequence },
        controller.signal
      )
      if (operation.current === controller) {
        setMeetingDraft(null)
        attachments.clear()
      }
    } catch (error) {
      if (operation.current !== controller) return
      const label = error instanceof Error ? error.message : ''
      setFailure(groupModelErrorKey(error) ?? known[label] ?? 'commandUnconfirmed')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return (
    <>
    <form
      data-testid="group-chat-topic-composer"
      className="group-compose-frame"
      {...attachments.dropTarget}
      onClick={event => {
        // The whole area focuses the input, so the user can start typing anywhere.
        if (event.target === event.currentTarget) input.current?.focus()
      }}
      onSubmit={event => {
        event.preventDefault()
        void submit()
      }}
    >
      {suggestion && !text.trim() && <p className="text-sm text-text-secondary">{t('casual.consentHint')}</p>}
      {directionReceived && <p role="status" className="text-sm text-text-secondary">{t('casual.directionReceived')}</p>}
      <GroupAttachmentList attachments={attachments} disabled={busy} />
      <GroupMentionInput members={room.members}
        inputRef={input}
        value={text}
        disabled={!draftEditable || busy}
        aria-label={t('casual.input')}
        aria-describedby={hint}
        placeholder={t('casual.openPlaceholder')}
        onValue={value => {
          setDirectionReceived(false)
          setFailure(null)
          setText(value)
        }}
      />
      <div className="group-compose-toolbar">
        <GroupAttachmentButton attachments={attachments} disabled={!writable || busy}
          meeting={{label:t(suggestion && !text.trim() ? 'casual.accept' : 'casual.meeting'), disabled:!canSend, start:openMeeting}} />
        {tools}
        {canSummarize && <Button type="button" variant="ghost" size="sm" onClick={() => {
          setText(t('casual.summaryPrompt'))
          input.current?.focus()
        }}>{t('casual.summarize')}</Button>}
        <p id={hint} className={failure ? "text-sm text-destructive" : "sr-only"}>
          {failure ? t(failure) : t('casual.openPlaceholder')}
        </p>
        <div className="contents">
          <Button type="submit" size="icon" className="group-topic-send" title={t('casual.send')} aria-label={t(busy ? 'working' : 'casual.send')} disabled={!canSubmit}>
            <ArrowUp aria-hidden="true" />
          </Button>
        </div>
      </div>
    </form>
    {meetingDraft !== null && <ModalDialog title={t('casual.meeting')} testId="group-meeting-agenda" pending={busy}
      closeLabel={t('detail.close')} onClose={() => { if (!busy) setMeetingDraft(null) }}>
      <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(true) }}>
        <label className="block space-y-2">
          <span>{t('casual.agenda')}</span>
          <textarea value={meetingDraft} disabled={busy} onChange={event => setMeetingDraft(event.target.value)}
            className="block min-h-28 w-full rounded-lg border border-border bg-background p-3" />
        </label>
        {recent?.question && <label className="flex min-w-0 items-center gap-2 text-sm">
          <input type="checkbox" checked={includeChat} disabled={busy}
            onChange={event => setMeetingContext({ ...meetingContext, include: event.target.checked })} />
          <span className="truncate" title={recent.question}>{t('casual.includeChat', { question: recent.question })}</span>
        </label>}
        {failure && <p role="status">{t(failure)}</p>}
        <Button type="submit" disabled={!topic || !canSend}>{t('casual.meeting')}</Button>
      </form>
    </ModalDialog>}
    </>
  )
}
