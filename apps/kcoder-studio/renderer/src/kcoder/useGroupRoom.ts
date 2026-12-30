import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isGroupChatEventParams } from '../../../shared/generated/contracts'
import { createGatewayGroupChat } from './gatewayGroupChat'
import type { GatewayClient } from './gatewayRuntimeTypes'
import { GroupRoomFeed, type GroupRoomFeedSnapshot } from './groupRoomFeed'

interface Load {
  client: GatewayClient
  feed: GroupRoomFeed
  snapshot: GroupRoomFeedSnapshot
  status: 'loading' | 'ready' | 'disconnected' | 'error'
  error?: string
}

/** Reconcile an open room when a wake-up was lost; reads stay serial and bounded. */
export const GROUP_ROOM_RECONCILE_MS = 5000

/** Bound notification bursts without delaying explicit recovery or history pagination. */
export const GROUP_ROOM_NOTICE_COALESCE_MS = 250
export const GROUP_ROOM_NOTICE_MAX_COALESCE_MS = 1000

/** The scope key includes the selected target, account and workspace. A
 * replacement connection for that scope continues from the confirmed cursor. */
export function useGroupRoom(client: GatewayClient | null, scopeKey: string, roomId: string | null) {
  const feed = useMemo(() => roomId && scopeKey ? new GroupRoomFeed(roomId) : null, [scopeKey, roomId])
  const [state, setState] = useState<Load | null>(null)
  const active = useRef<{ client: GatewayClient; feed: GroupRoomFeed; refresh: () => void } | null>(null)

  useEffect(() => {
    if (!client || !feed || !roomId) return
    const api = createGatewayGroupChat(client)
    let alive = true
    let requested = false
    let explicitlyRequested = false
    let notifiedThrough = 0
    let urgentThrough = 0
    let pending: AbortController | null = null
    let reconcile: ReturnType<typeof setTimeout> | undefined
    let coalesce: ReturnType<typeof setTimeout> | undefined
    let lastReadMs = 0
    let confirmed = false
    const publish = (status: Load['status'], error?: string) => {
      clearTimeout(reconcile)
      if (!alive) return
      const snapshot = feed.snapshot()
      confirmed = status === 'ready'
      setState(current => ({
        client, feed, status, error,
        // Native pages carry the room at the log head, even when settlement
        // events for that state have not been paged in yet.
        snapshot: status !== 'ready' && current?.feed === feed ? current.snapshot : snapshot,
      }))
      // Notifications remain the fast path. Only a confirmed, nonterminal view
      // schedules another read; errors and disconnects require explicit recovery.
      if (status === 'ready' && snapshot.room &&
          snapshot.room.phase !== 'closed' && snapshot.room.phase !== 'finalized') {
        reconcile = setTimeout(() => {
          if (alive && !pending) { requested = true; read() }
        }, GROUP_ROOM_RECONCILE_MS)
      }
    }
    const scheduleNoticeRead = () => {
      if (!alive || pending || coalesce !== undefined) return
      // The first hint owns the deadline; later hints cannot postpone the read.
      coalesce = setTimeout(() => {
        coalesce = undefined
        read()
      }, Math.min(GROUP_ROOM_NOTICE_MAX_COALESCE_MS, Math.max(GROUP_ROOM_NOTICE_COALESCE_MS, lastReadMs)))
    }
    const read = () => {
      if (!alive || pending || !requested) return
      clearTimeout(coalesce)
      coalesce = undefined
      const controller = new AbortController()
      pending = controller
      // Keep the confirmed view interactive during background reads. Commands carry
      // the confirmed sequence; a real disconnect, page gap or write refresh still gates edits.
      if (!confirmed || explicitlyRequested) publish('loading')
      void (async () => {
        try {
          while (requested && !controller.signal.aborted) {
            requested = false
            explicitlyRequested = false
            do {
              const after = feed.cursor
              const startedAt = performance.now()
              const page = await api.read(roomId, after, controller.signal)
              if (!alive || controller.signal.aborted) return
              feed.apply(page, after)
              lastReadMs = Math.max(0, performance.now() - startedAt)
              if (!feed.hasMore) publish('ready')
              else if (confirmed) publish('loading')
            } while (feed.hasMore)
            // A reply can already include notices received while it was pending.
            // Keep explicit refresh barriers, but do not reread a covered notice.
            if (!explicitlyRequested && notifiedThrough <= feed.cursor) requested = false
            if (requested && !explicitlyRequested) break
          }
        } catch (cause) {
          if (!controller.signal.aborted) {
            requested = false
            explicitlyRequested = false
            const label = cause instanceof Error && /^GROUP_CHAT_[A-Z_]+$/.test(cause.message)
              ? cause.message : 'GROUP_CHAT_READ_UNAVAILABLE'
            publish('error', label)
          }
        } finally {
          if (pending === controller) {
            pending = null
            if (alive && requested && !controller.signal.aborted) {
              if (urgentThrough > feed.cursor) read()
              else scheduleNoticeRead()
            }
          }
        }
      })()
    }
    const refresh = (noticeSequence?: number, urgent = false) => {
      requested = true
      if (noticeSequence === undefined) explicitlyRequested = true
      else notifiedThrough = Math.max(notifiedThrough, noticeSequence)
      if (urgent && noticeSequence !== undefined) urgentThrough = Math.max(urgentThrough, noticeSequence)
      if (pending) return
      if (explicitlyRequested || urgentThrough > feed.cursor) read()
      else scheduleNoticeRead()
    }
    const disconnected = () => {
      clearTimeout(coalesce)
      coalesce = undefined
      pending?.abort()
      pending = null
      requested = false
      publish('disconnected')
    }
    const notification = (event: Event) => {
      const message = (event as CustomEvent<{
        method?: string
        params?: unknown
      }>).detail
      // The notice is a wake-up. Only the validated durable page advances the cursor.
      if (client.supportsExperimental?.('groupChatEventsV1') === true &&
          message?.method === 'group/event' && isGroupChatEventParams(message.params) &&
          message.params.roomId === roomId && Number.isSafeInteger(message.params.event.sequence) &&
          message.params.event.sequence > feed.cursor) {
        const event = message.params.event
        // Phase and terminal hints bypass message batching, but only a fresh Native
        // page updates the view. Covered hints never create redundant reads.
        const urgent = !('withheld' in event) &&
          (event.kind === 'PhaseChanged' || event.kind === 'PlanFinalized' || event.kind === 'RoomClosed')
        refresh(event.sequence, urgent)
      }
    }
    active.current = { client, feed, refresh }
    client.addEventListener('notification', notification)
    client.addEventListener('close', disconnected)
    const initial = setTimeout(refresh, 0)
    return () => {
      alive = false
      clearTimeout(initial)
      clearTimeout(reconcile)
      clearTimeout(coalesce)
      pending?.abort()
      active.current = null
      client.removeEventListener('notification', notification)
      client.removeEventListener('close', disconnected)
    }
  }, [client, feed, roomId])

  const refresh = useCallback(() => {
    const current = active.current
    if (current && current.client === client && current.feed === feed) current.refresh()
  }, [client, feed])
  const current = state?.feed === feed ? state : null
  return {
    snapshot: current?.snapshot ?? null,
    status: !feed ? 'idle' : !client ? 'disconnected' : current?.client === client ? current.status : 'loading',
    error: current?.error,
    refresh,
  }
}
