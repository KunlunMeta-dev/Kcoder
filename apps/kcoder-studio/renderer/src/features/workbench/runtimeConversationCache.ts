import type { RuntimePaneMessageAction } from './runtimePaneMessages'
import type { Attachment, RuntimeTaskAddress, TurnFileChangesSummary } from '@/types/api'
import type { RuntimePaneQueuedMessage, WorkbenchMessage } from '@/types/workbench'
import type { VirtualItem } from '@tanstack/react-virtual'
import { reduceWorkbenchMessages } from '@wegent/chat-core'
import { readPendingInputs, writePendingInputs, removePendingInputs } from './pendingInputStorage'
import { forgetConversationImagePreviews } from './conversationImagePreviews'

const MAX_CONVERSATION_CACHE_ENTRIES = 50
const messagesByConversation = new Map<string, WorkbenchMessage[]>()
const rejectedFirstMessages = new Map<string, string>()
const queuedMessagesByConversation = new Map<string, RuntimePaneQueuedMessage[]>()
const queuedMessagesPausedByConversation = new Map<string, boolean>()
const answeredRequestUserInputIdsByTask = new Map<string, ReadonlySet<string>>()
const scrollSnapshotsByConversation = new Map<string, ConversationScrollSnapshot>()
const virtualMeasurementsByConversation = new Map<string, VirtualItem[]>()

export interface ConversationScrollSnapshot {
  distanceFromBottomPx: number
  pinnedToBottom: boolean
}

export function getRuntimeConversationMessages(address: RuntimeTaskAddress): WorkbenchMessage[] {
  return touchEntry(messagesByConversation, runtimeConversationKey(address)) ?? []
}

export function cacheRuntimeConversationMessages(
  address: RuntimeTaskAddress,
  messages: WorkbenchMessage[]
) {
  const key = runtimeConversationKey(address)
  const rejected = rejectedFirstMessages.get(key)
  const visible = rejected
    ? messages.filter(message => message.id !== rejected || message.role !== 'user')
    : messages
  if (rejected && visible.length === 0) messagesByConversation.delete(key)
  else cacheBoundedEntry(messagesByConversation, key, visible)
}

export function discardRejectedFirstMessage(address: RuntimeTaskAddress, messageId: string) {
  const key = runtimeConversationKey(address)
  // A retiring pane may write its last snapshot after the rejection. Keep
  // the exclusion scoped to that input, leaving follow-up drafts untouched.
  cacheBoundedEntry(rejectedFirstMessages, key, messageId)
  const messages = messagesByConversation.get(key)
  if (messages) cacheRuntimeConversationMessages(address, messages)
}

export function getRuntimeAnsweredRequestUserInputIds(
  address: RuntimeTaskAddress
): ReadonlySet<string> {
  return new Set(touchEntry(answeredRequestUserInputIdsByTask, address.taskId) ?? [])
}

export function cacheRuntimeAnsweredRequestUserInputIds(
  address: RuntimeTaskAddress,
  ids: ReadonlySet<string>
) {
  if (ids.size === 0) {
    answeredRequestUserInputIdsByTask.delete(address.taskId)
    return
  }
  // deviceId may change after local alias resolution; runtime taskId already includes the runtime namespace inside the gateway.
  cacheBoundedEntry(answeredRequestUserInputIdsByTask, address.taskId, new Set(ids))
}

export function applyRuntimeConversationAction(
  address: RuntimeTaskAddress,
  action: RuntimePaneMessageAction
) {
  const key = runtimeConversationKey(address)
  const currentMessages = messagesByConversation.get(key) ?? []
  cacheBoundedEntry(
    messagesByConversation,
    key,
    reduceWorkbenchMessages<Attachment, TurnFileChangesSummary>(currentMessages, action)
  )
}

export function getRuntimeConversationQueuedMessages(
  address: RuntimeTaskAddress
): RuntimePaneQueuedMessage[] {
  return getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(address))
}

/** Background completions must never load persisted drafts or resume a paused queue. */
export function liveRuntimeQueue(key: string): RuntimePaneQueuedMessage[] | undefined {
  if (queuedMessagesPausedByConversation.get(key)) return
  return queuedMessagesByConversation.get(key)
}

export function getRuntimeConversationQueuedMessagesByKey(key: string): RuntimePaneQueuedMessage[] {
  const cached = touchEntry(queuedMessagesByConversation, key)
  if (cached) return cached
  const restored = readPendingInputs(key)
  if (restored.length) {
    cacheBoundedEntry(queuedMessagesByConversation, key, restored)
    queuedMessagesPausedByConversation.set(key, true)
  }
  return restored
}

export function cacheRuntimeConversationQueuedMessages(
  address: RuntimeTaskAddress,
  messages: RuntimePaneQueuedMessage[]
) {
  cacheRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(address), messages)
}

export function cacheRuntimeConversationQueuedMessagesByKey(
  key: string,
  messages: RuntimePaneQueuedMessage[]
) {
  writePendingInputs(key, messages, queuedMessagesByConversation.get(key) ?? [])
  if (messages.length === 0) {
    queuedMessagesByConversation.delete(key)
    return
  }
  cacheBoundedEntry(queuedMessagesByConversation, key, messages)
}

export function getRuntimeConversationQueuePaused(address: RuntimeTaskAddress): boolean {
  return getRuntimeConversationQueuePausedByKey(runtimeConversationKey(address))
}

export function getRuntimeConversationQueuePausedByKey(key: string): boolean {
  getRuntimeConversationQueuedMessagesByKey(key)
  return touchEntry(queuedMessagesPausedByConversation, key) ?? false
}

export function cacheRuntimeConversationQueuePaused(address: RuntimeTaskAddress, paused: boolean) {
  cacheRuntimeConversationQueuePausedByKey(runtimeConversationKey(address), paused)
}

export function cacheRuntimeConversationQueuePausedByKey(key: string, paused: boolean) {
  if (!paused) {
    queuedMessagesPausedByConversation.delete(key)
    return
  }
  cacheBoundedEntry(queuedMessagesPausedByConversation, key, true)
}

export function runtimeConversationKey(address: RuntimeTaskAddress): string {
  return runtimeConversationViewKey(address)
}

export function runtimeConversationViewKey(address: RuntimeTaskAddress): string {
  return `${address.deviceId}:${address.taskId}`
}

export function getConversationScrollSnapshot(key: string): ConversationScrollSnapshot | undefined {
  return touchEntry(scrollSnapshotsByConversation, key)
}

export function hasConversationScrollSnapshot(key: string): boolean {
  return scrollSnapshotsByConversation.has(key)
}

export function cacheConversationScrollSnapshot(key: string, snapshot: ConversationScrollSnapshot) {
  cacheBoundedEntry(scrollSnapshotsByConversation, key, snapshot)
}

export function getConversationVirtualMeasurements(key: string): VirtualItem[] | undefined {
  return touchEntry(virtualMeasurementsByConversation, key)
}

export function cacheConversationVirtualMeasurements(key: string, measurements: VirtualItem[]) {
  virtualMeasurementsByConversation.delete(key)
  if (measurements.length > 0) {
    cacheBoundedEntry(virtualMeasurementsByConversation, key, measurements)
  }
}

export function evictRuntimeConversation(address: RuntimeTaskAddress) {
  const key = runtimeConversationKey(address)
  rejectedFirstMessages.delete(key)
  forgetConversationImagePreviews(candidate => candidate === key)
  messagesByConversation.delete(key)
  queuedMessagesByConversation.delete(key)
  writePendingInputs(key, [])
  queuedMessagesPausedByConversation.delete(key)
  const viewKey = runtimeConversationViewKey(address)
  scrollSnapshotsByConversation.delete(viewKey)
  virtualMeasurementsByConversation.delete(viewKey)
  answeredRequestUserInputIdsByTask.delete(address.taskId)
}

export function getRuntimeConversationCacheStats() {
  return {
    messageEntries: messagesByConversation.size,
    scrollSnapshotEntries: scrollSnapshotsByConversation.size,
    virtualMeasurementEntries: virtualMeasurementsByConversation.size,
  }
}

export function clearRuntimeConversationCacheForTests() {
  rejectedFirstMessages.clear()
  forgetConversationImagePreviews(() => true)
  removePendingInputs('')
  messagesByConversation.clear()
  queuedMessagesByConversation.clear()
  queuedMessagesPausedByConversation.clear()
  answeredRequestUserInputIdsByTask.clear()
  scrollSnapshotsByConversation.clear()
  virtualMeasurementsByConversation.clear()
}

function touchEntry<T>(entries: Map<string, T>, key: string): T | undefined {
  const value = entries.get(key)
  if (value === undefined) return undefined
  entries.delete(key)
  entries.set(key, value)
  return value
}

function cacheBoundedEntry<T>(entries: Map<string, T>, key: string, value: T) {
  entries.delete(key)
  entries.set(key, value)
  while (entries.size > MAX_CONVERSATION_CACHE_ENTRIES) {
    const oldestKey = entries.keys().next().value
    if (oldestKey === undefined) return
    entries.delete(oldestKey)
  }
}

/** Account changes invalidate only this target, including queued prompts and scroll snapshots. */
export function evictRuntimeTargetConversations(targetId: string, preservePendingInputs = false): void {
  // Reauthentication hides private state without discarding the original request identities.
  if (!preservePendingInputs) removePendingInputs(`${targetId}:`)
  forgetConversationImagePreviews(key => key.startsWith(`${targetId}:`))
  for (const cache of [messagesByConversation, rejectedFirstMessages, queuedMessagesByConversation,
    queuedMessagesPausedByConversation, scrollSnapshotsByConversation, virtualMeasurementsByConversation]) {
    for (const key of cache.keys()) if (key.startsWith(`${targetId}:`)) cache.delete(key)
  }
  for (const key of answeredRequestUserInputIdsByTask.keys()) {
    if (key.startsWith(`kcoder:${targetId}:`)) answeredRequestUserInputIdsByTask.delete(key)
  }
}
