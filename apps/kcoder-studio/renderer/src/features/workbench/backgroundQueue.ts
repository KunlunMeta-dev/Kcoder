import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { localRuntimeAttachments, remoteAttachmentIds } from '@/lib/runtime-attachments'
import type { RuntimeInputDelivery, RuntimeSendRequest, RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { applyInputDelivery, blocksNextInput, canSubmitInput } from './inputDelivery'
import {
  cacheRuntimeConversationQueuedMessagesByKey,
  liveRuntimeQueue,
  runtimeConversationKey,
} from './runtimeConversationCache'
import { taskIndexConflict } from './runtimeTaskConflict'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import type { WorkbenchContextValue } from './workbenchContextTypes'
import { isSameRuntimeTaskAddress } from './workbenchRuntimeHelpers'

// Only unsent inputs created by this live composer can advance off screen.
// A restored draft, a different owner, or an unconfirmed receipt cannot.
const owners = new WeakMap<RuntimePaneQueuedMessage, {
  address: RuntimeTaskAddress
  account: ReturnType<typeof captureAccountContextRevision>
}>()
type Listener = (queue: RuntimePaneQueuedMessage[]) => void
const attached = new Map<string, Set<Listener>>()

export function rememberQueuedInput(address: RuntimeTaskAddress, row: RuntimePaneQueuedMessage) {
  owners.set(row, { address, account: captureAccountContextRevision() })
}

export function attachQueueOwner(address: RuntimeTaskAddress, listener: Listener) {
  const key = runtimeConversationKey(address)
  const listeners = attached.get(key) ?? new Set<Listener>()
  attached.set(key, listeners)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) attached.delete(key)
  }
}

export function queuedInputRequest(
  address: RuntimeTaskAddress, message: RuntimePaneQueuedMessage
): RuntimeSendRequest {
  const attachmentIds = remoteAttachmentIds(message.attachments ?? [])
  const attachments = localRuntimeAttachments(message.attachments ?? [])
  return {
    address, message: message.content, clientMessageId: message.id,
    ...(message.turnMode ? { turnMode: message.turnMode } : {}),
    ...(message.modelId ? { modelId: message.modelId, modelType: message.modelType } : {}),
    ...(message.modelSelectionMode ? { modelSelectionMode: message.modelSelectionMode } : {}),
    ...(message.modelOptions ? { modelOptions: message.modelOptions } : {}),
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(message.additionalContext ? { additionalContext: message.additionalContext } : {}),
  }
}

function publish(key: string, rows: RuntimePaneQueuedMessage[]) {
  cacheRuntimeConversationQueuedMessagesByKey(key, rows)
  for (const listener of attached.get(key) ?? []) listener(rows)
}

export function observeBackgroundInput(
  address: RuntimeTaskAddress, id: string, delivery: RuntimeInputDelivery
) {
  const key = runtimeConversationKey(address)
  const rows = liveRuntimeQueue(key)
  if (!rows?.some(row => row.ownerKey === key && row.id === id && row.status !== 'queued')) return
  const next = applyInputDelivery(rows, id, delivery)
  if (next !== rows) publish(key, next)
}

export async function advanceBackgroundQueue(
  address: RuntimeTaskAddress,
  turnId: string,
  store: RuntimeTaskLifecycleStore,
  send: WorkbenchContextValue['sendRuntimePaneMessage']
) {
  const key = runtimeConversationKey(address)
  if (attached.has(key)) return
  const rows = liveRuntimeQueue(key)
  if (!rows?.length || taskIndexConflict(store, address)) return
  const lifecycle = store.getTask(address)
  if (!lifecycle?.continuable || lifecycle.derived.isBusy) return
  const finished = rows.find(row => row.ownerKey === key && row.turnId === turnId &&
    row.status === 'running' && row.deliveryMode !== 'guidance')
  const remaining = finished
    ? applyInputDelivery(rows, finished.id, { status: 'completed', turnId })
    : rows
  if (remaining !== rows) publish(key, remaining)
  if (remaining.some(blocksNextInput)) return
  const next = remaining.find(row => row.status === 'queued')
  if (!next || next.ownerKey !== key || !canSubmitInput(next) || next.deliveryMode ||
      next.directSubmission || next.interruptedTurnRecoveryV1 || next.subagentClientMessageId) return
  const owner = owners.get(next)
  if (!owner || !isSameRuntimeTaskAddress(owner.address, address) ||
      (owner.address.threadId && address.threadId && owner.address.threadId !== address.threadId) ||
      !owner.account(address.deviceId)) return

  // Claim synchronously before crossing the request boundary. A remounted
  // pane sees this same client message id and can only reconcile it.
  const request = queuedInputRequest(owner.address, next)
  const sending = { ...next, status: 'sending' as const }
  publish(key, remaining.map(row => row === next ? sending : row))
  let rejected = false
  let error: string | undefined
  const sent = await send(request, {
    onError: message => { error = message },
    onRejected: () => { rejected = true },
    onTaskIndexConflict: () => { rejected = true },
    onAccepted: id => {
      if (id && owner.account(address.deviceId)) {
        observeBackgroundInput(address, next.id, { status: 'running', turnId: id })
      }
    },
  }).catch(() => false)
  if (!owner.account(address.deviceId)) return
  const current = liveRuntimeQueue(key)
  if (!current?.includes(sending)) return
  const status = sent ? 'accepted' : rejected ? 'failed' : 'unknown'
  publish(key, current.map(row => row === sending ? { ...row, status, error } : row))
}
