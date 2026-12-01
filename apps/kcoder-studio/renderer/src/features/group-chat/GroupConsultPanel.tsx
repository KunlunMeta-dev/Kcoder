import { GroupAvatarMention } from './GroupAvatarMention'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { GroupMentionInput } from './GroupMentionInput'
import { mentionedMembers } from './groupMentions'
import { ArrowUp, AtSign, TextQuote, X } from 'lucide-react'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat, GROUP_CHAT_CONSULT_CAPABILITY, GROUP_CHAT_FOLLOW_UP_CAPABILITY } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import { createRandomUuid } from '@/lib/random-id'
import { cn } from '@/lib/utils'
import type {
  GroupChatConsultAskParams,
  GroupRoomState,
} from '../../../../shared/generated/contracts'
import {
  consultBlocker,
  consultCandidates,
  consultThread,
  MAX_CONSULT_QUESTION_CHARS,
  MAX_CONSULT_TARGETS,
  type ConsultExchange,
  type ConsultSlot,
} from './groupConsult'
import { GroupAttachmentButton, GroupAttachmentList } from './GroupAttachmentTray'
import { GROUP_ATTACHMENT_MAX_FILES, useGroupAttachmentUploader } from './groupAttachments'
import { useGroupAttachments } from './useGroupAttachments'
import { GroupMemberAvatar } from './GroupMemberBadge'
import { DESKTOP_CHAT_CONTENT_BASE_CLASS } from '@/components/layout/workbench/paneLayoutStyles'

/** A quoted message the consult question starts from; `nonce` lets the same one be quoted again. */
export type GroupConsultPrefill = { nonce: number; text: string; sourceSequence?: number; memberId?: string }

// Refusals that prove the question was not recorded, so it can be asked afresh.
const refused: Record<string, string> = {
  GROUP_CHAT_STALE: 'roomChanged',
  GROUP_CHAT_INVALID_COMMAND: 'commandRejected',
  GROUP_CHAT_INVALID_STATE: 'commandRejected',
  GROUP_CHAT_DISABLED: 'consult.unsupported',
}

/**
 * The user's private consultation of the room. Members never see the questions or
 * answers, and asking does not change the discussion. Naming nobody asks the recorder,
 * or the arbiter in a room without one.
 */
export function GroupConsult({
  client,
  snapshot,
  room,
  ready,
  refresh,
  prefill = null,
  composerOnly = false,
  onCloseQuote,

  tools,
}: {
  client: GatewayClient | null
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
  ready: boolean
  refresh: () => void
  /** A message the user right-clicked to ask about; it fills the question, never sends. */
  onCloseQuote?: () => void
  composerOnly?: boolean
  tools?: ReactNode

  prefill?: GroupConsultPrefill | null
}) {
  const { t, i18n } = useTranslation('groupChat')
  const hint = useId()
  const heading = useId()
  const [text, setText] = useState('')
  const [quote, setQuote] = useState<GroupConsultPrefill | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [chosen, setChosen] = useState<readonly string[]>([])
  const [original, setOriginal] = useState<GroupChatConsultAskParams | null>(null)
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const operation = useRef<AbortController | null>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const input = useRef<HTMLTextAreaElement>(null)
  // Keep the typed draft when the user quotes another speaker.
  const [applied, setApplied] = useState<number | null>(null)
  if (prefill && prefill.nonce !== applied && !original) {
    setApplied(prefill.nonce)
    setQuote(prefill.text ? prefill : null)
    setExpanded(false)
    setChosen(prefill.memberId ? [prefill.memberId] : [])
    setFailure(null)
  }
  useEffect(() => {
    if (prefill) input.current?.focus({ preventScroll: true })
  }, [prefill])
  useEffect(
    () => () => {
      operation.current?.abort()
      operation.current = null
    },
    [client, room.roomId]
  )

  const thread = useMemo(() => consultThread(snapshot.events, room), [snapshot.events, room])
  useEffect(() => {
    const element = viewport.current
    if (!composerOnly && follow.current && element) element.scrollTop = element.scrollHeight
  }, [composerOnly, thread])
  const names = useMemo(
    () => new Map(room.members.map(({ profile }) => [profile.memberId, profile.displayName])),
    [room.members]
  )
  const list = (ids: readonly string[]) =>
    new Intl.ListFormat(i18n.resolvedLanguage).format(
      ids.map(id => names.get(id) ?? t('unknownMember'))
    )
  const candidates = consultCandidates(room)
  // A member who went offline can no longer be named; the host would refuse the question.
  const named = mentionedMembers(text, room.members)
  const targets = candidates.filter(({profile}) => chosen.includes(profile.memberId) || named.includes(profile.memberId)).map(({profile}) => profile.memberId)
  const extended = client?.supportsExperimental?.(GROUP_CHAT_FOLLOW_UP_CAPABILITY) === true
  const supported = client?.supportsExperimental?.(GROUP_CHAT_CONSULT_CAPABILITY) === true && (!composerOnly || extended)
  const blocker = supported ? (composerOnly && room.phase === 'configuring' && !room.paused ? undefined : consultBlocker(room)) : 'unsupported'
  // A lost receipt is settled by the recorded question, never by asking again blindly.
  const confirmed =
    !!original && thread.some(item => item.clientRequestId === original.clientRequestId)
  const attempt = confirmed ? null : original
  const value = confirmed ? '' : text
  const busy = pending === client
  const connected = !!client && ready && !snapshot.readOnly && supported
  const draftEditable = !!client && !snapshot.readOnly && supported && blocker !== 'configuring' && !busy && !attempt
  const editable = draftEditable && ready && !blocker
  const uploader = useGroupAttachmentUploader()
  const attachments = useGroupAttachments(extended ? uploader : null, room.roomId, GROUP_ATTACHMENT_MAX_FILES, editable)
  const question = [confirmed ? null : quote?.text, value.trim()].filter(Boolean).join('\n\n') || (attachments.paths.length ? t('attachmentTray.read') : '')
  const filesReady = attachments.items.every(item => item.status === 'ready')
  const { clear } = attachments
  if (confirmed && quote) setQuote(null)
  useEffect(() => { if (confirmed) clear() }, [confirmed, clear])
  // Checking an unconfirmed question is allowed in any state: the host answers a
  // repeated request with the original row before it looks at the room's state.
  const canSubmit =
    connected &&
    !busy &&
    (!!attempt ||
      (!blocker && targets.length <= MAX_CONSULT_TARGETS && filesReady && !!question && [...question].length <= MAX_CONSULT_QUESTION_CHARS))
  // While a question is in flight its targets live in the attempt, not the selection.
  const shown = attempt ? (attempt.targets ?? []) : targets
  const full = shown.length >= MAX_CONSULT_TARGETS

  async function submit() {
    if (!client || !canSubmit || operation.current) return
    const params: GroupChatConsultAskParams = attempt ?? {
      roomId: room.roomId,
      expectedSequence: room.lastSequence,
      clientRequestId: createRandomUuid(),
      question,
      ...(quote?.sourceSequence && { sourceSequence: quote.sourceSequence }),
      ...(composerOnly && !room.paused && { meetingFollowUp: true }),
      ...(attachments.paths.length && { attachments: attachments.paths }),
      ...(targets.length ? { targets } : {}),
    }
    const controller = new AbortController()
    operation.current = controller
    setOriginal(params)
    setChosen([])
    setPending(client)
    setFailure(null)
    try {
      await createGatewayGroupChat(client).consult(params, controller.signal)
      if (operation.current === controller) {
        setOriginal(null)
        setText('')
        setQuote(null)
        setChoosing(false)
        attachments.clear()
        onCloseQuote?.()
      }
    } catch (error) {
      if (operation.current !== controller) return
      const label = error instanceof Error ? error.message : ''
      // The draft and its targets are kept, so a refused question can simply be asked again.
      if (refused[label]) {
        setOriginal(null)
        setChosen(params.targets ?? [])
      }
      setFailure(refused[label] ?? 'consult.unconfirmed')
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(null)
        refresh()
      }
    }
  }

  return (
    <section
      aria-labelledby={heading}
      data-testid="group-chat-consult"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div ref={viewport} hidden={composerOnly}
        onScroll={event => { const el = event.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48 }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
      <h3 id={heading} className="sr-only">
        {t('consult.heading')}
      </h3>
      {thread.some(item => !item.meetingFollowUp) ? (
        <ol
          aria-label={t('consult.thread')}
          data-testid="group-chat-consult-thread"
          className="min-w-0 space-y-5"
        >
          {thread.filter(item => !item.meetingFollowUp).map(item => (
            <ConsultExchangeItem
              key={item.questionSequence}
              item={item}
              members={room.members}
              names={names}
              list={list}
            />
          ))}
        </ol>
      ) : (
        <p className="text-text-secondary">{t('consult.empty')}</p>
      )}
      </div>
      <form
        {...attachments.dropTarget}
        className={`group-consult-composer group-compose-frame mb-4 mt-2 ${DESKTOP_CHAT_CONTENT_BASE_CLASS}`}
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        <div className="col-span-2">
        <GroupAttachmentList attachments={attachments} disabled={!editable} />
        {quote && !confirmed && <div className="space-y-1">
          <div className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-sm">
            <button type="button" className="flex items-center gap-1" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <TextQuote size={14} />{t('consult.quotedFragment')}
            </button>
            <button type="button" aria-label={t('consult.removeQuote')} disabled={!draftEditable} onClick={() => setQuote(null)}><X size={14} /></button>
          </div>
          {expanded && <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words text-sm">{quote.text}</p>}
        </div>}
        </div>
        <label className="block min-w-0 flex-1">
          <span className="sr-only">{t('consult.label')}</span>
          <GroupMentionInput members={room.members} channel={composerOnly ? 'meeting' : 'consult'}
            inputRef={input}
            data-testid="group-chat-consult-input"
            value={value}
            maxLength={MAX_CONSULT_QUESTION_CHARS}
            disabled={!draftEditable}
            aria-describedby={hint}
            placeholder={t(composerOnly ? 'consult.meetingPlaceholder' : 'consult.placeholder')}
            onValue={next => {
              if (confirmed) setOriginal(null)
              setFailure(null)
              setText(next)
            }}
          />
        </label>
        <div className="contents">
          <div id={hint} className="col-span-2 min-w-0 space-y-1 text-sm text-text-secondary empty:hidden">
            {shown.length > 0 && <p data-testid="group-chat-consult-audience">
              {t('consult.askedTo', { names: list(shown) })}
              {full && ` ${t('consult.targetLimit', { count: MAX_CONSULT_TARGETS })}`}
            </p>}
            {!!question && [...question].length > MAX_CONSULT_QUESTION_CHARS && <p>{t('consult.tooLong', { count: MAX_CONSULT_QUESTION_CHARS })}</p>}
            {blocker && <p data-testid="group-chat-consult-blocked">{t(`consult.${blocker}`)}</p>}
          </div>
          {choosing && <div className="flex w-full flex-wrap gap-1 rounded-md bg-muted px-1 py-1">
          {candidates.map(({ profile }) => {
            const selected = shown.includes(profile.memberId)
            return (
              <Button
                key={profile.memberId}
                data-target-member-id={profile.memberId}
                type="button"
                size="sm"
                variant={selected ? 'secondary' : 'ghost'}
                aria-pressed={selected}
                disabled={!editable || (!selected && full)}
                className={cn('max-md:min-h-11', selected && 'font-medium')}
                onClick={() => {
                  setFailure(null)
                  setChosen(current =>
                    current.includes(profile.memberId)
                      ? current.filter(id => id !== profile.memberId)
                      : [...current, profile.memberId]
                  )
                }}
              >
                {t('consult.mention', { name: profile.displayName })}
              </Button>
            )
          })}
          </div>}
          <div className="group-compose-toolbar">
        <GroupAttachmentButton attachments={attachments} disabled={!editable} />
        <div
          role="group"
          aria-label={t('consult.targets')}
          data-testid="group-chat-consult-targets"
          className="contents"
        >
          {tools}
          {onCloseQuote && <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={onCloseQuote}>{t('close')}</Button>}
          <Button type="button" size="sm" variant="ghost" aria-expanded={choosing}
            data-testid="group-chat-mention-toggle" onClick={() => setChoosing(value => !value)}
            aria-label={t('consult.targets')} className="gap-1 text-text-secondary">
            <AtSign aria-hidden="true" className="size-4" />{t('consult.members')}
          </Button>

        </div>
          <div className="contents">
            {attempt && !busy && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setOriginal(null)
                  setChosen(attempt.targets ?? [])
                }}
              >
                {t('consult.rewrite')}
              </Button>
            )}
            <Button
              type="submit"
              data-testid="group-chat-consult-submit"
              disabled={!canSubmit}
              size="icon"
              aria-label={t(busy ? 'consult.working' : attempt ? 'consult.checkOriginal' : 'consult.submit')}
              title={t('consult.submit')}
              className="group-topic-send"
            >
              <ArrowUp aria-hidden="true" />
            </Button>
          </div></div>
        </div>
        {failure && !confirmed && <p className="col-span-2" role="status">{t(failure)}</p>}
      </form>
    </section>
  )
}

function ConsultExchangeItem({
  item,
  members,
  names,
  list,
}: {
  item: ConsultExchange
  members: GroupRoomState['members']
  names: ReadonlyMap<string, string>
  list: (ids: readonly string[]) => string
}) {
  const { t } = useTranslation('groupChat')
  return (
    <li
      data-testid="group-chat-consult-exchange"
      data-question-sequence={item.questionSequence}
      className="min-w-0 space-y-4"
    >
      <div className="group-chat-bubble ml-auto w-fit max-w-[85%] space-y-1 rounded-xl border border-border/50 bg-text-primary/5 px-4 py-3">
        <p className="text-text-secondary">
          {t('consult.you')}
          {item.targets.length > 0 && ` · ${t('consult.askedTo', { names: list(item.targets) })}`}
        </p>
        {item.question === undefined ? (
          <p className="text-text-secondary">{t('consult.questionNotLoaded')}</p>
        ) : (
          <p className="whitespace-pre-wrap break-words">{[item.question, ...(item.attachments ?? [])].join('\n')}</p>
        )}
      </div>
      <ul className="min-w-0 space-y-2">
        {item.slots.map(slot => {
          const index = members.findIndex(member => member.profile.memberId === slot.memberId)
          return (
            <ConsultSlotItem
              key={slot.memberId}
              slot={slot}
              model={members[index]?.profile.modelSelection}
              color={index >= 0 ? index % 8 : undefined}
              name={names.get(slot.memberId) ?? t('unknownMember')}
            />
          )
        })}
      </ul>
    </li>
  )
}

function ConsultSlotItem({ slot, name, model, color }: { slot: ConsultSlot; name: string; color?: number; model?: GroupRoomState['members'][number]['profile']['modelSelection'] }) {
  const { t } = useTranslation('groupChat')
  return (
    <li
      data-testid="group-chat-consult-answer"
      data-member-id={slot.memberId}
      data-member-color={color}
      data-state={slot.state}
      className="flex min-w-0 items-start gap-3"
    >
      <GroupAvatarMention name={name} memberId={slot.memberId} channel="consult"><GroupMemberAvatar name={name} model={model} /></GroupAvatarMention>
      <div className="min-w-0 max-w-3xl flex-1 space-y-1">
      <p className="group-chat-member-name break-words text-sm font-medium">{name}</p>
      <div className="group-chat-bubble w-fit max-w-full space-y-1 rounded-xl border border-border/50 bg-background px-4 py-3 leading-relaxed">
      {slot.state === 'pending' && <p role="status">{t('consult.answering')}</p>}
      {slot.state === 'answered' && (
        <div className="min-w-0 break-words">
          <AssistantMarkdown content={slot.markdown} />
        </div>
      )}
      {slot.state === 'failed' && (
        <p>
          {t('consult.failed', {
            reason: slot.providerFailure
              ? t(`advanced.providerFailure.${slot.providerFailure}`)
              : t(`advanced.outcome.${slot.outcome}`),
          })}
        </p>
      )}
      {slot.state === 'unavailable' && (
        <p className="text-text-secondary">{t(`consult.unavailable.${slot.reason}`)}</p>
      )}
      </div>
      </div>
    </li>
  )
}
