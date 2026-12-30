import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { requestLocalExecutor } from '@/host/localExecutor'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import type {
  TeamGraph,
  TeamOperation,
  TeamReply,
  TeamRoot,
} from '@/kcoder/gateway/runtime/teamWork'
import { createRandomUuid } from '@/lib/random-id'
import { teamReceiptScope, teamRequestId, type PendingTeamOperation } from './pendingOperations'

type Known = { graphId: string; graphRevision: number; basis: string | null }
type Target = Known | { pending: PendingTeamOperation }
type Intent = Target & { requestId: string }
export type ReportStopEvent = {
  stage: 'checking' | 'offline' | 'missing' | 'review' | 'accepted' | 'ended'
  requestId: string
  operation?: TeamOperation
  graph?: TeamGraph
}
type Listener = (event: ReportStopEvent) => void
type Job = {
  current: () => boolean
  retry: () => void
  dispose: () => void
  status: ReportStopEvent
}
const jobs = new Map<string, Job>()
const listeners = new Map<string, Set<Listener>>()
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value)
const positive = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0

export function reportRequest(value?: PendingTeamOperation) {
  return (
    !!value &&
    ['team/start', 'team/retry', 'team/control'].includes(value.method) &&
    typeof value.requestId === 'string' &&
    teamRequestId.test(value.requestId)
  )
}

// Internal report settlements change the graph revision but leave the last
// accepted user operation intact. A new resume or retry replaces this basis.
function basis(op?: TeamOperation) {
  if (
    !op ||
    op.state !== 'accepted' ||
    !id(op.graphId) ||
    !id(op.requestId) ||
    !['team/start', 'team/retry', 'team/control'].includes(op.method)
  )
    return null
  return bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify([op.graphId, op.method, op.requestId])))
  )
}

export function reportTarget(graph: TeamGraph, op?: TeamOperation): Known {
  return {
    graphId: graph.graphId,
    graphRevision: graph.graphRevision,
    basis: op?.graphId === graph.graphId ? basis(op) : null,
  }
}

export function stoppableReport(graph: TeamGraph) {
  return (
    !graph.stopRequested &&
    ['running', 'paused', 'waiting_review', 'failed', 'needs_reconciliation'].includes(graph.state)
  )
}

function valid(intent: Intent) {
  if (
    !intent ||
    typeof intent !== 'object' ||
    typeof intent.requestId !== 'string' ||
    !teamRequestId.test(intent.requestId)
  )
    return false
  if ('pending' in intent) {
    return (
      Object.keys(intent).length === 2 &&
      reportRequest(intent.pending) &&
      Object.keys(intent.pending).length === 2 &&
      intent.requestId !== intent.pending.requestId
    )
  }
  return (
    Object.keys(intent).length === 4 &&
    id(intent.graphId) &&
    positive(intent.graphRevision) &&
    (intent.basis === null ||
      (typeof intent.basis === 'string' && /^[a-f0-9]{64}$/.test(intent.basis)))
  )
}

// This queue contains only a confirmed protective stop. The independent
// original operation selector is never consumed or replayed as a mutation.
export function reportStop(root: TeamRoot, owner: string) {
  const { current, persist, partition } = teamReceiptScope(root, owner)
  const key = 'kcoder.team-report-stop.v1:' + partition
  const publish = (event: ReportStopEvent) => {
    for (const listener of listeners.get(key) ?? []) listener(event)
  }
  const stored = (): Intent | undefined => {
    if (!persist) return
    try {
      const raw = sessionStorage.getItem(key)
      if (!raw || raw.length > 480) return
      const value = JSON.parse(raw)
      if (valid(value)) return value
    } catch {
      // An inaccessible store never proves that a write was accepted.
    }
  }
  const save = (value: Intent) => {
    if (persist) {
      try {
        sessionStorage.setItem(key, JSON.stringify(value))
      } catch {
        /* Retain the live job. */
      }
    }
  }
  function register(initial: Intent, fresh: boolean) {
    if (!current() || !valid(initial)) return false
    const previous = jobs.get(key)
    if (previous?.current()) return false
    previous?.dispose()
    const { requestId } = initial
    let intent = initial
    let sending = false
    let attempts = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    const live = () => jobs.get(key) === job && !controller.signal.aborted && current()
    const request = async (
      method: 'team/operation/read' | 'team/read' | 'team/control',
      body: Record<string, unknown>
    ) => {
      if (!live()) throw Error('TEAM_OWNER_CHANGED')
      const reply = await requestLocalExecutor<TeamReply>(
        'runtime.teamWork.request',
        {
          ...root,
          method,
          body,
        },
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) }
      )
      if (!live()) throw Error('TEAM_OWNER_CHANGED')
      return reply
    }
    const matches = (op: TeamOperation | undefined, method: string, request: string) =>
      !!op &&
      op.method === method &&
      op.requestId === request &&
      op.state === 'accepted' &&
      id(op.graphId)

    function dispose() {
      clearTimeout(timer)
      window.removeEventListener('online', retry)
      unlisten()
      controller.abort()
      if (jobs.get(key) !== job) return
      jobs.delete(key)
      if (stored()?.requestId === requestId) {
        try {
          sessionStorage.removeItem(key)
        } catch {
          /* A later read still checks the receipt. */
        }
      }
    }
    function finish(stage: ReportStopEvent['stage'], operation?: TeamOperation, graph?: TeamGraph) {
      if (!live()) return
      dispose()
      publish({ stage, requestId, operation, graph })
    }
    async function attempt(first: boolean, refusedRevision?: number): Promise<void> {
      if ('pending' in intent) {
        const { pending } = intent
        const source = await request('team/operation/read', { ...pending })
        if (source.operation === null && !source.refused) return finish('missing')
        const op = source.operation
        if (source.refused || !op || !matches(op, pending.method, pending.requestId))
          return finish('review')
        intent = { graphId: op.graphId, graphRevision: 1, basis: basis(op), requestId }
        // A receipt alone is not proof that this is still the active launch.
        if (!intent.basis) return finish('review')
        first = false
      }
      const target = intent
      let revision = target.graphRevision
      if (!first) {
        const lookup = await request('team/operation/read', { method: 'team/control', requestId })
        if (lookup.refused) return finish('review')
        const op = lookup.operation
        if (op !== null) {
          if (!matches(op, 'team/control', requestId) || op?.graphId !== target.graphId)
            return finish('review')
          return finish('accepted', op)
        }
        const latest = await request('team/read', { graphId: target.graphId })
        const g = latest.graph
        if (
          latest.refused ||
          !g ||
          g.threadId !== root.threadId ||
          g.workId !== root.workId ||
          g.graphId !== target.graphId ||
          !positive(g.graphRevision) ||
          g.graphRevision < revision
        )
          return finish('review')
        if (g.stopRequested || g.state === 'stopped' || g.state === 'completed')
          return finish('ended', undefined, g)
        if (
          !stoppableReport(g) ||
          (refusedRevision !== undefined && g.graphRevision <= refusedRevision) ||
          (target.basis ? target.basis !== basis(latest.operation) : revision !== g.graphRevision)
        )
          return finish('review')
        revision = g.graphRevision
        intent = { ...target, graphRevision: revision }
        save(intent)
      }
      const result = await request('team/control', {
        action: 'stop',
        requestId,
        graphId: target.graphId,
        graphRevision: revision,
      })
      const op = result.operation
      // The graph may have advanced between confirmation and admission.
      // Accept at most one new revision, after checking this exact stop key.
      if (result.refused) {
        if (target.basis && refusedRevision === undefined) return attempt(false, revision)
        return finish('review')
      }
      if (!matches(op, 'team/control', requestId) || op?.graphId !== target.graphId)
        throw Error('TEAM_UNCONFIRMED')
      return finish('accepted', op)
    }
    function retry() {
      if (!live()) return dispose()
      if (sending) return
      sending = true
      clearTimeout(timer)
      job.status = { stage: 'checking', requestId }
      publish(job.status)
      const first = fresh
      fresh = false
      void attempt(first)
        .catch(() => {
          if (!live()) return dispose()
          job.status = { stage: 'offline', requestId }
          publish(job.status)
          if (attempts < 12) timer = setTimeout(retry, Math.min(500 * 2 ** attempts++, 5000))
        })
        .finally(() => {
          sending = false
        })
    }
    const job: Job = { current, retry, dispose, status: { stage: 'checking', requestId } }
    const unlisten = listenAccountContextChanges(target => {
      if (target === root.deviceId) dispose()
    })
    jobs.set(key, job)
    window.addEventListener('online', retry)
    save(intent)
    retry()
    return true
  }
  return {
    subscribe(listener: Listener) {
      const group = listeners.get(key) ?? new Set<Listener>()
      const scoped: Listener = event => {
        if (current()) listener(event)
      }
      group.add(scoped)
      listeners.set(key, group)
      const job = jobs.get(key)
      if (job?.current()) scoped(job.status)
      return () => {
        group.delete(scoped)
        if (!group.size) listeners.delete(key)
      }
    },
    confirm(target: Target) {
      if (stored()) return false
      return register({ ...target, requestId: createRandomUuid() }, true)
    },
    restore() {
      const queued = stored()
      if (queued && !jobs.has(key)) register(queued, false)
    },
    retry() {
      if (current()) jobs.get(key)?.retry()
    },
  }
}
