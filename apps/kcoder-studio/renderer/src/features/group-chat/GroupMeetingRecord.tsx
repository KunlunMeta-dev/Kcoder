import { useMemo } from 'react'
import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { useTranslation } from '@/hooks/useTranslation'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupPhase, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupPlanHandoff } from './GroupPlanHandoff'
import { GroupDeliberationPanels } from './GroupDeliberationPanels'
import { MinutesList } from './GroupMinutesHeader'
import type { latestMinutes } from './groupRoomPresentation'
import { chatPreview } from './chatPreview'
import type { projectMeeting } from './groupMeetingTimeline'

import { correctionSources, finalPlanForRecord, latestSharedSummary } from './groupRoomRecord'

export function GroupMeetingRecord({
  room,
  snapshot,
  client,
  ready,
  refresh,
  rows,
  minutes,
  showSource,
  showHandoff = true,
}: {
  room: GroupRoomState
  snapshot: GroupRoomFeedSnapshot
  client: GatewayClient | null
  ready: boolean
  refresh: () => void
  rows: ReturnType<typeof projectMeeting>['rows']
  minutes: ReturnType<typeof latestMinutes>
  showHandoff?: boolean
  showSource: (sequence: number) => void
}) {
  const { t } = useTranslation('groupChat')
  const final = finalPlanForRecord(room, snapshot)
  const phases = useMemo(() => {
    const visits: { phase: GroupPhase; sequence: number; notes: typeof rows; outcome?: string }[] =
      []
    function enter(phase: GroupPhase, sequence: number) {
      if (visits.at(-1)?.phase !== phase) visits.push({ phase, sequence, notes: [] })
    }
    for (const event of snapshot.events) {
      if (!('kind' in event)) continue
      if (event.kind === 'RoomCreated') enter('configuring', event.sequence)
      if (event.kind === 'PhaseChanged') enter(event.payload.snapshot.phase, event.sequence)
      const visit = visits.at(-1)
      if (visit && event.kind === 'BallotsRevealed')
        visit.outcome = t('voteItemsCount', { count: event.payload.decisions.length })
      if (visit && event.kind === 'DecisionResolved') {
        const decision = room.decisions.find(
          item => item.draft.decisionId === event.payload.decisionId
        )
        const picked = decision?.draft.options.find(item => item.optionId === event.payload.chosen)
        if (picked) visit.outcome = picked.label
      }
      if (event.kind === 'PlanFinalized') enter('finalized', event.sequence)
      if (event.kind === 'RoomClosed') enter('closed', event.sequence)
    }
    enter(room.phase, room.lastSequence)
    for (const row of rows) {
      const visit = visits.findLast(v => v.phase === row.phase && v.sequence <= row.sequence)
      if (visit) visit.notes.push(row)
    }
    return visits
  }, [snapshot.events, room.phase, room.lastSequence, room.decisions, rows, t])
  const summary = latestSharedSummary(snapshot.events)
  const sources = correctionSources(snapshot.events)
  const decisionVisit = phases.findLast(visit => visit.phase === 'listing_decisions') ?? phases.at(-1)
  if (final)
    return (
      <article data-testid="group-chat-final-record" className="mx-auto w-full max-w-3xl space-y-4">
        <div id="group-plan-heading" tabIndex={-1} className="text-sm text-text-secondary">
          {t('plan.finalized', { version: final.version })}
        </div>
        <div data-testid="group-chat-final-body" className="group-chat-reader">
          <AssistantMarkdown content={final.markdown} />
        </div>
        {!!final.actions?.length && (
          <details className="border-t border-border py-3">
            <summary className="cursor-pointer">{t('plan.actions')}</summary>
            <ol className="list-decimal space-y-3 ps-5 pt-3">
              {final.actions.map((a, i) => (
                <li key={i}>
                  {a.step}
                  <p className="text-text-secondary">
                    {t('plan.verification', { verification: a.verification })}
                  </p>
                </li>
              ))}
            </ol>
          </details>
        )}
        {showHandoff && <GroupPlanHandoff {...{ room, snapshot, client, ready, refresh }} />}
      </article>
    )
  return (
    <ol
      data-testid="group-chat-phase-record"
      className="mx-auto w-full max-w-3xl divide-y divide-border"
    >
      {phases.map((visit, index) => {
        const current = index === phases.length - 1
        const nextSequence = phases[index + 1]?.sequence ?? Infinity
        const inVisit = (sequence: number | undefined) =>
          sequence !== undefined && visit.sequence <= sequence && sequence < nextSequence
        const corrections = (room.charter.corrections ?? []).flatMap((text, i) =>
          inVisit(sources[i]) ? [{ text, sequence: sources[i]! }] : [])
        const note = visit.notes.at(-1)
        const preview =
          visit.outcome ||
          note?.item?.summary ||
          note?.body ||
          (visit.phase === 'configuring' ? room.charter.topic : current ? minutes?.direction : undefined)
        return (
          <li
            key={visit.sequence + '-' + visit.phase}
            data-phase={visit.phase}
            className="space-y-1 py-3"
          >
            <h4 className="font-medium">{t('phase.' + visit.phase)}</h4>
            {preview && <p className="text-text-secondary">{chatPreview(preview)}</p>}
            {minutes && (inVisit(minutes.sequence) || (index === 0 && minutes.sequence < visit.sequence)) && (
              <details data-testid="group-chat-record-minutes">
                <summary className="w-fit cursor-pointer text-sm text-text-secondary">{t('minutes.heading')}</summary>
                <dl className="space-y-2 py-2">
                  <MinutesList title={t('minutes.consensus')} items={minutes.consensus} testId="group-chat-consensus" />
                  <MinutesList title={t('minutes.openQuestions')} items={minutes.openQuestions} testId="group-chat-open-questions" />
                </dl>
                <AssistantMarkdown content={minutes.markdown} />
              </details>
            )}
            {summary && inVisit(summary.sequence) && (
              <details data-testid="group-chat-summary">
                <summary className="w-fit cursor-pointer text-sm text-text-secondary">{t('sharedSummary')}</summary>
                <p className="whitespace-pre-wrap break-words">{summary.markdown}</p>
              </details>
            )}
            {corrections.length > 0 && (
              <ul data-testid="group-chat-corrections" aria-label={t('correction.heading')}>
                {corrections.map(({ text, sequence }, i) => (
                  <li key={sequence + '-' + i}><button type="button" className="text-left hover:underline"
                    onClick={() => showSource(sequence)}>{text}</button></li>
                ))}
              </ul>
            )}
            {!!visit.notes.length && (
              <details>
                <summary className="w-fit cursor-pointer text-sm text-text-secondary">
                  {t('phaseMessages', { count: visit.notes.length })}
                </summary>
                <ul className="space-y-2 pt-2">
                  {visit.notes.map(row => (
                    <li key={row.sequence}>
                      <button
                        type="button"
                        className="text-left hover:underline"
                        onClick={() => showSource(row.sequence)}
                      >
                        {row.speaker && row.speaker + ' · '}
                        {chatPreview(row.item?.summary || row.body || t('record.showInChat'))}
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {visit === decisionVisit && room.decisions.length > 0 && (
                <GroupDeliberationPanels
                  {...{ room, snapshot, client, ready, refresh }}
                  view="decision"
                />
              )}
            {current && room.plan && (
              <GroupDeliberationPanels
                {...{ room, snapshot, client, ready, refresh }}
                view="plan"
              />
            )}
          </li>
        )
      })}
    </ol>
  )
}
