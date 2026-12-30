import type { RuntimeTaskAddress } from '@/types/api'
import type { GatewayRuntimeCore } from './core'
import type { GatewayServer } from '../../gatewayRpc'
import { text } from './contracts'
import { hostedExecution, stopHostedExecution } from './teamHostedExecution'
import { watchProjectMembers } from './teamDispatchWatch'
import {
  attachedWorkClient,
  requestTeamWork,
  type TeamGraph,
  type TeamNode,
  type TeamRoot,
  type TeamReply,
} from './teamWork'
import {
  memberPrompt,
  observeMember,
  prepareMember,
  reservedMember,
  sendMember,
  type MemberTurn,
  type RunContext,
} from './teamWorkspaceMembers'

export interface ProjectTurn {
  state:
    | 'ready'
    | 'running'
    | 'rechecking'
    | 'paused'
    | 'completed'
    | 'blocked'
    | 'unknown'
    | 'legacy'
    | 'stopping'
    | 'stopped'
  hosted?: boolean
  layoutSupported?: boolean
  layout?: import('../../../../../shared/generated/contracts').TeamWorkspaceLayout
  verificationSupported?: boolean
  runId?: string
  runRevision?: string
  revisionSupported?: boolean
  recoveryRequired?: boolean
  canStop?: boolean
  strict?: boolean
  members: MemberTurn[]
  legacy?: { state: MemberTurn['state']; address: RuntimeTaskAddress; turnId?: string }
  scheduled: boolean
  canStart: boolean
}

const parallelism = 4
const eligible = new Set(['draft', 'waiting_review', 'completed', 'stopped', 'failed'])
const stopped = new Set(['failed', 'interrupted', 'unknown', 'busy', 'expert', 'unavailable'])
const unsafe = (row: MemberTurn) =>
  stopped.has(row.state) && !['failed', 'interrupted'].includes(row.state)
const rank = { high: 0, normal: 1, low: 2 }
const jobs = new WeakMap<GatewayRuntimeCore, Map<string, Run>>()
type Run = {
  strict: boolean
  controller: AbortController
  check: () => Promise<void>
  snapshot?: ProjectTurn
  revision: number
}

export function projectCanRun(graph: TeamGraph) {
  if (
    !eligible.has(graph.state) ||
    !graph.workId.startsWith('team-project-') ||
    !graph.nodes.length ||
    graph.nodes.length > 32
  )
    return false
  const threads = new Set([graph.threadId])
  const works = new Set([graph.workId])
  const nodes = new Map<string, TeamNode>()
  for (const node of graph.nodes) {
    if (
      !node.title?.trim() ||
      (node.scopeRef && !reservedMember(node)) ||
      nodes.has(node.nodeId) ||
      !node.sourceThreadId ||
      threads.has(node.sourceThreadId) ||
      !node.workId ||
      works.has(node.workId) ||
      new Set(node.dependsOn).size !== node.dependsOn.length
    )
      return false
    threads.add(node.sourceThreadId)
    works.add(node.workId)
    nodes.set(node.nodeId, node)
  }
  const resolved = new Set<string>()
  while (resolved.size < nodes.size) {
    const first = resolved.size
    for (const node of nodes.values()) {
      if (node.dependsOn.every(id => resolved.has(id))) resolved.add(node.nodeId)
    }
    if (resolved.size === first) return false
  }
  return true
}

// The preview covers every task. Actual IDs and concurrent roles are filled
// from the accepted graph only when those members are ready.
export function projectPrompt(graph: TeamGraph, english: boolean) {
  return graph.nodes.map(node => memberPrompt(graph, node, english)).join('\n\n')
}

function closeRun(runtime: GatewayRuntimeCore, key: string, job: Run) {
  job.controller.abort()
  const active = jobs.get(runtime)
  if (active?.get(key) === job) active.delete(key)
}

export function disposeProjectExecutions(runtime: GatewayRuntimeCore) {
  for (const [key, job] of jobs.get(runtime) ?? []) closeRun(runtime, key, job)
  jobs.delete(runtime)
}

async function readPlan(ctx: RunContext, revision: number) {
  await ctx.check()
  await ctx.ensureRoot?.(ctx.signal)
  if (
    !attachedWorkClient(ctx.runtime, ctx.root.deviceId, ctx.root.workspacePath, ctx.root.threadId)
  )
    throw Error('TEAM_OWNER_CHANGED')
  const reply = (await requestTeamWork(
    ctx.runtime,
    {
      ...ctx.root,
      method: 'team/read',
      body: { graphId: ctx.graphId },
    },
    { signal: ctx.signal }
  )) as TeamReply
  await ctx.check()
  const graph = reply.graph
  if (
    !graph ||
    graph.graphRevision !== revision ||
    graph.graphId !== ctx.graphId ||
    graph.threadId !== ctx.root.threadId ||
    graph.workId !== ctx.root.workId ||
    !projectCanRun(graph)
  )
    throw Error('TEAM_PROJECT_CHANGED')
  return graph
}

function classify(
  graph: TeamGraph,
  rows: MemberTurn[],
  legacy: MemberTurn,
  scheduled: boolean
): ProjectTurn {
  const byId = new Map(rows.map(row => [row.nodeId, row]))
  const members = graph.nodes.map(node => {
    const row = byId.get(node.nodeId)!
    return row.state === 'ready' && node.dependsOn.some(id => byId.get(id)?.state !== 'completed')
      ? { ...row, state: 'blocked' as const }
      : row
  })
  const isLegacy = legacy.state !== 'ready'
  const blockedByOld = ['unknown', 'running'].includes(legacy.state)
  const waiting = members.some(m => m.state === 'ready' || m.state === 'blocked')
  const running = members.some(m => m.state === 'running')
  const anyStarted = members.some(m => !!m.turnId)
  const failed = members.some(m => stopped.has(m.state))
  const canStart =
    !scheduled &&
    !blockedByOld &&
    !members.some(unsafe) &&
    waiting &&
    (!failed || canDispatch(graph, rows).length > 0 || running)
  const state = blockedByOld
    ? 'legacy'
    : members.some(m => m.state === 'unknown')
      ? 'unknown'
      : failed
        ? 'blocked'
        : scheduled && (running || waiting)
          ? 'running'
          : running && !waiting
            ? 'running'
            : !waiting
              ? 'completed'
              : anyStarted
                ? 'paused'
                : isLegacy
                  ? 'legacy'
                  : 'ready'
  return {
    state,
    members,
    scheduled,
    canStart,
    ...(isLegacy && legacy.address && { legacy: { ...legacy, address: legacy.address } }),
  }
}

async function observe(ctx: RunContext, graph: TeamGraph, previous?: ProjectTurn) {
  await ctx.check()
  await ctx.ensureRoot?.(ctx.signal)
  const legacy = await observeMember(ctx)
  const members: MemberTurn[] = []
  // Bound the number of simultaneous reads. A member receipt never stands
  // in for a sibling, even if titles and prompts match.
  for (let i = 0; i < graph.nodes.length; i += 4) {
    const batch = await Promise.all(
      graph.nodes.slice(i, i + 4).map(async node => {
        const prior = previous?.members.find(m => m.nodeId === node.nodeId)
        // Waiting is a derived display state, never a durable receipt.
        // Recompute it each time a prerequisite can have settled.
        if (prior?.state === 'blocked') return { ...prior, state: 'ready' as const }
        if (prior && ['completed', 'ready'].includes(prior.state)) return prior
        const row = await observeMember(ctx, node)
        if (
          prior?.turnId &&
          (prior.turnId !== row.turnId || prior.address?.threadId !== row.address?.threadId)
        )
          return { ...prior, state: 'unknown' as const }
        return row
      })
    )
    members.push(...batch)
  }
  await ctx.check()
  return { legacy, members }
}

// A receipt read can race the release of an unviewed chat client or the
// commit of its terminal attempt. Retry observations only, never submissions.
async function observeHandoff<T>(ctx: RunContext, job: Run, read: () => Promise<T>): Promise<T> {
  const signal = job.controller.signal
  const deadline = Date.now() + 60_000
  for (let attempt = 0; ; attempt++) {
    await ctx.check()
    try {
      return await read()
    } catch (error) {
      signal.throwIfAborted()
      await ctx.check()
      const left = deadline - Date.now()
      if (
        !job.snapshot ||
        left <= 0 ||
        attempt >= 16 ||
        (error instanceof Error &&
          ['TEAM_PROJECT_CHANGED', 'TEAM_RECEIPT_INVALID', 'TEAM_UNSUPPORTED'].includes(
            error.message
          ))
      )
        throw error
      job.snapshot = { ...job.snapshot, state: 'rechecking', canStart: false }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            signal.removeEventListener('abort', abort)
            resolve()
          },
          Math.min(500 * 2 ** attempt, 5000, left)
        )
        const abort = () => {
          clearTimeout(timer)
          reject(signal.reason)
        }
        signal.addEventListener('abort', abort, { once: true })
      })
    }
  }
}

function canDispatch(graph: TeamGraph, rows: MemberTurn[]) {
  const free = Math.max(0, parallelism - rows.filter(row => row.state === 'running').length)
  const status = new Map(rows.map(row => [row.nodeId, row.state]))
  return graph.nodes
    .filter(
      node =>
        status.get(node.nodeId) === 'ready' &&
        node.dependsOn.every(id => status.get(id) === 'completed')
    )
    .sort((a, b) => rank[a.priority ?? 'normal'] - rank[b.priority ?? 'normal'])
    .slice(0, free)
}

async function dispatchMembers(
  ctx: RunContext,
  graph: TeamGraph,
  candidates: TeamNode[],
  members: MemberTurn[],
  english: boolean,
  upstream: ReadonlyMap<string, string>,
  job: Run
) {
  // Resolve just this batch before the first send so each member gets
  // the other active IDs without allocating sessions for future tasks.
  const prepared = await Promise.allSettled(candidates.map(node => prepareMember(ctx, graph, node)))
  const bindings = new Map<string, string>()
  for (const [i, result] of prepared.entries()) {
    const nodeId = candidates[i].nodeId
    const index = members.findIndex(row => row.nodeId === nodeId)
    const row: MemberTurn =
      result.status === 'fulfilled' ? result.value : { ...members[index], state: 'unavailable' }
    members[index] = row
    if (row.state === 'ready' && row.address) bindings.set(nodeId, row.address.threadId)
  }
  if (members.some(row => unsafe(row) || (job.strict && stopped.has(row.state))) || !bindings.size)
    return
  const addresses = members.flatMap(row => (row.address ? [row.address.threadId] : []))
  if (new Set(addresses).size !== addresses.length || addresses.includes(ctx.root.threadId))
    throw Error('TEAM_OWNER_CHANGED')
  const participants = members.flatMap(row =>
    row.address && (bindings.has(row.nodeId) || row.state === 'running')
      ? [{ nodeId: row.nodeId, threadId: row.address.threadId, running: row.state === 'running' }]
      : []
  )
  const latest = await observeHandoff(ctx, job, () => readPlan(ctx, job.revision))
  if (projectPrompt(latest, english) !== projectPrompt(graph, english))
    throw Error('TEAM_PROJECT_CHANGED')
  const dispatch = candidates.filter(n => bindings.has(n.nodeId))
  const results = await Promise.allSettled(
    dispatch.map(node =>
      sendMember(ctx, graph, node, english, {
        ownThreadId: bindings.get(node.nodeId)!,
        upstream,
        peers: participants.filter(peer => peer.nodeId !== node.nodeId),
      })
    )
  )
  for (const [i, result] of results.entries()) {
    const index = members.findIndex(row => row.nodeId === dispatch[i].nodeId)
    members[index] =
      result.status === 'fulfilled' ? result.value : { ...members[index], state: 'unavailable' }
  }
}

async function advance(
  ctx: RunContext,
  graph: TeamGraph,
  english: boolean,
  legacy: MemberTurn,
  members: MemberTurn[],
  job: Run,
  key: string
) {
  const blocked =
    legacy.state === 'unknown' ||
    legacy.state === 'running' ||
    members.some(row => unsafe(row) || (job.strict && stopped.has(row.state)))
  const candidates = blocked ? [] : canDispatch(graph, members)
  if (candidates.length) {
    // Recheck the selected graph and original dependency receipts immediately
    // before publishing another wave. Reports are never completion evidence.
    const latest = await observeHandoff(ctx, job, () => readPlan(ctx, job.revision))
    if (projectPrompt(latest, english) !== projectPrompt(graph, english))
      throw Error('TEAM_PROJECT_CHANGED')
    const prerequisites = new Set(candidates.flatMap(n => n.dependsOn))
    const references = new Map<string, string>()
    for (const id of prerequisites) {
      const prior = members.find(m => m.nodeId === id)!
      const thread = await observeHandoff(ctx, job, async () => {
        const receipt = await observeMember(
          ctx,
          graph.nodes.find(n => n.nodeId === id)!
        )
        if (
          receipt.state !== 'completed' ||
          !receipt.address?.threadId ||
          receipt.address.threadId !== prior.address?.threadId ||
          receipt.turnId !== prior.turnId
        )
          throw Error('TEAM_DEPENDENCY_CHANGED')
        return receipt.address.threadId
      })
      references.set(id, thread)
    }
    await dispatchMembers(ctx, graph, candidates, members, english, references, job)
  }
  const more =
    members.some(row => row.state === 'ready') &&
    (members.some(row => row.state === 'running') || canDispatch(graph, members).length > 0) &&
    !blocked &&
    !members.some(unsafe)
  job.snapshot = classify(graph, members, legacy, more)
  if (!more || job.controller.signal.aborted) {
    closeRun(ctx.runtime, key, job)
    return job.snapshot
  }
  // Runtime ownership outlives the panel. A reload does not restore permission
  // to start new turns. The next explicit confirmation first reads receipts.
  watchProjectMembers(ctx.runtime, members, job.controller.signal, () => {
    const tick = async () => {
      const next = await observeHandoff(ctx, job, async () => {
        const result = await observe(ctx, graph, job.snapshot)
        if (result.members.some(m => m.state === 'unknown') || result.legacy.state === 'unknown')
          throw Error('TEAM_RECEIPT_UNCONFIRMED')
        return result
      })
      await advance(ctx, graph, english, next.legacy, next.members, job, key)
    }
    ctx.runtime.trackAsyncJob(tick().catch(() => closeRun(ctx.runtime, key, job)))
  })
  return job.snapshot
}

export async function projectExecution(
  runtime: GatewayRuntimeCore,
  server: GatewayServer,
  root: TeamRoot,
  params: Record<string, unknown>,
  check: () => Promise<void>,
  options?: { signal?: AbortSignal },
  resolve?: RunContext['resolve'],
  ensureRoot?: RunContext['ensureRoot']
): Promise<ProjectTurn> {
  const graphId = text(params.graphId)
  const rev = params.graphRevision
  if (
    server.transport !== 'local' ||
    root.deviceId !== server.id ||
    !root.workId.startsWith('team-project-') ||
    !graphId ||
    !/^[a-zA-Z0-9_-]{1,96}$/.test(graphId) ||
    typeof rev !== 'number' ||
    !Number.isSafeInteger(rev) ||
    rev < 1
  )
    throw Error('TEAM_PROJECT_UNAVAILABLE')
  const key = JSON.stringify([
    root.deviceId,
    root.workspacePath,
    root.threadId,
    root.workId,
    graphId,
  ])
  const active = jobs.get(runtime) ?? new Map<string, Run>()
  jobs.set(runtime, active)
  await check()
  options?.signal?.throwIfAborted()
  await ensureRoot?.(options?.signal)
  const existing = active.get(key)
  if (existing) {
    try {
      await existing.check()
    } catch (e) {
      closeRun(runtime, key, existing)
      throw e
    }
    if (existing.revision !== rev) throw Error('TEAM_PROJECT_CHANGED')
    if (params.action === 'pauseExecution') closeRun(runtime, key, existing)
  }
  const running = active.get(key)
  if (running) {
    if (
      !running.snapshot ||
      (params.action !== 'executionStatus' &&
        !(params.action === 'execute' && params.confirmed === true))
    )
      throw Error('TEAM_PROJECT_BUSY')
    return running.snapshot
  }
  const ctx: RunContext = {
    runtime,
    server,
    root,
    graphId,
    check,
    signal: options?.signal,
    resolve,
    ensureRoot,
  }
  const rootClient = attachedWorkClient(runtime, root.deviceId, root.workspacePath, root.threadId)
  if (rootClient?.supportsExperimental?.('teamRunV2')) {
    if (params.action === 'stopExecution') return stopHostedExecution(ctx, rev, params)
    const graph = await readPlan(ctx, rev)
    if (
      params.action === 'execute' &&
      projectPrompt(graph, params.english === true) !== params.preview
    )
      throw Error('TEAM_PROJECT_CHANGED')
    const hosted = await hostedExecution(ctx, graph, params, undefined)
    if (hosted) return hosted
    // A previous desktop version may have published members or an older
    // single-turn project. Reconcile those keys before the first V2 start.
    const { members, legacy } = await observe(ctx, graph)
    const prior = classify(graph, members, legacy, false)
    if (!prior.legacy) {
      if (params.action === 'executionStatus')
        return {
          ...prior,
          hosted: true,
          revisionSupported: rootClient.supportsExperimental?.('teamRunRevisionV1') === true,
          layoutSupported:
            !prior.members.some(m => !!m.turnId) &&
            rootClient.supportsExperimental?.('teamWorkspaceLayoutV1') === true,
          verificationSupported:
            !prior.members.some(m => !!m.turnId) &&
            rootClient.supportsExperimental?.('teamRunVerificationV1') === true,
        }
      return (await hostedExecution(ctx, graph, params, prior))!
    }
  }
  if (
    params.layout != null ||
    params.verification != null ||
    params.runId ||
    params.action === 'stopExecution'
  )
    throw Error('TEAM_PROJECT_UNSUPPORTED')
  if (params.action === 'executionStatus' || params.action === 'pauseExecution') {
    const graph = await readPlan(ctx, rev)
    const { members, legacy } = await observe(ctx, graph)
    return classify(graph, members, legacy, false)
  }
  if (params.action !== 'execute' || params.confirmed !== true)
    throw Error('TEAM_CONFIRMATION_REQUIRED')
  if (active.has(key)) throw Error('TEAM_PROJECT_BUSY')
  const controller = new AbortController()
  const job: Run = { strict: params.strict === true, controller, revision: rev, check }
  active.set(key, job)
  try {
    const graph = await readPlan(ctx, rev)
    const english = params.english === true
    if (projectPrompt(graph, english) !== params.preview) throw Error('TEAM_PROJECT_CHANGED')
    const { members, legacy } = await observe(ctx, graph)
    if ((legacy.turnId ?? null) !== (params.legacyTurnId ?? null))
      throw Error('TEAM_PROJECT_CHANGED')
    const observed = classify(graph, members, legacy, false)
    if (!observed.canStart) {
      closeRun(runtime, key, job)
      return observed
    }
    options?.signal?.throwIfAborted()
    const owned = {
      ...ctx,
      signal: controller.signal,
      check: async () => {
        controller.signal.throwIfAborted()
        await check()
        controller.signal.throwIfAborted()
        if (active.get(key) !== job) throw Error('TEAM_OWNER_CHANGED')
      },
    }
    return await advance(owned, graph, english, legacy, members, job, key)
  } catch (error) {
    closeRun(runtime, key, job)
    throw error
  }
}
