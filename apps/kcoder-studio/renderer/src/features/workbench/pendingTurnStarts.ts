import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { runtimeThreadId } from '@/lib/runtime-thread-id'
import type { RuntimeTaskAddress, RuntimeTaskCancelRequest } from '@/types/api'
import { isSameRuntimeTaskIdentity } from './workbenchRuntimeHelpers'

interface PendingStart {
  address: RuntimeTaskAddress
  receipt: Promise<RuntimeTaskCancelRequest | null>
  stopClaimed: boolean
}

/** A Stop click can precede both thread creation and the turn/start receipt.
 * Bind it to the submission visible at click time, never to the next active turn. */
export class PendingTurnStarts {
  private readonly starts = new Set<PendingStart>()

  begin(address: RuntimeTaskAddress) {
    const current = captureAccountContextRevision()
    let resolve!: (target: RuntimeTaskCancelRequest | null) => void
    const receipt = new Promise<RuntimeTaskCancelRequest | null>(done => { resolve = done })
    const start = { address, receipt, stopClaimed: false }
    this.starts.add(start)
    return (turnId?: string, resolved = address) => {
      if (!this.starts.delete(start)) return
      if (!turnId || resolved.deviceId !== address.deviceId || !current(address.deviceId)) {
        resolve(null)
        return
      }
      const threadId = runtimeThreadId(resolved)
      resolve({ ...resolved, ...(threadId ? { threadId } : {}), expectedTurnId: turnId })
    }
  }

  forStop(address: RuntimeTaskCancelRequest) {
    if (address.expectedTurnId !== undefined || address.expectedQuestion !== undefined) return
    const candidates = [...this.starts].filter(start =>
      start.address.deviceId === address.deviceId && start.address.taskId === address.taskId)
    if (!candidates.length) return
    const [start] = candidates
    const threadId = runtimeThreadId(address)
    if (candidates.length !== 1 || start.stopClaimed || !isSameRuntimeTaskIdentity(start.address, address) ||
        (threadId && runtimeThreadId(start.address) !== threadId)) return Promise.resolve(null)
    start.stopClaimed = true
    return start.receipt
  }
}
