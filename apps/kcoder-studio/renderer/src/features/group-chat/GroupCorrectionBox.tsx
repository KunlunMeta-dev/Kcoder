import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ActionMenu, type MenuPosition } from '@/components/common/ActionMenu'
import { ArrowUp, CornerUpRight } from 'lucide-react'
import { redirectsRoom } from './groupDirection'
import { GroupMentionInput } from './GroupMentionInput'
import { mentionName, mentionedMembers } from './groupMentions'
import { createRandomUuid } from '@/lib/random-id'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type {
  GroupChatCharterUpdateParams,
  GroupRoomState,
} from '../../../../shared/generated/contracts'
import { correctionCharter, MAX_CHARTER_CORRECTIONS } from './groupRoomRecord'
import { GROUP_ATTACHMENT_MAX_FILES, useGroupAttachmentUploader } from './groupAttachments'
import { GroupAttachmentButton, GroupAttachmentList } from './GroupAttachmentTray'
import { useGroupAttachments } from './useGroupAttachments'
import { groupModelErrorKey } from './groupModelError'

const known: Record<string, string> = {
  GROUP_CHAT_BUSY_WORKSPACE: 'issue.GROUP_CHAT_BUSY_WORKSPACE',
  GROUP_CHAT_RUNTIME_NOT_ACTIVE: 'roomChanged',
  GROUP_CHAT_STALE: 'roomChanged',
  GROUP_CHAT_CHARTER_TOO_LARGE: 'charterTooLarge',
  GROUP_CHAT_ATTACHMENT_UNAVAILABLE: 'charterAttachmentDenied',
  GROUP_CHAT_INVALID_COMMAND: 'commandRejected',
  GROUP_CHAT_INVALID_STATE: 'commandRejected',
}

/**
 * The user's primary way to steer a room: a correction appended to the charter.
 * The host interrupts running work and returns the room to discussion.
 */
export function GroupCorrectionBox({
  client,
  room,
  writable,
  draftEditable = writable,
  answering = false,
  refresh,
  tools,
}: {
  client: GatewayClient
  room: GroupRoomState
  writable: boolean
  draftEditable?: boolean
  answering?: boolean
  refresh: () => void
  /** Room settings shown at the composer's left, such as model auto arbitration. */
  tools?: ReactNode
}) {
  const { t } = useTranslation('groupChat')
  const hint = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState('')
  const [original, setOriginal] = useState<GroupChatCharterUpdateParams | null>(null)
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [directionReceived, setDirectionReceived] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client, room.roomId]
  )

  const mentionRequest = useRef<{key: string; id: string} | null>(null)
  const [directionMenu, setDirectionMenu] = useState<MenuPosition | null>(null)
  const [redirect, setRedirect] = useState(false)
  const existing = room.charter.corrections ?? []
  const files = room.charter.attachments.map(item => item.path)
  const attachments = useGroupAttachments(
    useGroupAttachmentUploader(),
    room.roomId,
    GROUP_ATTACHMENT_MAX_FILES - files.length,
    writable && pending !== client && !original
  )
  // A lost receipt is settled by the durable charter, never by sending again blindly.
  const confirmed =
    !!original &&
    JSON.stringify(existing) === JSON.stringify(original.charter.corrections) &&
    JSON.stringify(files) === JSON.stringify(original.charter.attachments ?? []) &&
    room.lastSequence > original.expectedSequence
  const attempt = confirmed ? null : original
  const value = confirmed ? '' : text
  const busy = pending === client
  const full = existing.length >= MAX_CHARTER_CORRECTIONS
  const added = attachments.paths.filter(path => !files.includes(path))
  const mentions = mentionedMembers(value, room.members)
  let intent = value.trim()
  for (const member of room.members) {
    if (mentions.includes(member.profile.memberId)) intent = intent.replace('@' + mentionName(member.profile, room.members), '').trim()
  }
  const statusOnly = /^(?:当前进度是|当前进度|(?:现在|目前|当前)?进度如何|进度怎么样|查(?:一下)?进度|(?:现在|目前)?做到哪一步了|what(?:'s| is) the (?:current )?status)[？?。.!！]*$/iu.test(intent)
  const explicitChange = redirectsRoom(intent)
  const changeDirection = redirect || explicitChange
  const roomCorrection = !!attempt || (changeDirection && !statusOnly && !answering && !room.paused && !mentions.length)
  const showLimit = full && roomCorrection
  const consultingWhileAsked = answering && mentions.length > 0
  const ask = (consultingWhileAsked || !!room.paused || statusOnly || (!changeDirection && !answering)) && (!!value.trim() || (!!room.paused && added.length > 0))
  const sendMessage = !ask && (answering || !!room.paused || mentions.length > 0)
  const hasInput = ((!full || ask || sendMessage) && !!value.trim()) || added.length > 0
  const canSubmit = writable && !busy && attachments.items.every(item => item.status === 'ready') && (!!attempt || hasInput)
  const { clear: clearAttachments } = attachments
  useEffect(() => {
    if (confirmed) clearAttachments()
  }, [confirmed, clearAttachments])

  async function submit() {
    if (!canSubmit || operation.current) return
    const params = attempt ?? {
      roomId: room.roomId,
      expectedSequence: room.lastSequence,
      charter: correctionCharter(room, full ? '' : value.trim(), added),
    }
    const controller = new AbortController()
    operation.current = controller
    if (!ask && !sendMessage) setOriginal(params)
    setPending(client)
    setFailure(null)
    try {
      const api = createGatewayGroupChat(client)
      if (ask && !attempt) {
        const targets = mentions
        const key = JSON.stringify(['ask', value, targets, attachments.paths])
        if (mentionRequest.current?.key !== key) mentionRequest.current = {key, id:createRandomUuid()}
        await api.consult({roomId:room.roomId, expectedSequence:room.lastSequence, clientRequestId:mentionRequest.current.id,
          question:value.trim() || t('attachmentTray.read'), targets, meetingFollowUp:!room.paused && !consultingWhileAsked, attachments:attachments.paths}, controller.signal)
        mentionRequest.current = null
      } else if (sendMessage && !attempt) {
        const content = [value.trim(), ...attachments.paths].filter(Boolean).join('\n')
        const key = JSON.stringify([content, mentions])
        if (mentionRequest.current?.key !== key) mentionRequest.current = {key, id: createRandomUuid()}
        const expectedSequence = added.length
          ? (await api.updateCharter({roomId: room.roomId, expectedSequence: room.lastSequence, charter: correctionCharter(room, '', added)}, controller.signal)).room.lastSequence
          : room.lastSequence
        await api.send({roomId: room.roomId, expectedSequence, clientMessageId: mentionRequest.current.id, content, mentions, interrupt: false}, controller.signal)
        mentionRequest.current = null
      } else if (attempt) {
        await api.updateCharter(params, controller.signal)
      } else {
        await api.withCurrentCharter(room, location => {
          const current = { ...params, ...location }
          setOriginal(current)
          return api.updateCharter(current, controller.signal)
        }, controller.signal)
      }
      if (operation.current === controller) {
        setDirectionReceived(roomCorrection)
        setOriginal(null)
        setRedirect(false)
        setText('')
        attachments.clear()
      }
    } catch (error) {
      if (operation.current !== controller) return
      const label = error instanceof Error ? error.message : ''
      const rejection = groupModelErrorKey(error) ?? known[label]
      if (rejection) setOriginal(null)
      setFailure(rejection ?? 'commandUnconfirmed')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return (
    <form
      data-testid="group-chat-correction"
      data-host-reply={answering || undefined}
      className={'group-compose-frame ' + (answering ? 'border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-950' : 'border-border bg-background')}
      {...attachments.dropTarget}
      // A click on the composer's empty space starts typing, as in a chat app.
      onMouseDown={event => {
        if (event.target === event.currentTarget) {
          event.preventDefault()
          input.current?.focus()
        }
      }}
      onContextMenu={event => {
        if (answering || room.paused || !writable || busy || attempt) return
        if (event.target instanceof HTMLTextAreaElement && event.target.selectionStart !== event.target.selectionEnd) return
        event.preventDefault()
        setDirectionMenu({left:event.clientX, top:event.clientY})
      }}
      onSubmit={event => {
        event.preventDefault()
        void submit()
      }}
    >
      {directionReceived && <p role="status" className="text-sm text-text-secondary">{t('casual.directionReceived')}</p>}
      <GroupAttachmentList attachments={attachments} disabled={busy || !!attempt} />
      <label className="flex min-w-0">
        <span className="sr-only">{t(roomCorrection ? 'correction.label' : 'casual.input')}</span>
        <GroupMentionInput members={room.members} onRedirect={setRedirect}
          inputRef={input}
          value={value}
          disabled={!draftEditable || busy || !!attempt}
          aria-describedby={hint}
          placeholder={t(room.paused ? 'work.pausedAsk' : answering ? 'replyToHost' : redirect ? 'correction.placeholder' : 'casual.placeholder')}
          onValue={next => {
            setDirectionReceived(false)
            if (confirmed) setOriginal(null)
            setFailure(null)
            setText(next)
          }}
        />
      </label>
      <p id={hint} className={showLimit ? 'text-text-secondary' : 'sr-only'}>
        {t(showLimit ? 'correction.limit' : roomCorrection ? 'correction.explanation' : answering ? 'replyToHost' : 'casual.placeholder')}
      </p>
      <div className="group-compose-toolbar">
        <GroupAttachmentButton attachments={attachments} disabled={!writable || busy || !!attempt} />
        {tools}
        {directionMenu && <ActionMenu ariaLabel={t('casual.redirect')} testId="group-composer-menu" triggerClassName="hidden"
          contextMenuPosition={directionMenu} onContextMenuClose={() => setDirectionMenu(null)} items={[{
            label:t('casual.redirect'), icon:CornerUpRight, testId:'group-redirect-option', checked:redirect,
            onSelect:() => { setDirectionMenu(null); setRedirect(!redirect); input.current?.focus() },
          }]} />}
        <div className="contents">
          {attempt && !busy && room.lastSequence > attempt.expectedSequence && (
            <Button type="button" variant="ghost" onClick={() => setOriginal(null)}>
              {t('correction.rewrite')}
            </Button>
          )}
          <Button type="submit" size="icon" disabled={!canSubmit} className="group-topic-send" aria-label={t(busy ? 'working' : attempt ? 'checkCharterUpdate' : roomCorrection ? 'correction.submit' : 'casual.send')}>
            <ArrowUp aria-hidden="true" />
          </Button>
        </div>
      </div>
      {failure && !confirmed && <p role="status">{t(failure)}</p>}
    </form>
  )
}
