import { GroupHostQuestion } from './GroupHostQuestion'
import { GroupAvatarMention } from './GroupAvatarMention'
import { GroupWorkBubble, GroupWorkReader } from './GroupWorkBubble'
import type { MemberWork } from './groupThinking'
import { chatPreview, memberPreview } from './chatPreview'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AvatarMentions } from './groupMentions'
import { AtSign, Copy, MessageCircleQuestion } from 'lucide-react'
import { ActionMenu, type MenuPosition } from '@/components/common/ActionMenu'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { ScrollToBottomButton } from '@/components/chat/ScrollToBottomButton'
import { DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS } from '@/components/layout/workbench/paneLayoutStyles'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { GroupMember, GroupPhase } from '../../../../shared/generated/contracts'
import { GroupEvidenceList, GroupMemberAvatar } from './GroupMemberBadge'
import type { GroupConsultPrefill } from './GroupConsultPanel'
import type { GroupMessageRow } from './groupRoomPresentation'
import { hasVisibleCallProcess } from './groupCallProcess'


/** Longest quote a right-click consult copies into the question. */
const MAX_QUOTE_CHARS = 1_500

function quoteOf(row: GroupMessageRow) {
  const text = (row.body ?? row.item?.summary ?? '').trim()
  const chars = [...text]
  return chars.length > MAX_QUOTE_CHARS ? `${chars.slice(0, MAX_QUOTE_CHARS).join('')}…` : text
}

/** A record item asked to see its source; the nonce lets the same row be requested again. */
export type GroupFeedFocus = { sequence: number; nonce: number }

/**
 * Read-only stream of the meeting, as a chat: members' bubbles carry their monogram,
 * name and time; the user's own messages sit on the right; room events are quiet centered
 * lines. In a summarized room each member item shows the recorder's summary and opens the
 * item in full. Right-clicking a member's message asks about it in the consult tab.
 */
export function GroupMessageList({
  rows,
  finalMessage,
  hostQuestion,
  times,
  members,
  hasOlderEvents,
  focus,
  thinking = [],
  outcomes,
  processCalls,
  onOpenProcess,
  selected = null,
  onOpen,
  onConsult,
}: {
  rows: readonly (GroupMessageRow & { phase?: GroupPhase })[]
  finalMessage?: { key: string; content: ReactNode }
  hostQuestion?: { host?: string; text: string; action?: ReactNode }
  /** When each row's event was recorded, by sequence. */
  times?: ReadonlyMap<number, number>
  members: readonly GroupMember[]
  hasOlderEvents: boolean
  focus?: GroupFeedFocus | null
  thinking?: readonly MemberWork[]
  outcomes?: ReadonlyMap<string, string>
  processCalls?: ReadonlyMap<number, { memberId: string; callId: string }>
  onOpenProcess?: (memberId: string, callId: string) => void
  /** Sequence of the item whose detail is open. */
  selected?: number | null
  onOpen?: (sequence: number) => void
  onConsult?: (quote: Omit<GroupConsultPrefill, 'nonce'>) => void
}) {
  const { t, i18n } = useTranslation('groupChat')
  const active = useRetainedPageActive()
  const composers = useContext(AvatarMentions)
  const [menu, setMenu] = useState<{ row: GroupMessageRow; position: MenuPosition } | null>(null)
  const time = useMemo(
    () => new Intl.DateTimeFormat(i18n.resolvedLanguage, { hour: '2-digit', minute: '2-digit' }),
    [i18n.resolvedLanguage]
  )
  const models = useMemo(
    () => new Map(members.map(({ profile }) => [profile.memberId, profile.modelSelection])),
    [members]
  )
  const names = useMemo(() => new Map(members.map(({profile}) => [profile.alias.toLowerCase(), profile.displayName])), [members])
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [holding, setHolding] = useState(false)
  const [away, setAway] = useState(false)
  const holdPosition = () => {
    follow.current = false
    setHolding(true)
  }
  const [openedWork, setOpenedWork] = useState<MemberWork | null>(null)
  const openWork = (work: MemberWork) => {
    holdPosition()
    if (onOpenProcess && hasVisibleCallProcess(work.call)) onOpenProcess(work.call.memberId, work.call.callId)
    else setOpenedWork(work)
  }
  const liveWork = openedWork && thinking.find(work => work.threadId === openedWork.threadId)
  if (liveWork && liveWork !== openedWork) setOpenedWork(liveWork)
  // Where the reader was when an item opened, so returning from the detail lands there again.
  const anchor = useRef<{ sequence: number; scrollTop: number } | null>(null)
  // TanStack Virtual owns mutable measurement callbacks.
  const replyWork = useMemo(() => {
    const replies = new Map(rows.filter(row => row.memberId && (row.body || row.item)).map(row => [row.sequence, row.memberId]))
    return new Map(thinking.filter(work => work.outcome === 'submitted' &&
      replies.get(work.sequence) === work.call.memberId).map(work => [work.sequence, work]))
  }, [rows, thinking])
  const entries = useMemo(() => {
    const workEntry = (work: MemberWork) => ({
      sequence: work.sequence, key: `call:${work.threadId}`, callThread: work.threadId,
      work, row: undefined, index: -1,
    })
    const history = [
      ...rows.map((row, index) => {
        const process = processCalls?.get(row.sequence)
        // Keep the same measured item when a member's live bubble becomes their accepted reply.
        const callThread = replyWork.get(row.sequence)?.threadId ??
          (process && process.memberId === row.memberId ? process.callId : undefined)
        return { sequence: row.sequence, key: callThread ? `call:${callThread}` : row.sequence,
          callThread, row, index, work: undefined }
      }),
      ...thinking.filter(work => work.outcome && work.outcome !== 'submitted').map(workEntry),
    ].sort((a,b) => a.sequence - b.sequence)
    return [...history, ...thinking.filter(work => !work.outcome).map(workEntry)]
  }, [rows, thinking, replyWork, processCalls])
  const colors = useMemo(() => new Map(members.map(({profile},i) => [profile.memberId, i % 8])), [members])
  const count = entries.length + (finalMessage ? 1 : 0)
  const finalKey = finalMessage?.key
  const getItemKey = useCallback((index: number) => entries[index]?.key ?? finalKey ?? index, [entries, finalKey])
  // Short feeds can use native flow without estimating and correcting each live row.
  const virtual = count > 60
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: virtual ? count : 0,
    getItemKey,
    getScrollElement: () => viewport.current,
    estimateSize: () => 104,
    overscan: 6,
  })
  const totalSize = virtualizer.getTotalSize()
  const reading = !active || selected !== null || !!openedWork
  const scrollEnd = useCallback(() => {
    const element = viewport.current
    if (!element || !follow.current || reading) return
    const bottom = Math.max(0, element.scrollHeight - element.clientHeight)
    if (Math.abs(element.scrollTop - bottom) > 1) element.scrollTop = bottom
  }, [reading])
  useLayoutEffect(scrollEnd, [scrollEnd, count, totalSize])
  useLayoutEffect(() => {
    if (reading || !viewport.current || !content.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(scrollEnd)
    observer.observe(viewport.current)
    observer.observe(content.current)
    return () => observer.disconnect()
  }, [reading, scrollEnd])
  const items = virtual ? virtualizer.getVirtualItems() :
    Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: 0 }))
  const rowStyle = (start: number) => virtual ? { transform: `translateY(${start}px)` } : undefined
  const measure = virtual ? virtualizer.measureElement : undefined
  useEffect(() => {
    const opened = anchor.current
    if (reading || !opened) return
    anchor.current = null
    const frame = requestAnimationFrame(() => {
      const element = viewport.current
      if (!element) return
      element.scrollTop = opened.scrollTop
      element
        .querySelector<HTMLElement>(`[data-open-sequence="${opened.sequence}"]`)
        ?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [reading])
  const focused = focus ? entries.findIndex(item => item.row?.sequence === focus.sequence) : -1
  const handledFocus = useRef<GroupFeedFocus | null>(null)
  useEffect(() => {
    if (focused < 0 || !focus || handledFocus.current === focus) return
    follow.current = false
    const frame = requestAnimationFrame(() => {
      handledFocus.current = focus
      if (virtual) virtualizer.scrollToIndex(focused, { align: 'center' })
      else viewport.current?.querySelector<HTMLElement>(`[data-index="${focused}"]`)?.scrollIntoView?.({ block: 'center' })
      viewport.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [focused, focus, virtualizer, virtual])
  const open = (sequence: number) => {
    holdPosition()
    anchor.current = { sequence, scrollTop: viewport.current?.scrollTop ?? 0 }
    onOpen?.(sequence)
  }
  return (
    <section aria-label={t('messages')} className="relative min-h-0 min-w-0 space-y-2">
      {hasOlderEvents && <p className="text-text-secondary">{t('olderEvents')}</p>}
      <div
        ref={viewport}
        role="log"
        tabIndex={0}
        onWheel={event => { if (event.deltaY < 0) holdPosition() }}
        onKeyDown={event => { if (['PageUp', 'Home', 'ArrowUp'].includes(event.key)) holdPosition() }}
        onPointerDown={event => { if (event.target === event.currentTarget) holdPosition() }}
        onScroll={event => {
          const element = event.currentTarget
          const aboveBottom = element.scrollHeight - element.scrollTop - element.clientHeight >= 48
          setAway(aboveBottom)
          if (aboveBottom) holdPosition()
          else if (!reading) {
            follow.current = true
            setHolding(false)
          }
        }}
        data-testid="group-chat-messages"
        aria-label={t('messages')}
        className="max-h-[70dvh] min-h-40 overflow-y-auto rounded-xl bg-muted px-7 py-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60 max-md:px-3.5"
      >
        <div ref={content} className="relative" style={virtual ? { height: totalSize } : undefined}>
          {items.map(item => {
            const entry = entries[item.index]
            const work = entry?.work
            if (work) return <article key={item.key} ref={measure} data-index={item.index} data-call-thread={entry.callThread}
              className={virtual ? "absolute inset-x-0 top-0" : undefined} style={rowStyle(item.start)}>
              <GroupWorkBubble color={colors.get(work.call.memberId)} work={work} onOpen={() => openWork(work)} />
            </article>
            if (finalMessage && item.index === count - 1) return (
              <article key={item.key} ref={measure} data-index={item.index}
                data-testid="group-chat-final-message" className={cn('py-3', virtual && 'absolute inset-x-0 top-0')}
                style={rowStyle(item.start)}>
                {finalMessage.content}
              </article>
            )
            const row = entry.row!
            const model = row.memberId ? models.get(row.memberId) : undefined
            const own = row.label === 'you' || row.label === 'correctionAdded'
            const bubble = !!row.memberId || own
            const consultReply = row.item?.submission.type === 'consult_answered'
            const call = onOpenProcess && processCalls?.get(row.sequence)
            const preview = row.previewBody ? chatPreview(row.previewBody) : row.item && !consultReply
              ? memberPreview(row.item, faithful => t(faithful ? 'auditAgree' : 'auditDisagree'), names) : undefined
            const name = row.memberId ? (row.speaker ?? t(row.label)) : t(row.label)
            const audit = row.item?.submission
            const atMs = times?.get(row.sequence)
            const at = atMs === undefined ? null : time.format(atMs)
            const quotable = !!row.memberId && !!onConsult && !!(preview || quoteOf(row))
            return (
              <article
                key={item.key}
                ref={measure}
                data-index={item.index}
                data-sequence={row.sequence}
                data-call-thread={entry.callThread}
                data-member-color={row.memberId ? colors.get(row.memberId) : undefined}
                data-phase-start={entry.index > 0 && row.phase !== rows[entry.index - 1].phase || undefined}
                data-focused={item.index === focused || undefined}
                data-summary={preview !== undefined || undefined}
                data-selected={row.sequence === selected || undefined}
                data-own={own || undefined}
                className={cn(
                  'flex gap-3 py-1.5', virtual && 'absolute inset-x-0 top-0',
                  own && 'justify-end',
                  !bubble && 'justify-center'
                )}
                style={rowStyle(item.start)}
                onContextMenu={
                  quotable
                    ? event => {
                        event.preventDefault()
                        setMenu({ row: preview ? { ...row, body: preview } : row, position: { left: event.clientX, top: event.clientY } })
                      }
                    : undefined
                }
              >
                {row.memberId && (
                  <GroupAvatarMention name={row.speaker ?? name} memberId={row.memberId} channel="meeting"
                    onConsult={row.memberId && onConsult ? () => onConsult({ memberId: row.memberId, text: '' }) : undefined}>
                    <GroupMemberAvatar name={row.speaker} className="mt-0.5" />
                  </GroupAvatarMention>
                )}
                {bubble ? (
                  <div
                    className={cn('flex min-w-0 max-w-[80%] flex-col gap-1', own && 'items-end')}
                  >
                    <h4
                      className={cn('break-words text-xs', row.memberId ? 'group-chat-member-name' : 'text-text-secondary', own && 'sr-only')}
                      title={model?.model}
                    >
                      {name}
                      {audit?.type === 'plan_audited' && !audit.faithful && (
                        <button type="button" className="ms-2 text-amber-700 underline-offset-2 hover:underline dark:text-amber-300"
                          onClick={() => open(row.sequence)}>
                          {t('reviewReturned', { version: audit.planVersion })}
                        </button>
                      )}
                    </h4>
                    <div
                      // The whole bubble opens the item for pointer users; the button is the
                      // keyboard and screen reader path.
                      onClick={preview !== undefined ? () => open(row.sequence) : undefined}
                      className={cn(
                        'group-chat-bubble min-w-0 space-y-1 rounded-xl border border-border/50 px-4 pb-2 pt-3 leading-relaxed',
                        own ? 'bg-text-primary/10' : 'bg-background',
                        preview !== undefined && 'cursor-pointer hover:bg-surface-hover',
                        row.sequence === selected && 'ring-1 ring-text-primary/20',
                        item.index === focused && 'ring-2 ring-focus/60'
                      )}
                    >
                      {row.replyTo && <blockquote className="line-clamp-1 border-s-2 border-border ps-2 text-xs text-text-secondary">{t('work.replyToYou')} · {row.replyTo}</blockquote>}
                      {row.question && (
                        <p className="text-text-secondary">{t('questionForUser')}</p>
                      )}
                      {preview !== undefined ? (
                        <>
                          <div
                            className="min-w-0 break-words"
                            data-testid="group-chat-item-summary"
                          >
                            <p>{preview}</p>
                          </div>
                          <Button
                            type="button"
                            variant="link"
                            size="sm"
                            className="sr-only focus:not-sr-only focus:h-auto focus:px-0"
                            data-open-sequence={row.sequence}
                            aria-expanded={row.sequence === selected}
                            aria-label={t('detail.openNamed', { name })}
                            onClick={event => {
                              event.stopPropagation()
                              open(row.sequence)
                            }}
                          >
                            {t('detail.open')}
                          </Button>
                        </>
                      ) : (
                        <>
                          {row.body && (
                            <div className="min-w-0 break-words">
                              <AssistantMarkdown content={row.body} />
                            </div>
                          )}
                          {row.evidence && <GroupEvidenceList evidence={row.evidence} />}
                        </>
                      )}
                      {consultReply && call ? <button type="button" className="text-xs text-text-secondary hover:underline"
                        onClick={() => { holdPosition(); onOpenProcess?.(call.memberId, call.callId) }}>{t('process.title')}</button> :
                        replyWork.has(row.sequence) && <button type="button" className="text-xs text-text-secondary hover:underline"
                        onClick={event => {
                          event.stopPropagation()
                          openWork(replyWork.get(row.sequence)!)
                        }}>{t('work.history')}</button>}
                      {row.statusRequest && row.phase && <p className="text-xs text-text-secondary" data-testid="group-chat-status-snapshot">
                        {t('casual.progressAt', { phase: t(`phase.${row.phase}`) })}
                      </p>}
                      {at && (
                        <p className="group-chat-message-time text-right text-xs tabular-nums text-text-muted">
                          <time dateTime={new Date(atMs!).toISOString()}>{at}</time>
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  // Room events stay visible as quiet centered lines.
                  <div className="min-w-0 max-w-[90%] space-y-0.5 text-center text-xs text-text-secondary">
                    <p className="break-words">
                      {name}
                      {at && <span className="tabular-nums text-text-muted"> · {at}</span>}
                    </p>
                    {!!row.unanswered?.length && (
                      <p className="break-words">
                        {t('unansweredMembers', {
                          names: new Intl.ListFormat(i18n.resolvedLanguage).format(row.unanswered),
                        })}
                      </p>
                    )}
                    {row.body && <p className="whitespace-pre-wrap break-words">{row.body}</p>}
                    {row.evidence && <GroupEvidenceList evidence={row.evidence} />}
                  </div>
                )}
              </article>
            )
          })}
        </div>
      </div>
      {holding && away && !reading && <ScrollToBottomButton className={DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS}
        onClick={() => {
          setHolding(false)
          follow.current = true
          scrollEnd()
        }} />}
      {openedWork && <GroupWorkReader work={openedWork} showResult={!replyWork.has(openedWork.sequence)} outcome={outcomes?.get(openedWork.call.callId)} onClose={() => setOpenedWork(null)} />}
      {menu && onConsult && (
        <ActionMenu
          ariaLabel={t('messageActions')}
          testId="group-chat-message-menu"
          triggerClassName="hidden"
          contextMenuPosition={menu.position}
          onContextMenuClose={() => setMenu(null)}
          items={[
            {
              label: '@' + (menu.row.speaker ?? t('unknownMember')), icon: AtSign, testId:'group-message-mention',
              disabled:!composers?.has('meeting'),
              onSelect:() => { const {row} = menu; setMenu(null); composers?.get('meeting')?.(row.speaker ?? '', row.memberId) },
            },
            {
              label: t('consult.aboutMessage'),
              icon: MessageCircleQuestion,
              testId: 'group-chat-message-consult',
              onSelect: () => {
                const { row } = menu
                setMenu(null)
                onConsult({
                  memberId: row.memberId,
                  sourceSequence: row.item ? row.sequence : undefined,
                  text: t('consult.quote', {
                    name: row.speaker ?? t('unknownMember'),
                    text: quoteOf(row),
                  }),
                })
              },
            },
            {
              label: t('copyMessage'),
              icon: Copy,
              testId: 'group-chat-message-copy',
              onSelect: () => {
                const text = (menu.row.body ?? menu.row.item?.summary ?? '').trim()
                setMenu(null)
                void navigator.clipboard?.writeText(text).catch(() => undefined)
              },
            },
          ]}
        />
      )}
      {hostQuestion && <article className="mx-5 my-3 max-w-prose rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100" aria-label={t('hostQuestion')} data-testid="group-chat-host-question">
        <p className="mb-1 font-medium">{t('hostQuestion')}{hostQuestion.host && ' · ' + hostQuestion.host}</p>
        <GroupHostQuestion text={hostQuestion.text} decision={!!hostQuestion.action} />
        {hostQuestion.action}
      </article>}

    </section>
  )
}
