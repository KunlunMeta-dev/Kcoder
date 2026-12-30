import { useSyncExternalStore } from 'react'
import { navigateTo } from '@/lib/navigation'
import type { GroupChatCharterDraft } from '../../../../shared/generated/contracts'

/**
 * Hand-off between a conversation and the group chat page: the conversation asks
 * for a review room, the group page opens its create dialog prefilled with it.
 * Availability mirrors the negotiated group-chat capability of the current target.
 */
let available = false
let pending: GroupChatCharterDraft | null = null
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setGroupChatReviewAvailable(value: boolean) {
  if (available === value) return
  available = value
  notify()
}

export function useGroupChatReviewAvailable() {
  return useSyncExternalStore(subscribe, () => available)
}

export function requestGroupChatReview(charter: GroupChatCharterDraft) {
  pending = charter
  notify()
  navigateTo('/group-chat')
}

export function usePendingGroupChatReview() {
  return useSyncExternalStore(subscribe, () => pending)
}

/** Returns the pending charter once; the caller owns it from then on. */
export function takePendingGroupChatReview() {
  const charter = pending
  pending = null
  if (charter) notify()
  return charter
}

/** A conversation the user starts a group from: its target and stable thread identity. */
export interface GroupChatSource {
  deviceId: string
  workspacePath?: string
  threadId: string
  title: string
}

let pendingSource: GroupChatSource | null = null

/** An explicit sidebar visit supersedes a conversation hand-off that never opened. */
export function openGroupChatList() {
  takePendingGroupChatSource()
  navigateTo('/group-chat')
}

/**
 * Opens the group page to create a room from this conversation. Native captures the
 * conversation's visible messages when the room is created; the conversation itself is
 * not changed.
 */
export function requestGroupChatFromConversation(source: GroupChatSource) {
  pendingSource = source
  notify()
  navigateTo('/group-chat')
}

export function usePendingGroupChatSource() {
  return useSyncExternalStore(subscribe, () => pendingSource)
}

/** Returns the pending source once; the caller owns it from then on. */
export function takePendingGroupChatSource() {
  const source = pendingSource
  pendingSource = null
  if (source) notify()
  return source
}
