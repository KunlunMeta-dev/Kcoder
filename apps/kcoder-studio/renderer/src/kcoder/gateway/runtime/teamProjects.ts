import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import { startTaskThread } from '../../gatewayTemporaryThread'
import { notifyRuntimeWorkChanged } from '../../runtimeWorkEvents'
import {
  isTeamProjectArchivePage,
  isTeamProjectArchiveResult,
  isTeamProjectOverviewPage,
  isTeamWorkspaceChanges,
  isTeamWorkspacePreview,
  isContinuousWorkListResult,
  isTeamRoot,
} from '../../../../../shared/generated/contractGuards.mjs'
import type {
  TeamProjectOverview,
  TeamRoot as ProjectAddress,
} from '../../../../../shared/generated/contracts'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { GatewayRpcError, type GatewayServer } from '../../gatewayRpc'
import { runtimeTaskId, text, type GatewayTask } from './contracts'
import type { GatewayRuntimeCore } from './core'
import { projectExecution } from './teamProjectExecution'
import { reserveMember, reservedMember } from './teamWorkspaceMembers'
import { attachedWorkClient } from './teamWork'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  requestTeamWork,
  type TeamGraph,
  type TeamNode,
  type TeamRoot,
  type TeamReply,
} from './teamWork'

export type ProjectTask = {
  id: string
  title: string
  dependsOn: string[]
  priority?: TeamNode['priority']
}
export interface ProjectPlan {
  id: string
  title: string
  tasks: ProjectTask[]
}
export type ProjectRow = TeamRoot & {
  title: string
  archived?: boolean
  archiveUnknown?: boolean
  overview?: TeamProjectOverview
  updatedAtMs?: number | null
}
export interface ProjectList {
  supported: boolean
  canReserve?: boolean
  canSetPriority?: boolean
  canArchive?: boolean
  canOverview?: boolean
  events?: boolean
  workspacePath: string
  projects: ProjectRow[]
  incomplete: boolean
  nextCursor?: string
}
export interface OpenProject {
  canCopy?: boolean
  root: ProjectRow
  graph?: TeamGraph
  graphs?: TeamGraph[]
}
export type ProjectArchiveReply = { archived: boolean } | { assignmentPending: true }

const identifier = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
const title = (v: unknown): v is string =>
  typeof v === 'string' &&
  !!v &&
  v === v.trim() &&
  !/\p{Cc}/u.test(v) &&
  new TextEncoder().encode(v).length <= 512

// Tasks may point only to an earlier row. The native validator also checks
// the final graph before it is published, including edited dependencies.
export function validProject(value: unknown): value is ProjectPlan {
  const plan = value as ProjectPlan
  if (
    !identifier(plan?.id) ||
    !title(plan.title) ||
    !Array.isArray(plan.tasks) ||
    !plan.tasks.length ||
    plan.tasks.length > 32
  )
    return false
  const seen = new Set<string>()
  let edges = 0
  for (const row of plan.tasks) {
    if (
      !identifier(row?.id) ||
      row.id === plan.id ||
      seen.has(row.id) ||
      !title(row.title) ||
      (row.priority !== undefined &&
        (!row.priority || !['low', 'normal', 'high'].includes(row.priority))) ||
      !Array.isArray(row.dependsOn) ||
      row.dependsOn.some(id => !seen.has(id)) ||
      new Set(row.dependsOn).size !== row.dependsOn.length
    )
      return false
    edges += row.dependsOn.length
    seen.add(row.id)
  }
  return edges <= 128
}

type Authority = {
  runtime: GatewayRuntimeCore
  server: GatewayServer
  workspacePath: string
  check: () => Promise<void>
  options?: { signal?: AbortSignal }
}

function capable(client: Pick<GatewayClient, 'supportsExperimental'>) {
  return [
    'teamWorkCreateV1',
    'teamWorkReadV1',
    'teamWorkPlanV1',
    'teamWorkRunV1',
    'teamWorkPrepareV1',
    'teamWorkReviewV1',
    'threadCreationReceiptsV1',
  ].every(cap => client.supportsExperimental?.(cap) === true)
}

// Only project records from this page can receive progress. Root work phase
// and timestamps describe registration, not execution of the plans below it.
async function overviews(
  a: Authority,
  client: Pick<GatewayClient, 'request'>,
  projects: ProjectAddress[]
): Promise<TeamProjectOverview[]> {
  const reply = await client
    .request<unknown>('team/project/overview', { ...projects[0], projects }, a.options)
    .catch(() => undefined)
  await a.check()
  if (!isTeamProjectOverviewPage(reply) || reply.items.length > projects.length) return []
  const requested = new Map(projects.map(p => [p.workId, p.threadId]))
  const unique = new Map<string, TeamProjectOverview | undefined>()
  for (const item of reply.items) {
    unique.set(item.workId, unique.has(item.workId) ? undefined : item)
  }
  return reply.items.filter(
    item =>
      requested.get(item.workId) === item.threadId &&
      unique.get(item.workId) === item &&
      ['draft', 'report', 'workspace', 'mixed'].includes(item.mode) &&
      [item.completed, item.total, item.running, item.attention].every(
        n => Number.isSafeInteger(n) && n >= 0
      ) &&
      item.completed + item.running <= item.total &&
      item.total <= 320 &&
      (item.active || item.running === 0) &&
      (item.updatedAtMs == null ||
        (Number.isSafeInteger(item.updatedAtMs) &&
          item.updatedAtMs >= 0 &&
          item.updatedAtMs <= 8.64e15))
  )
}

async function directory(a: Authority, after?: string): Promise<ProjectList> {
  const { runtime, server, workspacePath, check, options } = a
  const list: ProjectList = { supported: false, workspacePath, projects: [], incomplete: false }
  return runtime.withWorkspaceReadClient(
    server,
    async client => {
      if (!capable(client)) return list
      list.supported = true
      list.canReserve = client.supportsExperimental?.('teamWorkDeferredMembersV1') === true
      list.canSetPriority = client.supportsExperimental?.('teamWorkPolicyV1') === true
      list.canArchive = client.supportsExperimental?.('teamProjectLifecycleV1') === true
      list.canOverview = client.supportsExperimental?.('teamProjectOverviewV1') === true
      list.events = list.canOverview && client.supportsExperimental?.('teamWorkEventsV1') === true
      const seen = new Set<string>()
      let cursor = after
      const cursors = new Set<string>()
      // Do not walk a large unrelated work history in a single UI request.
      // The user can continue from the server's opaque cursor.
      for (let page = 0; page < 10; page++) {
        options?.signal?.throwIfAborted()
        if (cursor) cursors.add(cursor)
        const params = {
          ...(cursor && { cursor }),
          ...(client.supportsExperimental?.('continuousWorkPartialListV1') && {
            allowPartial: true,
          }),
        }
        let result: unknown
        try {
          result = await client.request<unknown>('work/list', params, options)
        } catch (error) {
          if (!list.projects.length || !cursor) throw error
          list.incomplete = true
          list.nextCursor = cursor
          break
        }
        if (!isContinuousWorkListResult(result) || result.items.length > 10)
          throw Error('TEAM_LIST_INVALID')
        if (result.partial) list.incomplete = true
        for (const item of result.items) {
          if (!item.workId.startsWith('team-project-')) continue
          if (!item.threadId || seen.has(item.workId)) throw Error('TEAM_LIST_INVALID')
          seen.add(item.workId)
          list.projects.push({
            deviceId: server.id,
            workspacePath,
            threadId: item.threadId,
            workId: item.workId,
            title: item.title || item.workId,
            updatedAtMs: item.updatedAtMs,
          })
        }
        if (!result.nextCursor) break
        if (cursors.has(result.nextCursor)) throw Error('TEAM_LIST_INVALID')
        cursor = result.nextCursor
        if (page === 9 || list.projects.length >= 20) {
          list.nextCursor = cursor
          break
        }
      }
      await check()
      if (list.canArchive && list.projects.length) {
        const { threadId, workId } = list.projects[0]
        const page = await client
          .request<unknown>('team/project/listArchived', { threadId, workId }, options)
          .catch(() => undefined)
        await check()
        if (isTeamProjectArchivePage(page)) {
          const archived = new Set(page.archivedWorkIds)
          for (const row of list.projects) row.archived = archived.has(row.workId)
        } else {
          for (const row of list.projects) row.archiveUnknown = true
        }
      }
      if (list.canOverview && list.projects.length) {
        const roots = list.projects.map(({ threadId, workId }) => ({ threadId, workId }))
        const items = await overviews(a, client, roots)
        for (const row of list.projects) row.overview = items.find(o => o.workId === row.workId)
      }
      list.projects.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      return list
    },
    workspacePath,
    false
  )
}

async function attach(a: Authority, threadId: string) {
  const { runtime, server, workspacePath, check } = a
  const taskId = runtimeTaskId(server, threadId)
  const { task } = await runtime.taskDescriptor({
    taskId,
    deviceId: server.id,
    threadId,
    workspacePath,
  })
  await check()
  if (
    task.ephemeral ||
    task.serverId !== server.id ||
    task.threadId !== threadId ||
    !sameWorkspacePath(task.workspacePath, workspacePath) ||
    runtime.tasks.get(taskId) !== task ||
    runtime.taskIndexReview.has(runtime.threadKey(server.id, threadId))
  )
    throw Error('TEAM_OWNER_CHANGED')
  const client = await runtime.readyTaskClient(task)
  await check()
  return client
}

async function creationThread(a: Authority, clientRequestId: string) {
  return a.runtime.withTransientClient(
    a.server,
    async client => {
      if (!capable(client)) throw Error('TEAM_PROJECT_UNSUPPORTED')
      const { receipt } = await client.request<{
        receipt: { status: string; threadId: string; thread?: { id: string } } | null
      }>('thread/creation/read', { clientRequestId }, a.options)
      await a.check()
      if (receipt === null) return undefined
      if (
        receipt?.status !== 'ready' ||
        !receipt.threadId ||
        receipt.thread?.id !== receipt.threadId
      )
        throw Error('TEAM_CREATION_UNKNOWN')
      return receipt.threadId
    },
    a.workspacePath,
    false
  )
}

async function createWork(
  a: Authority,
  requestId: string,
  label: string,
  knownThread?: string
): Promise<ProjectRow> {
  const { runtime, server, workspacePath, check, options } = a
  const workId = 'team-' + requestId
  const connect = async () => {
    await check()
    const client = await runtime.connectClient(server, 'runtime', workspacePath)
    if (!capable(client)) {
      client.close()
      throw Error('TEAM_PROJECT_UNSUPPORTED')
    }
    return client
  }
  let client = await connect()
  let retained = false
  try {
    await check()
    const started = knownThread
      ? { thread: { id: knownThread } }
      : await startTaskThread(client, {
          serverId: server.id,
          workspacePath,
          params: {},
          model: null,
          creationRequestId: requestId,
          recoverClient: connect,
          onRecoveredClient: next => {
            if (client !== next) client.close()
            client = next
          },
        })
    await check()
    const threadId = started.thread?.id
    if (!threadId || started.ephemeral) throw Error('TEAM_THREAD_INVALID')
    const taskId = runtimeTaskId(server, threadId)
    const existing = runtime.tasks.get(taskId)
    if (existing) {
      client.close()
      client = await attach(a, threadId)
      retained = true
    } else if (knownThread) {
      const resumed = await client.request<{ thread?: { id?: string } }>(
        'thread/resume',
        { threadId },
        options
      )
      if (resumed?.thread?.id !== threadId) throw Error('TEAM_OWNER_CHANGED')
      await check()
    }
    const receipt = await client.request<unknown>(
      'team/work/create',
      { threadId, workId, requestId, title: label },
      options
    )
    if (!isTeamRoot(receipt) || receipt.threadId !== threadId || receipt.workId !== workId)
      throw Error('TEAM_CREATION_UNKNOWN')
    await check()
    if (!existing) {
      // A normal directory refresh may list the new thread while the exact
      // registration receipt is in flight. Keep that projection and its
      // metadata, but never replace a different owner or an archived task.
      const indexed = runtime.tasks.get(taskId)
      const key = runtime.threadKey(server.id, threadId)
      if (
        runtime.archivedTasks.has(taskId) ||
        runtime.taskIndexReview.has(key) ||
        (indexed &&
          (indexed.taskId !== taskId ||
            indexed.serverId !== server.id ||
            indexed.threadId !== threadId ||
            !indexed.persisted ||
            indexed.ephemeral ||
            indexed.scheduled ||
            !sameWorkspacePath(indexed.workspacePath, workspacePath) ||
            runtime.threadByTask.get(taskId) !== threadId ||
            runtime.taskByThread.get(key) !== taskId))
      )
        throw Error('TEAM_OWNER_CHANGED')
      const owner = runtime.clientByTask.get(taskId)
      if (owner && owner !== client) throw Error('TEAM_OWNER_CHANGED')
      const now = Date.now()
      const task: GatewayTask = indexed ?? {
        taskId,
        serverId: server.id,
        workspacePath,
        threadId,
        title: label,
        runtime: 'kcoder',
        persisted: true,
        running: false,
        createdAt: now,
        updatedAt: now,
        runtimeHandle: { threadId },
      }
      if (requestId.startsWith('project-') && !knownThread) task.teamProjectRecordOnly = true
      runtime.tasks.set(taskId, task)
      runtime.threadByTask.set(taskId, threadId)
      runtime.taskByThread.set(key, taskId)
      runtime.bindTaskClient(taskId, client)
      retained = true
      // Work metadata is authoritative. A missing sidebar hint cannot
      // invalidate an accepted requirement or cause a second submission.
      await runtime
        .updateTaskMetadata(
          task,
          { title: label },
          { title: label, createdAt: now, updatedAt: now }
        )
        .catch(() => {})
    }
    return { deviceId: server.id, workspacePath, threadId, workId, title: label }
  } finally {
    if (!retained) client.close()
  }
}

async function savedProject(a: Authority, root: ProjectRow, requestId: string) {
  const result = (await requestTeamWork(
    a.runtime,
    {
      ...root,
      method: 'team/operation/read',
      body: { method: 'team/plan/save', requestId },
    },
    a.options
  )) as TeamReply
  if (result.operation === null) return
  if (result.operation?.state !== 'accepted') throw Error('TEAM_CREATION_UNKNOWN')
  const { graph } = (await requestTeamWork(
    a.runtime,
    {
      ...root,
      method: 'team/read',
      body: { graphId: result.operation.graphId },
    },
    a.options
  )) as TeamReply
  if (!graph) throw Error('TEAM_CREATION_UNKNOWN')
  for (const node of graph.nodes) if (!reservedMember(node)) await attach(a, node.sourceThreadId)
  await a.check()
  notifyRuntimeWorkChanged()
  return { root: { ...root, title: graph.title }, graph, canCopy: true }
}

async function planProject(
  a: Authority,
  plan: ProjectPlan,
  recover: boolean
): Promise<OpenProject> {
  const { runtime, check, options } = a
  const rootId = 'project-' + plan.id
  const threadId = recover ? await creationThread(a, rootId) : undefined
  if (threadId) {
    // The plan may already be committed. Read its original receipt before
    // retrying any registration, even when the previous socket disappeared.
    await attach(a, threadId)
    const existing = await savedProject(
      a,
      {
        deviceId: a.server.id,
        workspacePath: a.workspacePath,
        threadId,
        workId: 'team-' + rootId,
        title: plan.title,
      },
      plan.id
    )
    if (existing) return existing
  }
  // Store the plan first. A reservation has no session, owner or turn.
  const supported = await runtime.withWorkspaceReadClient(
    a.server,
    async client =>
      capable(client) && client.supportsExperimental?.('teamWorkDeferredMembersV1') === true,
    a.workspacePath,
    false
  )
  if (!supported) throw Error('TEAM_PROJECT_UNSUPPORTED')
  const nodes = plan.tasks.map(row => ({
    ...reserveMember(row.id, row.title, row.dependsOn),
    ...(row.priority && { priority: row.priority }),
  }))
  const root = await createWork(a, rootId, plan.title, threadId)
  await check()
  const base = { ...root, approvedExecutor: 'native' }
  const body = { requestId: plan.id, title: plan.title, nodes }
  const reply = (await requestTeamWork(
    runtime,
    { ...base, method: 'team/plan/save', body },
    options
  )) as TeamReply
  if (!reply.graph || reply.operation?.requestId !== plan.id) throw Error('TEAM_CREATION_UNKNOWN')
  await check()
  notifyRuntimeWorkChanged()
  return { root, graph: reply.graph, canCopy: true }
}

function memberResolver(a: Authority, root: TeamRoot, graphId: string, guard: () => Promise<void>) {
  const resolved = new Map<string, string>()
  return async (node: TeamNode, create: boolean, signal?: AbortSignal) => {
    const verify = async () => {
      signal?.throwIfAborted()
      await guard()
      signal?.throwIfAborted()
    }
    const owner = { ...a, options: { signal }, check: verify }
    await verify()
    const deferred = reservedMember(node)
    const requestId =
      'node-' +
      bytesToHex(
        sha256(new TextEncoder().encode(JSON.stringify([root.workId, graphId, node.nodeId])))
      ).slice(0, 40)
    let thread = deferred ? resolved.get(node.nodeId) : node.sourceThreadId
    if (!thread) {
      const client = attachedWorkClient(a.runtime, root.deviceId, root.workspacePath, root.threadId)
      if (!client?.supportsExperimental?.('teamWorkDeferredMembersV1'))
        throw Error('TEAM_OWNER_CHANGED')
      const { receipt } = await client.request<{
        receipt: { threadId: string; thread?: { id: string }; status: string } | null
      }>('thread/creation/read', { clientRequestId: requestId }, { signal })
      await verify()
      if (receipt !== null) {
        if (
          receipt?.status !== 'ready' ||
          !receipt.threadId ||
          receipt.threadId !== receipt.thread?.id
        )
          throw Error('TEAM_CREATION_UNKNOWN')
        thread = receipt.threadId
      }
    }
    if (!thread && !create) return undefined
    if (deferred && create) {
      const work = await createWork(owner, requestId, node.title!, thread)
      await verify()
      thread = work.threadId
      notifyRuntimeWorkChanged()
    }
    if (!thread || thread === root.threadId) throw Error('TEAM_OWNER_CHANGED')
    if (!attachedWorkClient(a.runtime, root.deviceId, root.workspacePath, thread))
      await attach(owner, thread)
    resolved.set(node.nodeId, thread)
    await verify()
    return thread
  }
}

export async function teamProjects(
  runtime: GatewayRuntimeCore,
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal }
) {
  const deviceId = text(params.deviceId)
  if (!deviceId) throw Error('TEAM_TARGET_INVALID')
  const account = captureAccountContextRevision()
  const epoch = runtime.configurationEpochByTarget.get(deviceId)
  const server = await runtime.serverForParams({ deviceId })
  const scope = hookTargetScope(server)
  const workspacePath = text(params.workspacePath) ?? server.workspacePath
  if (server.id !== deviceId || !workspacePath || !account(deviceId))
    throw Error('TEAM_TARGET_INVALID')
  const knownWorkspace = () =>
    (!!server.workspacePath && sameWorkspacePath(server.workspacePath, workspacePath)) ||
    server.workspaceHints?.paths.some(path => sameWorkspacePath(path, workspacePath)) ||
    runtime.workspaceDescriptorCache
      .get(server)
      ?.some(row => sameWorkspacePath(row.workspacePath, workspacePath)) ||
    Array.from(runtime.tasks.values()).some(
      task =>
        task.serverId === deviceId &&
        !task.ephemeral &&
        sameWorkspacePath(task.workspacePath, workspacePath)
    )
  if (server.transport !== 'local') {
    if (params.action === 'list')
      return { supported: false, workspacePath, incomplete: false, projects: [] }
    throw Error('TEAM_PROJECT_UNSUPPORTED')
  }
  const authority = async () => {
    const current = await runtime.serverForParams({ deviceId })
    if (
      runtime.disposed ||
      !account(deviceId) ||
      current.id !== deviceId ||
      !knownWorkspace() ||
      hookTargetScope(current) !== scope ||
      runtime.configurationEpochByTarget.get(deviceId) !== epoch
    )
      throw Error('TEAM_OWNER_CHANGED')
  }
  const check = async () => {
    options?.signal?.throwIfAborted()
    await authority()
  }
  await check()
  const a = { runtime, server, workspacePath, options, check }
  if (params.action === 'list') return directory(a, text(params.cursor) ?? undefined)
  if (params.action === 'overview') {
    const projects = params.projects
    if (
      !Array.isArray(projects) ||
      !projects.length ||
      projects.length > 32 ||
      !projects.every(
        p =>
          isTeamRoot(p) &&
          p.workId.startsWith('team-project-') &&
          [p.threadId, p.workId].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))
      ) ||
      new Set(projects.map(p => p.workId)).size !== projects.length
    )
      throw Error('TEAM_PROJECT_INVALID')
    return runtime.withWorkspaceReadClient(
      server,
      async client => {
        if (!capable(client) || !client.supportsExperimental?.('teamProjectOverviewV1'))
          throw Error('TEAM_PROJECT_UNSUPPORTED')
        return overviews(
          a,
          client,
          projects.map(({ threadId, workId }) => ({ threadId, workId }))
        )
      },
      workspacePath,
      false
    )
  }
  if (params.action === 'create' && validProject(params.plan))
    return planProject(a, params.plan, params.recover === true)
  if (
    (params.action === 'open' ||
      params.action === 'archive' ||
      params.action === 'restore' ||
      params.action === 'workspacePreview' ||
      params.action === 'workspaceDiff' ||
      params.action === 'workspaceReconcile' ||
      params.action === 'workspaceApply' ||
      params.action === 'stopExecution' ||
      params.action === 'execute' ||
      params.action === 'pauseExecution' ||
      params.action === 'executionStatus') &&
    typeof params.threadId === 'string' &&
    typeof params.workId === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(params.threadId) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(params.workId)
  ) {
    const root = {
      deviceId,
      workspacePath,
      threadId: params.threadId,
      workId: params.workId,
      title: text(params.title) ?? params.workId,
    }
    if (
      params.action === 'workspacePreview' ||
      params.action === 'workspaceDiff' ||
      params.action === 'workspaceReconcile' ||
      params.action === 'workspaceApply'
    ) {
      const { threadId, workId } = root
      if (!text(params.graphId) || !workId.startsWith('team-project-'))
        throw Error('TEAM_LAYOUT_INVALID')
      await attach(a, threadId)
      await check()
      const client = attachedWorkClient(runtime, deviceId, workspacePath, threadId)
      if (!client?.supportsExperimental?.('teamWorkspaceLayoutV1'))
        throw Error('TEAM_PROJECT_UNSUPPORTED')
      const preview = params.action === 'workspacePreview'
      const reconcile = params.action === 'workspaceReconcile'
      const apply = reconcile || params.action === 'workspaceApply'
      if (
        apply &&
        (params.confirmed !== true || !identifier(params.requestId) || !text(params.digest))
      )
        throw Error('TEAM_CONFIRMATION_REQUIRED')
      const r = await client.request<unknown>(
        preview
          ? 'team/run/preview'
          : reconcile
            ? 'team/run/reconcile'
            : apply
              ? 'team/run/apply'
              : 'team/run/diff',
        {
          threadId,
          workId,
          graphId: params.graphId,
          ...(!preview && {
            runId: params.runId,
            nodeId: params.nodeId,
            graphRevision: params.graphRevision,
          }),
          ...(apply && { requestId: params.requestId, confirmed: true, digest: params.digest }),
        },
        options
      )
      await check()
      if (client !== attachedWorkClient(runtime, deviceId, workspacePath, threadId))
        throw Error('TEAM_OWNER_CHANGED')
      if (preview) {
        if (
          !isTeamWorkspacePreview(r) ||
          r.graphId !== params.graphId ||
          r.graphRevision !== params.graphRevision
        )
          throw Error('TEAM_PROJECT_CHANGED')
      } else if (
        !isTeamWorkspaceChanges(r) ||
        r.graphId !== params.graphId ||
        r.graphRevision !== params.graphRevision ||
        r.runId !== params.runId ||
        r.nodeId !== params.nodeId ||
        (apply && r.digest !== params.digest)
      )
        throw Error('TEAM_PROJECT_CHANGED')
      return r
    }
    if (params.action === 'archive' || params.action === 'restore') {
      if (
        !identifier(params.requestId) ||
        params.confirmed !== true ||
        !root.workId.startsWith('team-project-')
      )
        throw Error('TEAM_CONFIRMATION_REQUIRED')
      await attach(a, root.threadId)
      await check()
      const client = attachedWorkClient(runtime, deviceId, workspacePath, root.threadId)
      if (!client?.supportsExperimental?.('teamProjectLifecycleV1'))
        throw Error('TEAM_PROJECT_UNSUPPORTED')
      let value: unknown
      try {
        value = await client.request<unknown>(
          'team/project/archive',
          {
            threadId: root.threadId,
            workId: root.workId,
            archived: params.action === 'archive',
            requestId: params.requestId,
            confirmed: true,
          },
          options
        )
      } catch (error) {
        await check()
        if (
          params.action === 'archive' &&
          error instanceof GatewayRpcError &&
          error.code === -32602 &&
          error.message === 'team_assignment_pending'
        )
          return { assignmentPending: true } satisfies ProjectArchiveReply
        throw error
      }
      await check()
      if (
        !isTeamProjectArchiveResult(value) ||
        value.threadId !== root.threadId ||
        value.workId !== root.workId ||
        value.archived !== (params.action === 'archive')
      )
        throw Error('TEAM_PROJECT_CHANGED')
      notifyRuntimeWorkChanged()
      return { archived: value.archived }
    }
    if (params.action !== 'open')
      return projectExecution(
        runtime,
        server,
        root,
        params,
        authority,
        options,
        memberResolver(a, root, text(params.graphId) ?? '', authority),
        async signal => {
          const verify = async () => {
            signal?.throwIfAborted()
            await authority()
            signal?.throwIfAborted()
          }
          await verify()
          if (!attachedWorkClient(runtime, deviceId, workspacePath, root.threadId))
            await attach({ ...a, check: verify, options: { signal } }, root.threadId)
          await verify()
        }
      )
    await attach(a, root.threadId)
    const reply = (await requestTeamWork(
      runtime,
      { ...root, method: 'team/list' },
      options
    )) as TeamReply
    if (!reply.graphs) throw Error('TEAM_LIST_INVALID')
    const graph = reply.graphs.length === 1 ? reply.graphs[0] : undefined
    if (graph)
      for (const node of graph.nodes) {
        if (!reservedMember(node)) await attach(a, node.sourceThreadId)
      }
    await check()
    const client = attachedWorkClient(runtime, deviceId, workspacePath, root.threadId)
    const canCopy = client?.supportsExperimental?.('teamWorkDeferredMembersV1') === true
    if (
      root.workId.startsWith('team-project-') &&
      client?.supportsExperimental?.('teamProjectLifecycleV1')
    ) {
      const page = await client.request<unknown>(
        'team/project/listArchived',
        { threadId: root.threadId, workId: root.workId },
        options
      )
      await check()
      if (!isTeamProjectArchivePage(page)) throw Error('TEAM_LIST_INVALID')
      return {
        root: { ...root, archived: page.archivedWorkIds.includes(root.workId) },
        graph,
        graphs: reply.graphs,
        canCopy: canCopy && !page.restrictedWorkIds.includes(root.workId),
      }
    }
    return { root, graph, graphs: reply.graphs, canCopy }
  }
  throw Error('TEAM_PROJECT_INVALID')
}
