import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupDeliberationPanels } from './GroupDeliberationPanels'
import { correctionSources, latestSharedSummary } from './groupRoomRecord'

/**
 * The meeting's record beside the feed: what the room was told, what it decided and the
 * plan. Each item can point back at its source in the feed.
 */
export function GroupRecordPage({
  client,
  snapshot,
  room,
  ready,
  refresh,
  feedSequences,
  onShowSource,
}: {
  client: GatewayClient | null
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
  ready: boolean
  refresh: () => void
  /** Sequences that currently have a row in the chat feed. */
  feedSequences: ReadonlySet<number>
  onShowSource: (sequence: number) => void
}) {
  const { t } = useTranslation('groupChat')
  const summary = useMemo(() => latestSharedSummary(snapshot.events), [snapshot.events])
  const sources = useMemo(() => correctionSources(snapshot.events), [snapshot.events])
  const corrections = room.charter.corrections ?? []
  const show = (sequence: number | undefined) =>
    sequence !== undefined && feedSequences.has(sequence)
      ? () => onShowSource(sequence)
      : undefined
  const link = (sequence: number | undefined) => {
    const open = show(sequence)
    return (
      open && (
        <Button type="button" variant="link" size="sm" onClick={open}>
          {t('record.showInChat')}
        </Button>
      )
    )
  }
  return (
    <section
      aria-label={t('record.title')}
      data-testid="group-chat-record"
      className="min-w-0 space-y-4"
    >
      <h3 className="heading-sm">{t('record.title')}</h3>
      {summary && (
        <section
          aria-labelledby="group-summary-heading"
          data-testid="group-chat-summary"
          className="space-y-2 rounded-lg border border-border p-3"
        >
          <h4 id="group-summary-heading" className="font-medium">
            {t('sharedSummary')}
          </h4>
          <p className="whitespace-pre-wrap break-words">{summary.markdown}</p>
          {link(summary.sequence)}
        </section>
      )}

      <section
        aria-labelledby="group-charter-heading"
        data-testid="group-chat-charter"
        className="space-y-2 rounded-lg border border-border p-3"
      >
        <h4 id="group-charter-heading" className="font-medium">
          {t('charter')}
        </h4>
        {corrections.length > 0 && (
          <div
            className="space-y-1 rounded-lg bg-surface p-2"
            data-testid="group-chat-corrections"
          >
            <p className="font-medium">{t('correction.heading')}</p>
            <ol className="list-decimal space-y-1 pl-5">
              {corrections.map((correction, index) => (
                <li key={index} className="break-words">
                  <span className="whitespace-pre-wrap">{correction}</span> {link(sources[index])}
                </li>
              ))}
            </ol>
          </div>
        )}
        <dl className="space-y-2">
          <div>
            <dt className="text-text-secondary">{t('goal')}</dt>
            <dd className="whitespace-pre-wrap break-words">{room.charter.goal}</dd>
          </div>
          {room.charter.background && (
            <div>
              <dt className="text-text-secondary">{t('record.background')}</dt>
              <dd>
                <details>
                  <summary className="cursor-pointer">{t('record.showBackground')}</summary>
                  <p className="whitespace-pre-wrap break-words">{room.charter.background}</p>
                </details>
              </dd>
            </div>
          )}
          {room.charter.source && (
            <div data-testid="group-chat-source">
              <dt className="text-text-secondary">{t('source.heading')}</dt>
              <dd>
                <details>
                  <summary className="cursor-pointer break-words">
                    {t('source.summary', {
                      title: room.charter.source.title || t('source.untitled'),
                      count: room.charter.source.messages,
                    })}
                  </summary>
                  {room.charter.source.truncated && (
                    <p className="text-text-secondary">{t('source.earlierOmitted')}</p>
                  )}
                  <p className="whitespace-pre-wrap break-words">{room.charter.source.transcript}</p>
                </details>
              </dd>
            </div>
          )}
          {room.charter.attachments.length > 0 && (
            <div>
              <dt className="text-text-secondary">{t('record.attachments')}</dt>
              <dd>
                <ul>
                  {room.charter.attachments.map(item => (
                    <li key={item.path} className="break-all">
                      {item.path}
                    </li>
                  ))}
                </ul>
              </dd>
            </div>
          )}
        </dl>
      </section>

      {!room.decisions.length && !room.plan && (
        <p className="text-text-secondary">{t('record.nothingDecided')}</p>
      )}
      <GroupDeliberationPanels
        client={client}
        snapshot={snapshot}
        room={room}
        ready={ready}
        refresh={refresh}
        onShowSource={show}
      />
    </section>
  )
}
