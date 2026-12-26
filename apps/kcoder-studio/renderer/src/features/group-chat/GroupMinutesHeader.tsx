import { chatPreview } from './chatPreview'
import { useMemo, useState } from 'react'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'
import { latestMinutes } from './groupRoomPresentation'
import { activeRecorder, correctionSources } from './groupRoomRecord'

/**
 * Where the meeting stands, from the recorder's latest minutes: its direction, what the
 * members agree on and what is still open. The full minutes open on request.
 */
export function GroupMinutesHeader({
  room,
  events,
  onOpenRecord,
  final = false,
}: {
  room: GroupRoomState
  events: readonly PublicGroupEvent[]
  final?: boolean
  onOpenRecord?: () => void
}) {
  const { t } = useTranslation('groupChat')
  const [open, setOpen] = useState(false)
  const minutes = useMemo(() => latestMinutes(events), [events])
  const sources = useMemo(() => correctionSources(events), [events])
  const corrections = room.charter.corrections ?? []
  const correctedAt = corrections.length ? sources[corrections.length - 1] : undefined
  // A correction the minutes have not caught up with outranks their direction. One whose
  // update is older than the loaded events predates any minutes among them.
  const corrected =
    corrections.length > 0 &&
    (!minutes || (correctedAt !== undefined && correctedAt > minutes.coversThroughSequence))
  const direction = corrected
    ? corrections[corrections.length - 1]
    : (minutes?.direction ?? (room.charter.goal.trim() || room.charter.topic))
  if (onOpenRecord) return (
    <div className="flex min-w-0 items-center justify-between gap-3 px-5 py-2" data-testid="group-chat-minutes">
      <p hidden={final} className="min-w-0 truncate text-sm text-text-secondary" title={direction} data-testid="group-chat-direction">
        {chatPreview(direction)}
      </p>
      <Button type="button" variant="ghost" size="sm" className="ml-auto shrink-0 max-md:min-h-11"
        data-testid="group-chat-minutes-open" onClick={onOpenRecord}>
        {t(final ? 'finalPlanTitle' : 'minutes.open')}
      </Button>
    </div>
  )
  return (
    <section
      aria-labelledby="group-minutes-heading"
      data-testid="group-chat-minutes"
      className="min-w-0 space-y-2 rounded-xl border border-border px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="group-minutes-heading" className="heading-sm">
          {t('minutes.heading')}
        </h3>
        {minutes && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            data-testid="group-chat-minutes-open"
            onClick={() => setOpen(true)}
          >
            {t('minutes.open')}
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 md:grid-cols-3">
        <div className="col-span-2 min-w-0 md:col-span-1">
          <dt className="text-text-secondary">
            {t(corrected ? 'record.directionCorrected' : 'record.direction')}
          </dt>
          <dd className="whitespace-pre-wrap break-words" data-testid="group-chat-direction">
            {direction}
          </dd>
        </div>
        {minutes && (
          <>
            <MinutesList
              title={t('minutes.consensus')}
              items={minutes.consensus}
              testId="group-chat-consensus"
            />
            <MinutesList
              title={t('minutes.openQuestions')}
              items={minutes.openQuestions}
              testId="group-chat-open-questions"
            />
          </>
        )}
      </dl>
      {!minutes && activeRecorder(room) && room.phase !== 'configuring' && (
        <p className="text-text-secondary">{t('minutes.pending')}</p>
      )}
      {open && minutes && (
        <ModalDialog
          title={t('minutes.dialog')}
          testId="group-chat-minutes-dialog"
          wide
          // The full minutes take a spacious, page-like view rather than a small dialog.
          className="h-[calc(100dvh-2rem)] max-w-6xl px-10 py-8 max-md:px-4 max-md:py-5"
          closeLabel={t('close')}
          onClose={() => setOpen(false)}
        >
          <div className="mx-auto mt-4 w-full min-w-0 max-w-3xl break-words leading-relaxed">
            <AssistantMarkdown content={minutes.markdown} />
          </div>
        </ModalDialog>
      )}
    </section>
  )
}

export function MinutesList({
  title,
  items,
  testId,
}: {
  title: string
  items: readonly string[]
  testId: string
}) {
  const { t } = useTranslation('groupChat')
  return (
    <div className="min-w-0">
      <dt className="text-text-secondary">{title}</dt>
      <dd data-testid={testId}>
        {items.length ? (
          <ul className="list-disc space-y-1 pl-5">
            {items.map((item, index) => (
              <li key={index} className="whitespace-pre-wrap break-words">
                {item}
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-text-secondary">{t('minutes.none')}</span>
        )}
      </dd>
    </div>
  )
}
