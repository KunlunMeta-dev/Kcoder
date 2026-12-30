// A stop intent is local to this tab and the verified owner, never dispatch
// authority. The runtime re-reads the exact graph and run before each send.
// Do not put launches, resumes, message bodies or credentials in this queue.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { getRuntimeConfig } from '@/config/runtime'
import { requestLocalExecutor } from '@/host/localExecutor'
import {
  captureAccountContextRevision,
  listenAccountContextChanges,
  verifiedAccountContextScopes,
} from '@/kcoder/accountContextEvents'
import type { ProjectTurn } from '@/kcoder/gateway/runtime/teamProjectExecution'
import type { TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import { workspacePathKey } from '@/lib/workspace-path-identity'
import { createRandomUuid } from '@/lib/random-id'

type Target = TeamRoot & { graphId: string; graphRevision: number }
type Stop = { requestId: string; runId: string }
type Summary = { runId: string; state: string; canStop?: boolean }
type Job = {
  revision: number
  graph: string
  stalled: boolean
  intent: Stop
  current: () => boolean
  retry: () => void
  dispose: () => void
}
const jobs = new Map<string, Job>()
const review = new Set<string>()
const listeners = new Set<() => void>()
function notify() {
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function read(key: string): Stop | undefined {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw || raw.length > 200) return
    const row = JSON.parse(raw)
    if (
      typeof row?.requestId === 'string' &&
      /^[a-f0-9-]{36}$/i.test(row.requestId) &&
      typeof row.runId === 'string' &&
      /^[A-Za-z0-9_-]{1,96}$/.test(row.runId)
    )
      return { requestId: row.requestId, runId: row.runId }
  } catch {
    // Some embedded web views disable storage. Keep the in-memory intent.
  }
}

export function workspaceStop(target: Target) {
  const { deviceId, workspacePath, threadId, workId, graphId, graphRevision } = target
  const scope = verifiedAccountContextScopes().get(deviceId)
  const mount = getRuntimeConfig().appBasePath
  const owner = captureAccountContextRevision()
  const current = () =>
    owner(deviceId) &&
    mount === getRuntimeConfig().appBasePath &&
    verifiedAccountContextScopes().get(deviceId) === scope
  const partition = JSON.stringify([
    mount,
    deviceId,
    scope,
    workspacePathKey(workspacePath),
    threadId,
    workId,
    graphId,
  ])
  const graph = bytesToHex(sha256(new TextEncoder().encode(partition)))
  const key = 'kcoder.team-stop.v1:' + graph + '.' + graphRevision
  const stored = () => (scope ? read(key) : undefined)

  function register(intent: Stop) {
    if (!current()) return
    const previous = jobs.get(key)
    if (previous?.current()) return previous
    previous?.dispose()
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let sending = false
    let delay = 1200
    let attempts = 0
    const active = () => !controller.signal.aborted && jobs.get(key) === job && current()
    function dispose() {
      clearTimeout(timer)
      window.removeEventListener('online', retry)
      controller.abort()
      unlisten()
      if (jobs.get(key) !== job) return
      jobs.delete(key)
      if (stored()?.requestId === intent.requestId) {
        try {
          sessionStorage.removeItem(key)
        } catch {
          /* Check the original run on reload. */
        }
      }
      notify()
    }
    function retry() {
      if (!active()) return dispose()
      if (sending) return
      clearTimeout(timer)
      sending = true
      if (job.stalled) {
        attempts = 0
        job.stalled = false
        notify()
      }
      void attempt()
    }
    async function attempt() {
      try {
        const reply = await requestLocalExecutor<ProjectTurn>(
          'runtime.teamProjects',
          {
            ...target,
            ...intent,
            action: 'stopExecution',
            confirmed: true,
          },
          { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]) }
        )
        if (!active()) return dispose()
        if (
          reply.hosted &&
          reply.runId === intent.runId &&
          ['stopping', 'stopped', 'completed', 'blocked'].includes(reply.state)
        )
          return dispose()
      } catch (error) {
        if (
          active() &&
          error instanceof Error &&
          ['TEAM_PROJECT_CHANGED', 'TEAM_OWNER_CHANGED', 'TEAM_PROJECT_UNSUPPORTED'].includes(
            error.message
          )
        ) {
          review.add(key)
          if (review.size > 64) review.delete(review.values().next().value!)
          return dispose()
        }
        // A transport error is not proof of non-delivery.
      } finally {
        sending = false
      }
      if (!active()) return dispose()
      if (++attempts >= 8) {
        job.stalled = true
        notify()
        return
      }
      timer = setTimeout(retry, delay)
      delay = Math.min(delay * 2, 30000)
    }
    const job: Job = {
      graph,
      revision: graphRevision,
      stalled: false,
      intent,
      current,
      retry,
      dispose,
    }
    const unlisten = listenAccountContextChanges(changed => {
      if (changed === deviceId) dispose()
    })
    review.delete(key)
    jobs.set(key, job)
    window.addEventListener('online', retry)
    notify()
    return job
  }

  function observeSummary(value: Summary) {
    if (!current()) return
    // A newer revision must never inherit a previous pause or stop.
    for (const other of jobs.values()) {
      if (other.graph === graph && other.revision < graphRevision) {
        review.add(key)
        other.dispose()
      }
    }
    const job = jobs.get(key)
    const intent = job?.intent ?? stored()
    if (!intent || !value.runId) return
    if (
      intent.runId !== value.runId ||
      ['stopped', 'completed', 'blocked'].includes(value.state) ||
      (value.state === 'stopping' && !value.canStop)
    ) {
      if (job) job.dispose()
      else if (scope) {
        try {
          sessionStorage.removeItem(key)
        } catch {
          /* No matching run. */
        }
      }
    } else if (!job) {
      register(intent)?.retry()
    }
  }

  return {
    subscribe,
    pending: () => current() && jobs.has(key),
    confirm(runId: string) {
      if (!current()) return false
      const intent = jobs.get(key)?.intent ?? stored() ?? { requestId: createRandomUuid(), runId }
      if (intent.runId !== runId) return false
      if (scope) {
        try {
          sessionStorage.setItem(key, JSON.stringify(intent))
        } catch {
          /* Memory remains live. */
        }
      }
      const job = register(intent)
      job?.retry()
      return !!job
    },
    observeSummary,
    observe(value: ProjectTurn) {
      if (value.hosted && value.runId) observeSummary({ ...value, runId: value.runId })
    },
    status: () =>
      !current()
        ? 'idle'
        : review.has(key)
          ? 'review'
          : jobs.get(key)?.stalled
            ? 'retry'
            : jobs.has(key)
              ? 'pending'
              : 'idle',
    retry: () => {
      if (current()) jobs.get(key)?.retry()
    },
  }
}
