import type { GatewayRuntimeCore } from './core'
import type { MemberTurn } from './teamWorkspaceMembers'

// A terminal event is only a reason to reread receipts. Never take a
// dependency decision from the event body or the currently selected chat.
type Listener = (taskId: string, turnId: string) => void
const listeners = new WeakMap<GatewayRuntimeCore, Set<Listener>>()

export function notifyProjectMemberSettled(
  runtime: GatewayRuntimeCore,
  taskId: string,
  turnId?: string
) {
  if (!turnId) return
  for (const callback of [...(listeners.get(runtime) ?? [])]) callback(taskId, turnId)
}

export function watchProjectMembers(
  runtime: GatewayRuntimeCore,
  members: MemberTurn[],
  signal: AbortSignal,
  check: () => void
) {
  if (signal.aborted) return
  const callbacks = listeners.get(runtime) ?? new Set<Listener>()
  listeners.set(runtime, callbacks)
  const matches: Listener = (taskId, turnId) => {
    if (
      members.some(
        m => m.state === 'running' && m.address?.taskId === taskId && m.turnId === turnId
      )
    )
      run()
  }
  const release = () => {
    clearTimeout(timer)
    callbacks.delete(matches)
    signal.removeEventListener('abort', release)
    if (!callbacks.size) listeners.delete(runtime)
  }
  const run = () => {
    if (!callbacks.has(matches)) return
    release()
    if (!signal.aborted) check()
  }
  const timer = setTimeout(run, 1200)
  callbacks.add(matches)
  signal.addEventListener('abort', release, { once: true })
}
