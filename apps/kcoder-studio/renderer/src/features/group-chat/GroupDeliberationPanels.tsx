import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import type { GroupRoomFeedSnapshot } from '@/kcoder/groupRoomFeed'
import type { GroupChatControlResult, GroupRoomState } from '../../../../shared/generated/contracts'
import { GroupDecisionPanel } from './GroupDecisionPanel'
import { GroupPlanHandoff } from './GroupPlanHandoff'
import { GroupPlanPanel } from './GroupPlanPanel'
import { activeRecorder, decisionSource, planSource } from './groupRoomRecord'
import { groupFeed, latestMinutes } from './groupRoomPresentation'

type Request = (
  api: ReturnType<typeof createGatewayGroupChat>,
  location: { roomId: string; expectedSequence: number },
  signal: AbortSignal
) => Promise<GroupChatControlResult>

export function GroupDeliberationPanels({
  client,
  snapshot,
  room,
  ready,
  refresh,
  onShowSource,
  view = 'all',
}: {
  client: GatewayClient | null
  snapshot: GroupRoomFeedSnapshot
  room: GroupRoomState
  ready: boolean
  refresh: () => void
  view?: 'all' | 'decision' | 'plan'
  /** Returns a handler only for sequences the chat feed can still show. */
  onShowSource?: (sequence: number | undefined) => (() => void) | undefined
}) {
  const { t } = useTranslation('groupChat')
  const active = useRef<AbortController | null>(null)
  const [pending, setPending] = useState<GatewayClient | null>(null)
  const [error, setError] = useState<string | null>(null)
  const waitingForRecord = useMemo(() => {
    if (!activeRecorder(room)) return false
    const feed = groupFeed(snapshot.events, room.members, true)
    const through = feed.rows.reduce((sequence, row) => row.item ? Math.max(sequence, row.sequence) : sequence, 0)
    return feed.awaitingSummary > 0 || (latestMinutes(snapshot.events)?.coversThroughSequence ?? -1) < through
  }, [room, snapshot.events])
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [client, room.roomId]
  )
  const busy = !!client && pending === client
  const writable = !!client && ready && !snapshot.readOnly && !busy
  async function execute(request: Request, accepted?: () => void) {
    if (!writable || !client || active.current) return
    const operation = new AbortController()
    active.current = operation
    setPending(client)
    setError(null)
    try {
      const api = createGatewayGroupChat(client)
      await api.withCurrentSequence(room, location => request(api, location, operation.signal), operation.signal)
      if (active.current === operation) accepted?.()
    } catch (cause) {
      if (active.current === operation) {
        const label = cause instanceof Error ? cause.message : ''
        setError(
          label === 'GROUP_CHAT_STALE'
            ? 'roomChanged'
            : label === 'GROUP_CHAT_INVALID_STATE' || label === 'GROUP_CHAT_INVALID_COMMAND'
              ? 'commandRejected'
              : 'commandUnconfirmed'
        )
      }
    } finally {
      if (active.current === operation) {
        active.current = null
        setPending(null)
        refresh()
      }
    }
  }
  if (!room.decisions.length && !room.plan) return null
  const showPlan = room.plan && onShowSource?.(planSource(room.plan.version, snapshot.events))
  return (
    <div className="space-y-4">
      <div role="status" className="text-text-secondary">
        {busy ? t('working') : error && t(error)}
      </div>
      {view !== 'plan' && <GroupDecisionPanel
        room={room}
        events={snapshot.events}
        writable={writable}
        voteRevision={client?.supportsExperimental?.('groupChatVoteRevisionV1') === true}
        sourceOf={decision => {
          const sequence = decisionSource(decision, snapshot.events)
          return onShowSource?.(sequence) ? sequence : undefined
        }}
        onShowSource={sequence => onShowSource?.(sequence)?.()}
        onEdit={(decision, question, options, accepted) =>
          void execute(
            (api, location, signal) =>
              api.editDecision({ ...location, decision, question, options }, signal),
            accepted
          )
        }
        onConfirm={decisions =>
          void execute((api, location, signal) =>
            api.confirmDecisions({ ...location, decisions }, signal)
          )
        }
        onResolve={(decision, chosen, rationale) =>
          void execute((api, location, signal) =>
            api.resolveDecision({ ...location, decision, chosen, rationale }, signal)
          )
        }
      />}
      {view !== 'decision' && <GroupPlanPanel
        room={room}
        baselineChanged={snapshot.events.some(
          event =>
            !('withheld' in event) &&
            (event.kind === 'BaselineChanged' ||
              (event.kind === 'PlanFinalized' && event.payload.baselineChanged))
        )}
        writable={writable}
        waitingForRecord={waitingForRecord}
        onShowSource={showPlan || undefined}
        onFinalize={(planVersion, markdown) =>
          void execute((api, location, signal) =>
            api.finalizePlan({ ...location, planVersion, markdown }, signal)
          )
        }
      />}
      {view === 'all' && <GroupPlanHandoff client={client} room={room} snapshot={snapshot} ready={ready} refresh={refresh} />}
    </div>
  )
}
