import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  cacheRuntimeConversationQueuedMessagesByKey,
  cacheRuntimeConversationQueuePausedByKey,
  getRuntimeConversationQueuedMessagesByKey,
  getRuntimeConversationQueuePausedByKey,
} from '@/features/workbench/runtimeConversationCache'
import { pendingInputAccountScope } from '@/features/workbench/pendingInputStorage'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { createRandomUuid } from '@/lib/random-id'
import { isRuntimeInputRejected } from '@/kcoder/rpcOutcome'
import type { RuntimeSubagentSteerResponse } from '@/types/api'
import type { QueuedWorkbenchMessage, RuntimePaneQueuedMessage } from '@/types/workbench'

export interface SubagentFollowupReceipt {
  clientMessageId: string
  status: string
  admittedRunId?: string
  appliedRunId?: string
}

interface FollowupQueueState {
  key: string
  items: RuntimePaneQueuedMessage[]
  paused: boolean
}

const settlementListeners = new Map<string, Set<(state: FollowupQueueState) => void>>()

type LiveSendMode = 'guide' | 'interrupt'

type QueueOptions = {
  key: string
  canQueue: boolean
  canDispatch: boolean
  canGuide?: boolean
  canInterrupt?: boolean
  runId?: string
  commandEpoch?: number
  capacity: number
  receipts?: SubagentFollowupReceipt[]
  send: (item: DispatchedSubagentFollowup, mode?: LiveSendMode) => Promise<RuntimeSubagentSteerResponse>
}

type DispatchedSubagentFollowup = RuntimePaneQueuedMessage & { subagentClientMessageId: string }

export function subagentFollowupCommandId(item: QueuedWorkbenchMessage): string | undefined {
  if (item.subagentClientMessageId) return item.subagentClientMessageId
  // Legacy entries used the same identifier for the queue and the native command.
  return item.status !== 'queued' && /^cmd:\d+:.+$/.test(item.id) ? item.id : undefined
}

function editable(item: RuntimePaneQueuedMessage) {
  return item.status === 'queued' || item.status === 'failed'
}

/** Unsent prompts use the ordinary composer store. Submitted prompts use native receipts. */
export function useSubagentFollowupQueue(options: QueueOptions) {
  const { key, canQueue, canDispatch, runId, commandEpoch, capacity, receipts, send } = options
  const restored = useMemo<FollowupQueueState>(() => {
    const items = key ? getRuntimeConversationQueuedMessagesByKey(key) : []
    const previousSend = items.some(item => item.status === 'sending')
    return {
      key,
      items: previousSend ? items.map(item => (
        item.status === 'sending' ? { ...item, status: 'unknown' } : item
      )) : items,
      paused: previousSend || Boolean(key && getRuntimeConversationQueuePausedByKey(key)),
    }
  }, [key])
  const [saved, setSaved] = useState(restored)
  const queue = saved.key === key ? saved : restored
  if (saved.key !== key) setSaved(restored)
  const current = useRef(queue)
  const mounted = useRef(false)
  const flights = useRef(new Map<string, string>())
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useLayoutEffect(() => {
    current.current = queue
  }, [queue])
  useLayoutEffect(() => {
    if (!key) return
    const listeners = settlementListeners.get(key) ?? new Set()
    settlementListeners.set(key, listeners)
    const observe = (state: FollowupQueueState) => {
      if (current.current.key !== state.key) return
      current.current = state
      setSaved(state)
    }
    listeners.add(observe)
    return () => {
      listeners.delete(observe)
      if (listeners.size === 0) settlementListeners.delete(key)
    }
  }, [key])

  const replace = useCallback((update: (queue: FollowupQueueState) => FollowupQueueState) => {
    const before = current.current
    if (!key || before.key !== key) return
    const after = update(before)
    if (after === before) return
    current.current = after
    cacheRuntimeConversationQueuedMessagesByKey(key, after.items)
    cacheRuntimeConversationQueuePausedByKey(key, after.paused)
    setSaved(after)
  }, [key])
  const head = queue.items.find(item => item.status !== 'failed')
  const commandId = head && head.status !== 'queued' ? subagentFollowupCommandId(head) : undefined
  const observation = commandId ? receipts?.find(receipt => receipt.clientMessageId === commandId) : undefined

  useEffect(() => {
    if (!head || !observation || observation.admittedRunId !== head.turnId) return
    if (observation.status === 'applied' && observation.appliedRunId) {
      // The receipt is the only witness that this queue itself advanced the run.
      replace(before => ({
        ...before,
        items: before.items.filter(item => item.id !== head.id).map(item =>
          item.turnId === head.turnId && item.status === 'queued'
            ? { ...item, turnId: observation.appliedRunId }
            : item
        ),
      }))
    } else if (['rejected', 'dead_letter', 'cancelled', 'closed'].includes(observation.status)) {
      replace(before => ({
        ...before,
        paused: true,
        items: before.items.map(item => item.id === head.id ? { ...item, status: 'failed' } : item),
      }))
    } else if (head.status === 'unknown' && ['queued', 'leased', 'blocked'].includes(observation.status)) {
      // A query can recover the accepted receipt before the worker has applied it.
      replace(before => ({
        ...before,
        items: before.items.map(item => item.id === head.id && item.status === 'unknown'
          ? { ...item, status: 'accepted' }
          : item),
      }))
    }
  }, [head, observation, replace])

  const dispatch = useStableEvent((id: string, mode?: LiveSendMode) => {
    const pending = current.current
    if (pending.key !== key || !runId || commandEpoch === undefined || flights.current.has(key)) return
    if (mode ? !(mode === 'guide' ? options.canGuide : options.canInterrupt) : !canDispatch || pending.paused) return
    const selected = pending.items.find(item => item.id === id)
    if (!selected || selected.status !== 'queued') return
    if (selected.turnId !== runId) {
      replace(before => ({ ...before, paused: true }))
      return
    }
    const localId = selected.id.replace(/^cmd:\d+:/, '')
    const subagentClientMessageId = `cmd:${commandEpoch}:${localId}`
    const submitted: DispatchedSubagentFollowup = {
      ...selected,
      status: 'sending',
      subagentClientMessageId,
    }
    const account = pendingInputAccountScope(key)
    flights.current.set(key, selected.id)
    replace(before => ({
      ...before,
      // Keep the active receipt observable even when the user selects a later row.
      items: [submitted, ...before.items.filter(item => item.id !== submitted.id)],
    }))
    const finish = (status: RuntimePaneQueuedMessage['status']) => {
      if (flights.current.get(key) !== submitted.id) return
      flights.current.delete(key)
      if (pendingInputAccountScope(key) !== account) return
      const settle = (before: FollowupQueueState): FollowupQueueState => {
        const existing = before.items.find(item => item.id === submitted.id)
        if (!existing || subagentFollowupCommandId(existing) !== subagentClientMessageId ||
            (existing.status !== 'sending' && existing.status !== 'unknown'))
          return before
        return {
          ...before,
          paused: before.paused || status !== 'accepted',
          items: before.items.map(item => item.id === submitted.id ? { ...item, status } : item),
        }
      }
      if (mounted.current && current.current.key === key) {
        replace(settle)
      } else if (account) {
        // A reply from a closed or changed view still belongs to its original,
        // verified account and queue. Never apply it to the currently visible queue.
        const before = {
          key,
          items: getRuntimeConversationQueuedMessagesByKey(key),
          paused: getRuntimeConversationQueuePausedByKey(key),
        }
        const after = settle(before)
        if (after !== before) {
          cacheRuntimeConversationQueuedMessagesByKey(key, after.items)
          cacheRuntimeConversationQueuePausedByKey(key, after.paused)
          settlementListeners.get(key)?.forEach(observe => observe(after))
        }
      }
    }
    void send(submitted, mode).then(receipt => {
      if (receipt.clientMessageId !== subagentClientMessageId) finish('unknown')
      else if (receipt.accepted) finish('accepted')
      else finish('failed')
    }, error => finish(isRuntimeInputRejected(error) ? 'failed' : 'unknown'))
  })

  useEffect(() => {
    if (head?.status === 'queued') dispatch(head.id)
  }, [key, canDispatch, queue.paused, head, runId, commandEpoch, dispatch])

  return useMemo(() => ({
    items: queue.items,
    paused: queue.paused,
    sendNow(id: string, mode: LiveSendMode) {
      dispatch(id, mode)
    },
    enqueue(content: string) {
      const clean = content.trim()
      const before = current.current
      if (!canQueue || !runId || !clean ||
        new TextEncoder().encode(clean).byteLength > 64 * 1024 || before.key !== key ||
        before.items.length >= capacity)
        return false
      replace(value => ({
        ...value,
        items: [...value.items, {
          id: `subagent-${createRandomUuid()}`,
          ownerKey: key,
          turnId: runId,
          content: clean,
          status: 'queued',
          createdAt: new Date().toISOString(),
        }],
      }))
      return true
    },
    remove(id: string) {
      const item = current.current.key === key ? current.current.items.find(row => row.id === id) : undefined
      if (!item || !editable(item)) return undefined
      replace(before => ({ ...before, items: before.items.filter(row => row.id !== id) }))
      return item.content
    },
    resume() {
      replace(before => ({ ...before, paused: false }))
    },
    reorder(sourceId: string, targetId: string) {
      replace(before => {
        const items = [...before.items]
        const from = items.findIndex(item => item.id === sourceId)
        const to = items.findIndex(item => item.id === targetId)
        if (from === -1 || to === -1 || from === to || items[from].status !== 'queued' ||
          items[to].status !== 'queued' || items[from].turnId !== items[to].turnId)
          return before
        const [moved] = items.splice(from, 1)
        items.splice(to, 0, moved)
        return { ...before, items }
      })
    },
  }), [queue, key, canQueue, runId, capacity, replace, dispatch])
}
