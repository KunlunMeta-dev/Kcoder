import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isActiveToolCallStatus } from '@wegent/chat-core'
import { TaskReviewPanel } from '@/components/chat/TaskReviewPanel'
import { createTaskDeliveryDrafts } from './taskDeliveryDrafts'
import { taskReviewFacts } from '@/components/chat/taskReview'
import { Button } from '@/components/ui/button'
import { ToolbarDialog } from '@/components/ui/toolbar-dialog'
import { ChevronLeft, ChevronRight, FileSearch, Inbox, ListRestart, PencilLine } from 'lucide-react'
import {
  InitialRequestIcon,
  ReplyReviewIcon,
  ReplyTextIcon,
  ReplyTimelineIcon,
} from '@/components/ui/answer-tool-icons'
import { taskFeedbackContext } from '@/components/chat/taskReview'
import styles from './TaskReview.module.css'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkbenchMessage } from '@/types/workbench'
import type { WorkspaceFileOpenOptions } from '@/types/workspace-files'
import type { TaskReviewOperationsContext } from './TaskReviewOperations'

export interface EnvironmentTaskReviewProps {
  open: boolean
  onClose: () => void
  ownerScope: string
  messages: WorkbenchMessage[]
  taskOperations?: TaskReviewOperationsContext
  onAddToDraft?: (text: string, reviewReference?: string) => void
  onOpenFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onLoadFullTranscript?: () => Promise<void> | void
  loadingFullTranscript?: boolean
  hasMoreBefore?: boolean
  onLoadMoreBefore?: () => Promise<void> | void
  loadingMoreBefore?: boolean
}

function entriesFor(messages: WorkbenchMessage[], taskId?: string) {
  let requirement = ''
  const entries: { key: string; message: WorkbenchMessage; requirement: string }[] = []
  for (const message of messages) {
    if (taskId && message.taskId && message.taskId !== taskId) continue
    if (message.role === 'user') {
      requirement = message.content
      continue
    }
    if (message.role !== 'assistant') continue
    const terminal =
      message.status === 'failed' ||
      message.status === 'unknown' ||
      message.runtimeStatus === 'cancelled'
    const running =
      !terminal &&
      (message.status === 'pending' ||
        message.status === 'streaming' ||
        message.blocks?.some(block => isActiveToolCallStatus(block.status)))
    if (running) continue
    entries.push({
      key: JSON.stringify([message.id, message.turnId, message.attemptId]),
      message,
      requirement,
    })
  }
  return entries
}

type ResponseIdentity = { messageId: string; turnId: string | null; attemptId: string | null }
function responseIdentity(message: WorkbenchMessage): ResponseIdentity {
  return {
    messageId: message.id,
    turnId: message.turnId || null,
    attemptId: message.attemptId || null,
  }
}
function selectedEntry(entries: ReturnType<typeof entriesFor>, identity: ResponseIdentity | null) {
  if (!identity) return undefined
  const exact = entries.filter(entry => entry.message.id === identity.messageId)
  if (exact.length) {
    if (exact.length !== 1) return undefined
    const message = exact[0].message
    if (
      (identity.turnId && message.turnId !== identity.turnId) ||
      (identity.attemptId && message.attemptId !== identity.attemptId)
    )
      return undefined
    return exact[0]
  }
  if (!identity.turnId || !identity.attemptId) return undefined
  const native = entries.filter(
    entry =>
      entry.message.turnId === identity.turnId && entry.message.attemptId === identity.attemptId
  )
  return native.length === 1 ? native[0] : undefined
}

/** The shell owns visibility; this sibling dialog survives its opener's popover closing. */
export function EnvironmentTaskReview(props: EnvironmentTaskReviewProps) {
  const [drafts] = useState(createTaskDeliveryDrafts)
  if (!props.open) return null
  return <OwnedTaskReview key={props.ownerScope} {...props} retainedDrafts={drafts} />
}

function OwnedTaskReview(
  props: EnvironmentTaskReviewProps & {
    retainedDrafts: ReturnType<typeof createTaskDeliveryDrafts>
  }
) {
  const { t, i18n } = useTranslation('taskComparison')
  const { t: chat } = useTranslation('chat')
  const entries = useMemo(
    () => entriesFor(props.messages, props.taskOperations?.owner.taskId),
    [props.messages, props.taskOperations?.owner.taskId]
  )
  const [identity, setIdentity] = useState<ResponseIdentity | null>(() => {
    const latest = entries.at(-1)
    return latest ? responseIdentity(latest.message) : null
  })
  const [loadFailed, setLoadFailed] = useState(false)
  const alive = useRef(true)
  const reader = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const selected = selectedEntry(entries, identity)
  if (!identity && entries.length) {
    setIdentity(responseIdentity(entries[entries.length - 1].message))
  } else if (identity && selected) {
    const resolved = responseIdentity(selected.message)
    // Retain enriched Native identity before another hydration or attempt can
    // change it. This guarded adjustment settles before React commits the view.
    if (
      identity.messageId !== resolved.messageId ||
      identity.turnId !== resolved.turnId ||
      identity.attemptId !== resolved.attemptId
    )
      setIdentity(resolved)
  }
  const message = selected?.message
  const nativeUnique =
    message?.turnId && message.attemptId
      ? entries.filter(
          entry =>
            entry.message.turnId === message.turnId && entry.message.attemptId === message.attemptId
        ).length === 1
      : false
  const messageId = message?.id,
    turnId = message?.turnId,
    attemptId = message?.attemptId
  const taskOperations =
    props.taskOperations && messageId
      ? {
          ...props.taskOperations,
          deliveryDrafts: props.retainedDrafts.forResponse(
            props.ownerScope,
            { messageId, turnId: turnId || null, attemptId: attemptId || null },
            nativeUnique
          ),
          deliveryResponseKey: 'bound-response',
        }
      : props.taskOperations

  const current = () => alive.current && (props.taskOperations?.isCurrent() ?? true)
  const load = async (action?: () => Promise<void> | void) => {
    if (!action || !current()) return
    setLoadFailed(false)
    try {
      await action()
    } catch {
      if (current()) setLoadFailed(true)
    }
  }

  const index = selected ? entries.indexOf(selected) : -1
  const format = new Intl.DateTimeFormat(i18n.language, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  const pick = (entry: (typeof entries)[number] | undefined) => {
    if (!entry || !current()) return
    if (reader.current) reader.current.scrollTop = 0
    setIdentity(responseIdentity(entry.message))
  }
  const date = message && new Date(message.createdAt)
  const triggerLabel =
    selected && date && Number.isFinite(date.getTime())
      ? t('reviewDialog.timeOption', { index: index + 1, time: format.format(date) })
      : selected
        ? t('reviewDialog.untimedOption', { index: index + 1 })
        : undefined
  const hasEvidence = !!message && taskReviewFacts(message).visible
  const switcher =
    entries.length > 0 ? (
      <div className={styles.history}>
        <SettingsSelect
          data-testid="environment-task-review-turn-select"
          aria-label={t('reviewDialog.response')}
          density="compact"
          icon={<ReplyTimelineIcon aria-hidden="true" className="size-4" />}
          className="m-0 min-h-11 w-full min-w-0 max-w-none md:min-h-9"
          surfaceClassName="h-auto min-h-9 rounded-lg border-text-primary/10 bg-background py-2 text-sm shadow-none"
          triggerLabel={triggerLabel}
          value={selected?.key ?? ''}
          onChange={event => pick(entries.find(item => item.key === event.target.value))}
        >
          {!selected && <option value="">{t('reviewDialog.choose')}</option>}
          {entries.map((entry, i) => (
            <option
              key={entry.key}
              value={entry.key}
              data-message-id={entry.message.id}
              data-turn-id={entry.message.turnId ?? undefined}
            >
              {t('reviewDialog.responseOption', {
                index: i + 1,
                requirement:
                  entry.requirement.trim().replace(/\s+/g, ' ').slice(0, 90) ||
                  t('reviewDialog.missingRequirement'),
              })}
            </option>
          ))}
        </SettingsSelect>
        {entries.length > 1 && (
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className={styles.navButton}
              title={t('reviewDialog.previous')}
              aria-label={t('reviewDialog.previous')}
              data-testid="review-previous-response"
              disabled={index <= 0}
              onClick={() => pick(entries[index - 1])}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className={styles.navButton}
              title={t('reviewDialog.next')}
              aria-label={t('reviewDialog.next')}
              data-testid="review-next-response"
              disabled={index < 0 || index >= entries.length - 1}
              onClick={() => pick(entries[index + 1])}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        )}
        {props.hasMoreBefore && props.onLoadMoreBefore && (
          <Button
            variant="ghost"
            size="sm"
            className={styles.action}
            data-testid="environment-task-review-load-more"
            disabled={props.loadingMoreBefore}
            onClick={() => void load(props.onLoadMoreBefore)}
          >
            <ListRestart aria-hidden="true" />
            {t(props.loadingMoreBefore ? 'reviewDialog.loading' : 'reviewDialog.earlier')}
          </Button>
        )}
        {props.onLoadFullTranscript && (
          <Button
            variant="ghost"
            size="sm"
            className={styles.action}
            data-testid="environment-task-review-load-full"
            disabled={props.loadingFullTranscript}
            onClick={() => void load(props.onLoadFullTranscript)}
          >
            <FileSearch aria-hidden="true" />
            {t(props.loadingFullTranscript ? 'reviewDialog.loading' : 'reviewDialog.fullContent')}
          </Button>
        )}
      </div>
    ) : null
  const outcome =
    message?.status === 'failed'
      ? 'failed'
      : message?.runtimeStatus === 'cancelled'
        ? 'interrupted'
        : message?.status === 'unknown'
          ? 'unknown'
          : undefined
  const empty = !entries.length
  // Keep transient errors bound to their owner. Changing response resets only
  // the inner reader, never the retained draft slots or the outer focus trap.
  return (
    <ToolbarDialog
      icon={ReplyReviewIcon}
      title={t('reviewDialog.title')}
      testId="environment-task-review-dialog"
      wide
      className={empty ? 'max-w-[30rem]' : 'max-w-[49rem]'}
      bodyClassName={styles.reader}
      bodyRef={reader}
      bodyTestId="environment-task-review-scroll"
      onClose={props.onClose}
      closeLabel={t('reviewDialog.close')}
      toolbar={switcher}
      footer={
        message &&
        props.onAddToDraft && (
          <>
            <p className="min-w-0 flex-1 basis-44 text-xs leading-relaxed text-text-secondary">
              {chat('taskReview.draftOnly')}
            </p>
            <Button
              className={styles.action + ' ml-auto'}
              size="sm"
              variant="default"
              data-testid="task-review-feedback"
              onClick={() => {
                if (current())
                  props.onAddToDraft?.(
                    [
                      chat('taskReview.feedbackContext'),
                      taskFeedbackContext(message),
                      chat('taskReview.feedbackPrompt'),
                    ].join('\n\n')
                  )
              }}
            >
              <PencilLine aria-hidden="true" />
              {chat('taskReview.requestChanges')}
            </Button>
          </>
        )
      }
    >
      {loadFailed && (
        <p role="alert" className="rounded-lg bg-warning/10 px-3 py-2 text-sm text-text-primary">
          {t('reviewDialog.loadFailed')}
        </p>
      )}
      {selected ? (
        <div
          key={selected.message.id}
          data-testid="environment-task-review-result"
          className={styles.result}
          data-message-id={selected.message.id}
          data-turn-id={selected.message.turnId ?? undefined}
          data-attempt-id={selected.message.attemptId}
        >
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-text-secondary">
              <span className="inline-flex items-center gap-2">
                <InitialRequestIcon aria-hidden="true" className="size-4" />
                {t('reviewDialog.requirement')}
              </span>
              {outcome && (
                <span className="rounded-md bg-warning/10 px-2 py-1 text-text-primary">
                  {t('reviewDialog.' + outcome)}
                </span>
              )}
            </div>
            <p
              className="max-h-32 select-text overflow-y-auto whitespace-pre-wrap text-base font-medium leading-relaxed"
              data-testid="environment-task-review-requirement"
            >
              {selected.requirement || t('reviewDialog.missingRequirement')}
            </p>
          </div>
          {selected.message.content?.trim() && (
            <AnswerExcerpt text={selected.message.content} compact={hasEvidence} />
          )}
          {!hasEvidence && (
            <p className="text-xs leading-relaxed text-text-secondary">
              {t('reviewDialog.noEvidence')}
            </p>
          )}
          <TaskReviewPanel
            message={selected.message}
            requirement={selected.requirement}
            inDialog
            taskOperations={taskOperations}
            onAddToDraft={
              props.onAddToDraft
                ? (...args) => {
                    if (current()) props.onAddToDraft?.(...args)
                  }
                : undefined
            }
            onOpenFile={
              props.onOpenFile
                ? (path, options) => {
                    if (current()) props.onOpenFile?.(path, options)
                  }
                : undefined
            }
            onLoadFullTranscript={
              props.onLoadFullTranscript ? () => load(props.onLoadFullTranscript) : undefined
            }
            loadingFullTranscript={props.loadingFullTranscript}
          />
        </div>
      ) : (
        <div className="flex min-w-0 flex-col items-center gap-3 py-6 text-center">
          <div className="grid size-12 place-items-center rounded-2xl bg-surface text-text-secondary">
            <Inbox aria-hidden="true" className="size-6" />
          </div>
          <p role="status" className="text-base font-medium">
            {t(empty ? 'reviewDialog.empty' : 'reviewDialog.unavailable')}
          </p>
          {empty && (
            <>
              <p className="max-w-sm [text-wrap:balance] text-sm leading-relaxed text-text-secondary">
                {t('reviewDialog.emptyHint')}
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                {props.hasMoreBefore && props.onLoadMoreBefore && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={styles.action}
                    data-testid="environment-task-review-load-more"
                    disabled={props.loadingMoreBefore}
                    onClick={() => void load(props.onLoadMoreBefore)}
                  >
                    {t(props.loadingMoreBefore ? 'reviewDialog.loading' : 'reviewDialog.earlier')}
                  </Button>
                )}
                {props.onLoadFullTranscript && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className={styles.action}
                    data-testid="environment-task-review-load-full"
                    disabled={props.loadingFullTranscript}
                    onClick={() => void load(props.onLoadFullTranscript)}
                  >
                    {t(
                      props.loadingFullTranscript
                        ? 'reviewDialog.loading'
                        : 'reviewDialog.fullContent'
                    )}
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </ToolbarDialog>
  )
}

function AnswerExcerpt({ text, compact }: { text: string; compact: boolean }) {
  const { t } = useTranslation('taskComparison')
  const [expanded, setExpanded] = useState(false)
  const fold = compact && (text.length > 160 || text.split('\n').length > 3)
  return (
    <div className="min-w-0 space-y-2 rounded-xl bg-text-primary/[0.035] px-4 py-3">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-secondary">
        <span className="flex items-center gap-2">
          <ReplyTextIcon className="size-4" aria-hidden="true" />
          {t('reviewDialog.answer')}
        </span>
        {fold && (
          <button
            type="button"
            aria-expanded={expanded}
            className="rounded-md px-2 py-1 hover:bg-text-primary/5 hover:text-text-primary"
            onClick={() => setExpanded(v => !v)}
          >
            {t(expanded ? 'reviewDialog.hideAnswer' : 'reviewDialog.showAnswer')}
          </button>
        )}
      </div>
      <p
        data-testid="review-answer-text"
        className={
          'select-text whitespace-pre-wrap text-base leading-relaxed ' +
          (fold && !expanded ? 'line-clamp-2' : '')
        }
      >
        {text}
      </p>
    </div>
  )
}
