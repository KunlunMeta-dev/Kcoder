import { useMemo } from 'react'
import { Activity } from 'lucide-react'
import { DisclosureSection } from '@/components/ui/disclosure-section'
import { useTranslation } from '@/hooks/useTranslation'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupRoomState, PublicGroupEvent } from '../../../../shared/generated/contracts'

type DiagnosticEvent = Extract<
  PublicGroupEvent,
  {
    kind:
      | 'CallStarted'
      | 'CallSettled'
      | 'FloorGranted'
      | 'FloorRevoked'
      | 'BidsCleared'
      | 'QuietStarted'
      | 'QuietCancelled'
  }
>

function recentDiagnostics(events: readonly PublicGroupEvent[]): DiagnosticEvent[] {
  const rows: DiagnosticEvent[] = []
  for (let index = events.length - 1; index >= 0 && rows.length < 32; index--) {
    const event = events[index]
    if ('withheld' in event) continue
    switch (event.kind) {
      case 'CallStarted':
      case 'CallSettled':
      case 'FloorGranted':
      case 'FloorRevoked':
      case 'BidsCleared':
      case 'QuietStarted':
      case 'QuietCancelled':
        rows.push(event)
        break
    }
  }
  return rows
}

export function GroupAdvancedDrawer({
  snapshot,
  room,
}: {
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
}) {
  const { t } = useTranslation('groupChat')
  const rows = useMemo(() => recentDiagnostics(snapshot.events), [snapshot.events])
  const members = useMemo(
    () => new Map(room.members.map(({ profile }) => [profile.memberId, profile.displayName])),
    [room.members]
  )
  return (
    <DisclosureSection
      title={t('advanced.title')}
      description={t('advanced.description')}
      icon={<Activity />}
      testId="group-chat-advanced"
      tone="neutral"
    >
      <div className="min-w-0 space-y-3">
        <div>
          <h3 className="heading-sm">{t('advanced.memberAliases')}</h3>
          <ul className="mt-1 grid gap-1 text-text-secondary sm:grid-cols-2">
            {room.members.map(({ profile }) => (
              <li key={profile.memberId} className="min-w-0 break-words">
                {t('advanced.alias', { name: profile.displayName, alias: profile.alias })}
              </li>
            ))}
          </ul>
        </div>
        {rows.length ? (
          <ol className="min-w-0 divide-y divide-border" aria-label={t('advanced.records')}>
            {rows.map(event => (
              <li key={event.sequence} className="min-w-0 space-y-1 break-words py-2">
                <p className="text-text-secondary">
                  {t('advanced.sequence', { sequence: event.sequence })}
                </p>
                <DiagnosticDetails
                  event={event}
                  memberName={
                    'memberId' in event.payload
                      ? (members.get(event.payload.memberId) ?? t('unknownMember'))
                      : undefined
                  }
                />
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-text-secondary">{t('advanced.empty')}</p>
        )}
        {snapshot.hasOlderEvents && <p className="text-text-secondary">{t('olderEvents')}</p>}
      </div>
    </DisclosureSection>
  )
}

function DiagnosticDetails({ event, memberName }: { event: DiagnosticEvent; memberName?: string }) {
  const { t } = useTranslation('groupChat')
  switch (event.kind) {
    case 'CallStarted':
      return (
        <p>
          {t('advanced.callStarted', {
            name: memberName,
            purpose: t(`advanced.purpose.${event.payload.purpose.type}`),
          })}
        </p>
      )
    case 'CallSettled': {
      const {
        purpose,
        outcome,
        cancelReason,
        providerFailure,
        responseEffect,
        usage,
        durationMs,
        submission,
      } = event.payload
      const detail = cancelReason
        ? t(`advanced.reason.${cancelReason}`)
        : providerFailure
          ? t(`advanced.providerFailure.${providerFailure}`)
          : null
      return (
        <>
          <p>
            {t('advanced.callSettled', {
              name: memberName,
              purpose: t(`advanced.purpose.${purpose.type}`),
              outcome: t(`advanced.outcome.${outcome}`),
            })}
          </p>
          {detail && <p className="text-text-secondary">{detail}</p>}
          {responseEffect === 'missed' && (
            <p className="text-text-secondary">{t('advanced.missed')}</p>
          )}
          {submission?.type === 'turn_passed' && submission.reason && (
            <p className="whitespace-pre-wrap text-text-secondary">{submission.reason}</p>
          )}
          <p className="flex flex-wrap gap-x-3 text-text-secondary">
            <span>
              {usage.accuracy === 'unknown'
                ? t('advanced.unknownUsage')
                : t(`advanced.${usage.accuracy}Usage`, { tokens: usage.totalTokens })}
            </span>
            {durationMs != null && <span>{t('advanced.duration', { ms: durationMs })}</span>}
          </p>
        </>
      )
    }
    case 'FloorGranted':
      return (
        <p>
          {t(event.payload.forcedByUser ? 'advanced.floorForced' : 'advanced.floorGranted', {
            name: memberName,
          })}
        </p>
      )
    case 'FloorRevoked':
      return (
        <p>
          {t('advanced.floorRevoked', {
            name: memberName,
            reason: t(`advanced.reason.${event.payload.reason}`),
          })}
        </p>
      )
    case 'BidsCleared':
      return (
        <p>{t('advanced.bidsCleared', { reason: t(`advanced.reason.${event.payload.reason}`) })}</p>
      )
    case 'QuietStarted':
      return <p>{t('advanced.quietStarted', { ms: event.payload.durationMs })}</p>
    case 'QuietCancelled':
      return (
        <p>
          {t('advanced.quietCancelled', { reason: t(`advanced.reason.${event.payload.reason}`) })}
        </p>
      )
  }
}
