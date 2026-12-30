import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { validArtifactRequest, validArtifactResponse } from '../../../../../shared/teamArtifact.mjs'
import {
  validIntegrationRequest,
  validIntegrationResponse,
} from '../../../../../shared/teamIntegration.mjs'
import {
  validSiteRequest,
  validSiteResponse,
  validTerminalClaim,
} from '../../../../../shared/teamSite.mjs'
import {
  validExecutionObservation,
  validExecutorPreview,
} from '../../../../../shared/teamExecution.mjs'
import { validTeamSuggestion } from '../../../../../shared/teamSuggestion.mjs'
import { validTeamCapacity } from '../../../../../shared/teamCapacity.mjs'
import {
  TEAM_OUTPUT_MAX_BYTES,
  validLibraryRequest,
  validLibraryResponse,
} from '../../../../../shared/teamLibrary.mjs'
import { validFeedbackRequest, validFeedbackResponse } from '../../../../../shared/teamFeedback.mjs'
import {
  validAssignmentRequest,
  validAssignmentView,
} from '../../../../../shared/teamAssignment.mjs'
import { validPeerRequest, validPeerView } from '../../../../../shared/teamPeer.mjs'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import { requestTaskDelivery } from '../../gatewayTaskDelivery'
import { GatewayRpcError } from '../../gatewayRpc'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { record, text } from './contracts'
import type { GatewayRuntimeCore } from './core'

import type {
  TeamGraph,
  TeamOperation,
  TeamOutput,
  TeamArtifact,
  TeamRoot as RootAddress,
  TeamSiteView,
  TeamIntegrationCandidate,
  TeamIntegrationRetention,
  TeamCapacityView,
  TeamLibraryPage,
  TeamFeedbackView,
  TeamPeerView,
  TeamAssignmentView,
  TeamSiteOption,
  TeamExecutorView,
} from '../../../../../shared/generated/contracts'
import {
  isTeamGraph,
  isTeamNotebookRead,
  isTeamNotebookUpdate,
  isTeamNotebookPage,
  isTeamOperation,
  isTeamOutput,
  isTaskDeliveryResult,
} from '../../../../../shared/generated/contractGuards.mjs'
export type {
  TeamGraph,
  TeamAttempt,
  TeamArtifact,
  TeamNotebookPage,
  TeamNotebookChange,
  TeamNotebookSources,
  TeamNoteKind,
  TeamNote,
  TeamNode,
  TeamOperation,
} from '../../../../../shared/generated/contracts'

export interface TeamCapabilities {
  events?: boolean
  execution?: boolean
  executorInfo?: boolean
  site?: boolean
  integration?: boolean
  retention?: boolean
  capacity?: boolean
  deliveryDraft?: boolean
  read: boolean
  suggest?: boolean
  policy?: boolean
  plan: boolean
  run: boolean
  review: boolean
  artifactRead?: boolean
  reportRecovery?: boolean
  reportPolicy?: boolean
  complete?: boolean
  knowledge?: boolean
  library?: boolean
  notebook?: boolean
  feedback?: boolean
  localCheck?: boolean
  assignment?: boolean
  peerCheck?: boolean
  prepare?: boolean
  executor?: 'codex' | 'claude' | 'native'
  attached: boolean
  textQueue: boolean
}
export interface TeamRoot extends RootAddress {
  deviceId: string
  workspacePath: string
}
export interface TeamReply {
  worktrees?: TeamSiteOption[]
  candidate?: TeamIntegrationCandidate
  retention?: TeamIntegrationRetention
  capacity?: TeamCapacityView
  library?: TeamLibraryPage
  feedback?: TeamFeedbackView
  feedbackReviewerRequired?: boolean
  capacityUnavailable?: boolean
  budgetExhausted?: boolean
  deliveryDraft?: { title: string; body: string; repository: string; deliveryId: string }
  draftUnavailable?: boolean
  history?: TeamIntegrationCandidate[]
  integrationBlocked?: boolean
  integrationStale?: boolean
  integrationUnavailable?: boolean
  integrationUncommitted?: boolean
  executor?: TeamExecutorView
  site?: TeamSiteView
  terminal?: { sessionId: string; testPort: number }
  siteBusy?: boolean
  siteChanged?: boolean
  siteHeld?: boolean
  siteUnavailable?: boolean
  localCheck?: {
    state: string
    actual: number | null
    starts: 0 | 1
    order: number[]
    available: number
  }
  assignment?: TeamAssignmentView
  peerCheck?: TeamPeerView
  nodes?: TeamGraph['nodes']
  graph?: TeamGraph
  graphs?: TeamGraph[]
  operation?: TeamOperation
  valid?: boolean
  outputs?: TeamOutput[]
  artifact?: TeamArtifact
  order?: string[]
  refused?: boolean
  planningRefusal?: 'duplicate' | 'limit'
  staleDraft?: boolean
  assignmentPending?: boolean
  expertUnavailable?: boolean
  completionBlocked?: boolean
  independentReviewRequired?: boolean
  executorChanged?: boolean
}

type Client = Pick<GatewayClient, 'request' | 'supportsExperimental'>
const reads = new Set([
  'team/project/listArchived',
  'team/project/overview',
  'team/run/read',
  'team/capacity/read',
  'team/integration/draft',
  'team/integration/read',
  'team/integration/preview',
  'team/executor/read',
  'team/site/read',
  'team/list',
  'team/read',
  'team/attempts',
  'team/operation/read',
  'team/knowledge/read',
  'team/library/read',
  'team/notebook/read',
  'team/feedback/read',
  'team/plan/validate',
  'team/result/read',
  'team/artifact/read',
])
const methods = {
  'team/capacity/read': 'capacity',
  'team/integration/draft': 'deliveryDraft',
  'team/integration/read': 'integration',
  'team/integration/preview': 'integration',
  'team/integration/check': 'integration',
  'team/integration/feedback': 'integration',
  'team/integration/accept': 'integration',
  'team/integration/retain': 'retention',
  'team/executor/read': 'executorInfo',
  'team/list': 'read',
  'team/local-check': 'localCheck',
  'team/assignment': 'assignment',
  'team/peer-check': 'peerCheck',
  'team/knowledge/read': 'knowledge',
  'team/library/read': 'library',
  'team/notebook/read': 'notebook',
  'team/notebook/update': 'notebook',
  'team/library/save': 'library',
  'team/feedback/read': 'feedback',
  'team/feedback/assign': 'feedback',
  'team/feedback/review': 'feedback',
  'team/knowledge/set': 'knowledge',
  'team/site/read': 'site',
  'team/site/take': 'site',
  'team/site/return': 'site',
  'team/read': 'read',
  'team/attempts': 'read',
  'team/operation/read': 'read',
  'team/plan/validate': 'plan',
  'team/plan/suggest': 'suggest',
  'team/plan/save': 'plan',
  'team/start': 'run',
  'team/retry': 'run',
  'team/control': 'run',
  'team/result/read': 'review',
  'team/artifact/read': 'artifactRead',
  'team/review/record': 'review',
} as const
export type TeamMethod = keyof typeof methods
export function isTeamRead(method: string) {
  return reads.has(method)
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\p{Cc}]/u.test(value)
const isLabel = (value: unknown) => typeof value === 'string' && value.length <= 4096
function nodesValid(nodes: TeamGraph['nodes']): boolean {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 32) return false
  const seen = new Set(nodes.map(node => node?.nodeId))
  return (
    seen.size === nodes.length &&
    nodes.every(
      n =>
        isId(n?.nodeId) &&
        isId(n.sourceThreadId) &&
        (n.priority == null || ['low', 'normal', 'high'].includes(n.priority)) &&
        (n.expert == null ||
          (isId(n.expert.id) &&
            isId(n.expert.version) &&
            /^[0-9a-f]{64}$/.test(n.expert.definitionSha256))) &&
        isId(n.workId) &&
        (n.title == null || isLabel(n.title)) &&
        (n.scopeRef == null || isId(n.scopeRef)) &&
        Array.isArray(n.dependsOn) &&
        n.dependsOn.length <= nodes.length &&
        n.dependsOn.every((id: string) => seen.has(id) && id !== n.nodeId)
    )
  )
}

function matchesGraph(graph: TeamGraph, threadId: string, workId: string, graphId?: unknown) {
  return (
    isTeamGraph(graph) &&
    graph.threadId === threadId &&
    graph.workId === workId &&
    isId(graph.graphId) &&
    (graphId == null || graph.graphId === graphId) &&
    Number.isSafeInteger(graph.graphRevision) &&
    graph.graphRevision > 0 &&
    isLabel(graph.title) &&
    isId(graph.state) &&
    nodesValid(graph.nodes) &&
    (graph.resultId == null || isId(graph.resultId)) &&
    Array.isArray(graph.attempts) &&
    graph.attempts.every(
      a =>
        isId(a?.attemptId) &&
        validExecutionObservation(a) &&
        isId(a.state) &&
        Number.isSafeInteger(a.generation) &&
        a.generation > 0 &&
        graph.nodes.some(n => n.nodeId === a.nodeId)
    )
  )
}

export function attachedWorkClient(
  runtime: GatewayRuntimeCore,
  deviceId: string,
  workspacePath: string,
  threadId: string
) {
  const matches = [...runtime.tasks.values()].filter(
    task =>
      !task.ephemeral &&
      task.serverId === deviceId &&
      task.threadId === threadId &&
      sameWorkspacePath(task.workspacePath, workspacePath)
  )
  if (matches.length !== 1 || runtime.taskIndexReview.has(runtime.threadKey(deviceId, threadId)))
    return
  const client = runtime.clientByTask.get(matches[0].taskId)
  if (client && !runtime.appServerDisconnectedClients.has(client)) return client
}

function capabilities(client: Client, attached: boolean): TeamCapabilities {
  const has = (key: string) => client.supportsExperimental?.(key) === true
  const read = has('teamWorkReadV1')
  const codex = has('teamExecutorCodexV1'),
    claude = has('teamExecutorClaudeV1')
  if (codex && claude) throw Error('TEAM_AMBIGUOUS_EXECUTOR')
  const integration =
    attached &&
    read &&
    !codex &&
    !claude &&
    has('teamWorkIntegrationV1') &&
    has('teamWorkRunV1') &&
    has('teamWorkReviewV1')
  return {
    read,
    attached,
    capacity: attached && read && !codex && !claude && has('teamWorkCapacityV1'),
    events: attached && read && has('teamWorkEventsV1'),
    execution: read && has('teamWorkExecutionV1'),
    integration,
    retention: integration && has('teamWorkRetentionV1'),
    deliveryDraft: integration && has('teamWorkRetentionV1') && has('taskDeliveryV1'),
    executorInfo: attached && read && has('teamWorkExecutorV1'),
    site:
      attached &&
      read &&
      !codex &&
      !claude &&
      has('teamWorkSiteV1') &&
      has('teamWorkRunV1') &&
      has('teamWorkReviewV1'),
    suggest:
      read &&
      !codex &&
      !claude &&
      has('teamWorkPlanV1') &&
      has('teamWorkRunV1') &&
      has('teamWorkSuggestV1'),
    policy: read && has('teamWorkPlanV1') && has('teamWorkPolicyV1'),
    plan: read && has('teamWorkPlanV1'),
    run: read && has('teamWorkRunV1'),
    localCheck: read && has('teamWorkRunV1') && has('teamWorkLocalCheckV1'),
    assignment:
      attached &&
      read &&
      has('teamWorkRunV1') &&
      has('teamProjectLifecycleV1') &&
      has('teamWorkAssignmentV1'),
    peerCheck: attached && read && has('teamWorkRunV1') && has('teamWorkPeerCheckV1'),
    knowledge: read && has('teamWorkKnowledgeV1'),
    notebook:
      attached &&
      read &&
      !codex &&
      !claude &&
      has('teamWorkNotebookV1') &&
      has('teamWorkDeferredMembersV1') &&
      has('teamWorkLibraryV1') &&
      has('teamWorkKnowledgeV1') &&
      has('teamWorkReviewV1'),
    library:
      attached &&
      read &&
      !codex &&
      !claude &&
      has('teamWorkKnowledgeV1') &&
      has('teamWorkReviewV1') &&
      has('teamWorkLibraryV1'),
    feedback:
      attached &&
      read &&
      !codex &&
      !claude &&
      has('teamWorkPlanV1') &&
      has('teamWorkRunV1') &&
      has('teamWorkReviewV1') &&
      has('teamWorkPolicyV1') &&
      has('teamWorkFeedbackV1'),
    prepare: read && has('teamWorkPrepareV1') && has('teamWorkPlanV1') && has('teamWorkRunV1'),
    executor: codex ? 'codex' : claude ? 'claude' : 'native',
    review: read && has('teamWorkReviewV1'),
    artifactRead: read && has('teamArtifactReadV1'),
    reportPolicy:
      read &&
      !codex &&
      !claude &&
      has('teamWorkDeferredMembersV1') &&
      has('teamWorkReportRecoveryV1') &&
      has('teamWorkReportPolicyV1') &&
      has('teamWorkRunV1') &&
      has('teamWorkReviewV1'),
    reportRecovery:
      read &&
      !codex &&
      !claude &&
      has('teamWorkRunV1') &&
      has('teamWorkReviewV1') &&
      has('teamWorkReportRecoveryV1'),
    complete:
      attached &&
      read &&
      has('teamWorkRunV1') &&
      has('teamWorkReviewV1') &&
      has('teamWorkCompletionV1'),
    textQueue: has('continuousWorkReadV1') && has('continuousWorkTextQueueV1'),
  }
}

// Only the existing draft preparation is reachable here. A missing or
// uncertain publication receipt must never result in a new request.
async function prepareReviewedDraft(
  runtime: GatewayRuntimeCore,
  client: Client,
  root: TeamRoot,
  body: Record<string, unknown>,
  current: () => void,
  options?: { signal?: AbortSignal }
): Promise<TeamReply> {
  const { threadId, workId, deviceId, workspacePath } = root
  const { graphId, candidateId, graphRevision, token } = body
  if (
    Object.keys(body).length !== 4 ||
    !isId(graphId) ||
    typeof graphRevision !== 'number' ||
    !Number.isSafeInteger(graphRevision) ||
    graphRevision < 1 ||
    typeof candidateId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidateId) ||
    typeof token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(token)
  )
    throw Error('TEAM_INTEGRATION_INVALID')
  const task = [...runtime.tasks.values()].find(
    t =>
      !t.ephemeral &&
      t.threadId === threadId &&
      t.serverId === deviceId &&
      sameWorkspacePath(t.workspacePath, workspacePath) &&
      runtime.clientByTask.get(t.taskId) === client
  )
  if (!task) throw Error('TEAM_OWNER_CHANGED')
  const snapshot = async () => {
    current()
    const address = { threadId, workId, graphId }
    const reply = await client.request<TeamReply>('team/integration/read', address, options)
    current()
    if (
      !reply.graph ||
      !matchesGraph(reply.graph, threadId, workId, graphId) ||
      !validIntegrationResponse('team/integration/read', address, reply)
    )
      throw Error('TEAM_INTEGRATION_INVALID')
    const candidate = reply.history?.at(-1),
      retention = reply.retention
    if (
      reply.graph.graphRevision !== graphRevision ||
      candidate?.id !== candidateId ||
      retention?.state !== 'stored' ||
      retention.token !== token ||
      !retention.commit
    )
      return { reply }
    return { reply, retention, candidate }
  }
  const before = await snapshot()
  if (!before.retention) return { ...before.reply, draftUnavailable: true }
  const taskId = task.taskId,
    baseBranch = before.retention.base
  let result: unknown
  try {
    result = await requestTaskDelivery.call(
      runtime,
      {
        method: 'task/delivery/prepare',
        taskId,
        threadId,
        deviceId,
        baseBranch,
      },
      options
    )
  } catch {
    current()
  }
  const { reply, retention, candidate } = await snapshot()
  if (
    !retention ||
    !candidate ||
    retention.commit !== before.retention.commit ||
    retention.requestId !== before.retention.requestId ||
    candidate.approvalId !== before.candidate?.approvalId ||
    candidate.requestId !== before.candidate?.requestId ||
    !isTaskDeliveryResult(result) ||
    result.threadId !== threadId ||
    result.comparisonId != null ||
    result.request != null ||
    result.recipient.taskId !== taskId ||
    result.recipient.threadId !== threadId ||
    result.recipient.deviceId !== deviceId ||
    result.source.dirty ||
    result.status.sourceChanged ||
    result.source.branch !== retention.branch ||
    result.source.baseBranch !== baseBranch ||
    result.source.headCommit !== retention.commit ||
    result.source.baseCommit !== candidate.baseCommit ||
    !/^[a-f0-9]{64}$/.test(result.deliveryId) ||
    !/^[\w.-]+\/[\w.-]+$/.test(result.source.repository) ||
    result.draft.body.length > 32768 ||
    !result.draft.title.trim() ||
    result.draft.title.length > 240
  )
    return { ...reply, draftUnavailable: true }
  return {
    ...reply,
    deliveryDraft: {
      title: result.draft.title,
      body: result.draft.body,
      repository: result.source.repository,
      deliveryId: result.deliveryId,
    },
  }
}

/** Team reads never create or resume threads. Mutations stay on the exact attached owner. */
export async function requestTeamWork(
  runtime: GatewayRuntimeCore,
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal }
) {
  const deviceId = text(params.deviceId),
    threadId = text(params.threadId),
    workspacePath = text(params.workspacePath)
  const workId = text(params.workId),
    method = text(params.method),
    body = record(params.body)
  if (
    !deviceId ||
    !workspacePath ||
    !isId(threadId) ||
    !isId(workId) ||
    !method ||
    (method !== 'capabilities' && !Object.hasOwn(methods, method)) ||
    ['threadId', 'workId', 'deviceId', 'workspacePath', 'accountId'].some(key =>
      Object.hasOwn(body, key)
    )
  )
    throw new Error('TEAM_REQUEST_INVALID')
  const account = captureAccountContextRevision()
  const generation = runtime.workspaceScanGeneration
  const clientForOwner = () => attachedWorkClient(runtime, deviceId, workspacePath, threadId)
  const owner = clientForOwner()
  const current = () => {
    options?.signal?.throwIfAborted()
    if (
      runtime.disposed ||
      !account(deviceId) ||
      generation !== runtime.workspaceScanGeneration ||
      (owner && clientForOwner() !== owner) ||
      ![...runtime.tasks.values()].some(
        task =>
          !task.ephemeral &&
          task.serverId === deviceId &&
          task.threadId === threadId &&
          sameWorkspacePath(task.workspacePath, workspacePath)
      )
    )
      throw new Error('TEAM_OWNER_CHANGED')
  }
  current()
  const server = await runtime.serverForParams({ deviceId })
  current()
  if (server.id !== deviceId) throw new Error('TEAM_OWNER_CHANGED')
  const scope = hookTargetScope(server)
  const write = method !== 'capabilities' && !isTeamRead(method)
  if (write && (!owner || !isId(body.requestId))) throw new Error('TEAM_OWNER_UNAVAILABLE')
  const perform = async (client: Client) => {
    current()
    const granted = capabilities(client, !!owner)
    if (method === 'capabilities') return granted
    if (!granted[methods[method as TeamMethod]]) throw new Error('TEAM_UNSUPPORTED')
    const integration = method.startsWith('team/integration/')
    if (
      method === 'team/capacity/read' &&
      (owner !== client ||
        server.transport !== 'local' ||
        !isId(body.graphId) ||
        Object.keys(body).length !== 1)
    )
      throw Error('TEAM_CAPACITY_UNAVAILABLE')
    if (method === 'team/integration/draft') {
      if (server.transport !== 'local' || owner !== client) throw Error('TEAM_OWNER_UNAVAILABLE')
      return prepareReviewedDraft(
        runtime,
        client,
        { deviceId, workspacePath, threadId, workId },
        body,
        current,
        options
      )
    }
    const siteRequest = method.startsWith('team/site/')
    const siteAddress = { ...body, threadId, workId }
    if (method === 'team/artifact/read' && !validArtifactRequest(siteAddress))
      throw Error('TEAM_ARTIFACT_INVALID')
    if (method.startsWith('team/notebook/')) {
      if (
        owner !== client ||
        server.transport !== 'local' ||
        !workId.startsWith('team-project-') ||
        !(write ? isTeamNotebookUpdate(siteAddress) : isTeamNotebookRead(siteAddress))
      )
        throw Error('TEAM_NOTEBOOK_INVALID')
      try {
        const page = await client.request<unknown>(method, siteAddress, options)
        current()
        if (
          !isTeamNotebookPage(page) ||
          page.graphId !== body.graphId ||
          page.graphRevision !== body.graphRevision ||
          (page.requestId ?? null) !== (body.requestId ?? null) ||
          (write && page.revision <= Number(body.revision))
        )
          throw Error('TEAM_NOTEBOOK_UNVERIFIED')
        return { notebook: page }
      } catch (error) {
        if (error instanceof GatewayRpcError && error.code === -32602)
          return {
            notebookError:
              error.message === 'team_notebook_full'
                ? 'full'
                : error.message === 'team_notebook_invalid'
                  ? 'invalid'
                  : 'changed',
          }
        throw error
      }
    }
    const feedback = method.startsWith('team/feedback/')
    if (
      feedback &&
      (owner !== client ||
        server.transport !== 'local' ||
        !validFeedbackRequest(method, siteAddress))
    )
      throw Error('TEAM_FEEDBACK_INVALID')
    if (
      method.startsWith('team/library/') &&
      (owner !== client ||
        server.transport !== 'local' ||
        !validLibraryRequest(method, siteAddress))
    )
      throw Error('TEAM_LIBRARY_INVALID')
    if (
      method === 'team/assignment' &&
      (client !== owner || server.transport !== 'local' || !validAssignmentRequest(siteAddress))
    )
      throw Error('TEAM_ASSIGNMENT_INVALID')
    if (
      method === 'team/peer-check' &&
      (client !== owner || server.transport !== 'local' || !validPeerRequest(siteAddress))
    )
      throw Error('TEAM_PEER_CALL_INVALID')
    if (
      siteRequest &&
      (!owner ||
        client !== owner ||
        server.transport !== 'local' ||
        !validSiteRequest(siteAddress, write))
    )
      throw Error('TEAM_SITE_UNAVAILABLE')
    if (
      integration &&
      (!owner ||
        owner !== client ||
        server.transport !== 'local' ||
        !validIntegrationRequest(method, siteAddress))
    )
      throw Error('TEAM_INTEGRATION_INVALID')
    const launches =
      method === 'team/start' ||
      method === 'team/retry' ||
      (method === 'team/control' && body.action === 'resume')
    if (
      Array.isArray(body.nodes) &&
      body.nodes.some(n => n?.expert != null || n?.priority != null) &&
      (!granted.policy ||
        (granted.executor !== 'native' && body.nodes.some(n => n?.expert != null)))
    )
      return { refused: true }
    if (
      method === 'team/review/record' &&
      body.action === 'approve_and_complete' &&
      !granted.complete
    )
      return { refused: true }
    if (
      launches &&
      granted.executorInfo &&
      (typeof body.executorToken !== 'string' || !/^[a-f0-9]{64}$/.test(body.executorToken))
    )
      return { refused: true, executorChanged: true }
    if (body.executorToken != null && (!launches || !granted.executorInfo)) return { refused: true }
    if (
      'strict' in body &&
      (!launches ||
        !granted.reportPolicy ||
        typeof body.strict !== 'boolean' ||
        !workId.startsWith('team-project-'))
    )
      return { refused: true }
    if (
      'reportBasis' in body &&
      (method !== 'team/control' ||
        body.action !== 'pause' ||
        !granted.reportPolicy ||
        typeof body.reportBasis !== 'string' ||
        !/^[0-9a-f]{64}$/.test(body.reportBasis))
    )
      return { refused: true }
    if ('reportRecovery' in body) throw Error('TEAM_REQUEST_INVALID')
    if (launches && (params.approvedExecutor ?? 'native') !== granted.executor)
      return { refused: true }
    if (
      Array.isArray(body.nodes) &&
      body.nodes.some(node => node?.scopeRef === 'prepare') &&
      !granted.prepare
    )
      return { refused: true }
    let reply: TeamReply & { session_id?: string; testPort?: number }
    try {
      const params =
        launches && granted.reportRecovery ? { ...siteAddress, reportRecovery: true } : siteAddress
      reply = await client.request<TeamReply>(method, params, options)
    } catch (error) {
      if (error instanceof GatewayRpcError && (error.code === -32601 || error.code === -32602)) {
        if (method === 'team/plan/suggest' && error.code === -32602) {
          current()
          if (error.message === 'suggestion_already_requested')
            return { refused: true, planningRefusal: 'duplicate' }
          if (error.message === 'team_suggestion_limit')
            return { refused: true, planningRefusal: 'limit' }
        }
        if (
          error.code === -32602 &&
          error.message === 'team_assignment_pending' &&
          method === 'team/plan/save' &&
          workId.startsWith('team-project-') &&
          isId(body.graphId)
        ) {
          current()
          return { refused: true, assignmentPending: true }
        }
        if (error.message === 'team_integration_stale')
          return { refused: true, integrationStale: true }
        if (error.message === 'team_integration_blocked')
          return { refused: true, integrationBlocked: true }
        if (error.message === 'team_integration_uncommitted')
          return { refused: true, integrationUncommitted: true }
        if (error.message === 'team_integration_unavailable')
          return { refused: true, integrationUnavailable: true }
        if (error.message === 'team_site_changed') return { refused: true, siteChanged: true }
        if (error.message === 'team_site_busy') return { refused: true, siteBusy: true }
        if (error.message === 'team_site_held') return { refused: true, siteHeld: true }
        if (error.message === 'team_site_unavailable')
          return { refused: true, siteUnavailable: true }
        if (
          error.message === 'stale_draft' ||
          (error.message === 'stale_revision' && method === 'team/plan/save')
        )
          return { refused: true, staleDraft: true }
        if (error.message === 'team_expert_unavailable')
          return { refused: true, expertUnavailable: true }
        if (error.message === 'team_independent_review_required')
          return { refused: true, independentReviewRequired: true }
        if (error.message === 'feedback_reviewer_required')
          return { refused: true, feedbackReviewerRequired: true }
        if (error.message === 'team_budget_exhausted')
          return { refused: true, budgetExhausted: true }
        if (
          ['team_capacity_invalid', 'team_capacity_changed', 'team_capacity_unavailable'].includes(
            error.message
          )
        )
          return { refused: true, capacityUnavailable: true }
        if (error.message === 'team_executor_changed')
          return { refused: true, executorChanged: true }
        if (error.message === 'team_completion_blocked')
          return { refused: true, completionBlocked: true }
        return { refused: true }
      }
      throw error
    }
    current()
    if (method === 'team/plan/suggest') {
      if (!validTeamSuggestion(body.nodes, reply)) throw Error('TEAM_SUGGESTION_INVALID')
      return reply
    }
    if (method === 'team/assignment') {
      if (
        !reply ||
        Object.keys(reply).length !== 1 ||
        !validAssignmentView(siteAddress, reply.assignment)
      )
        throw Error('TEAM_ASSIGNMENT_RECEIPT_INVALID')
      return { assignment: reply.assignment }
    }
    if (reply?.assignment) throw Error('TEAM_ASSIGNMENT_RECEIPT_INVALID')
    if (method === 'team/peer-check') {
      if (!reply || Object.keys(reply).length !== 1 || !validPeerView(siteAddress, reply.peerCheck))
        throw Error('TEAM_PEER_RECEIPT_INVALID')
      return { peerCheck: reply.peerCheck }
    }
    if (reply?.peerCheck) throw Error('TEAM_PEER_RECEIPT_INVALID')
    if (method === 'team/local-check') {
      const value = reply?.localCheck
      if (
        !value ||
        !['reserved', 'claimed', 'permitted', 'stopping', 'reported', 'released'].includes(
          value.state
        ) ||
        ![0, 1].includes(value.starts) ||
        !Number.isSafeInteger(value.available) ||
        value.available < 0 ||
        (value.state === 'released'
          ? value.actual == null ||
            !Number.isSafeInteger(value.actual) ||
            value.actual < 0 ||
            value.actual > 160
          : value.actual !== null) ||
        !Array.isArray(value.order) ||
        value.order.length > 32 ||
        new Set(value.order).size !== value.order.length ||
        value.order.some(
          index => !Number.isInteger(index) || index < 0 || index >= value.order.length
        )
      )
        throw Error('TEAM_CHECK_INVALID')
      return { localCheck: value }
    }
    const valid = (graph: TeamGraph) =>
      matchesGraph(
        graph,
        threadId,
        workId,
        method === 'team/feedback/assign' ? undefined : body.graphId
      ) &&
      (graph.strict === undefined || (granted.reportPolicy && graph.strict === true)) &&
      (graph.stopRequested === undefined ||
        (granted.reportRecovery === true &&
          graph.stopRequested === true &&
          ['stopped', 'needs_reconciliation'].includes(graph.state))) &&
      (granted.reportRecovery || graph.attempts.every(row => row.reportFailure === undefined)) &&
      (granted.execution ||
        graph.attempts.every(row => row.execution === undefined && row.uncertainty === undefined))
    const operation = reply?.operation
    if (
      ((method === 'team/control' && body.action === 'stop') ||
        (method === 'team/knowledge/set' && body.action === 'revoke')) &&
      operation &&
      isTeamOperation(operation) &&
      operation.graphId === body.graphId &&
      operation.requestId === body.requestId &&
      operation.method === method &&
      operation.state === 'accepted' &&
      Object.keys(reply).length === 1
    )
      return { operation }
    if (
      operation != null &&
      (!isTeamOperation(operation) ||
        !isId(operation.graphId) ||
        !isId(operation.requestId) ||
        !isId(operation.method) ||
        !isId(operation.state) ||
        (reply.graph && operation.graphId !== reply.graph.graphId) ||
        (body.requestId &&
          (operation.requestId !== body.requestId ||
            operation.method !== (method === 'team/operation/read' ? body.method : method))))
    )
      throw new Error('TEAM_OPERATION_MISMATCH')
    if (
      method === 'team/list'
        ? !Array.isArray(reply?.graphs) ||
          !reply.graphs.every(valid) ||
          new Set(reply.graphs.map(g => g.graphId)).size !== reply.graphs.length
        : method === 'team/plan/validate'
          ? reply?.valid !== true || !Array.isArray(reply.order) || !reply.order.every(isId)
          : method === 'team/operation/read'
            ? !reply || typeof reply !== 'object'
            : !reply?.graph || !valid(reply.graph) || (write && !operation)
    )
      throw new Error('TEAM_REPLY_INVALID')
    if (method === 'team/artifact/read') {
      if (
        !client.supportsExperimental?.('teamArtifactReadV1') ||
        !client.supportsExperimental?.('teamWorkReadV1') ||
        !validArtifactResponse(siteAddress, reply, bytes => bytesToHex(sha256(bytes)))
      )
        throw Error('TEAM_ARTIFACT_INVALID')
      return { graph: reply.graph, artifact: reply.artifact }
    }
    if (reply.artifact !== undefined) throw Error('TEAM_ARTIFACT_INVALID')
    if (integration) {
      if (
        (reply.retention && !granted.retention) ||
        !validIntegrationResponse(method, siteAddress, reply)
      )
        throw Error('TEAM_INTEGRATION_INVALID')
    } else if (reply.worktrees || reply.candidate || reply.history || reply.retention)
      throw Error('TEAM_INTEGRATION_INVALID')
    if (
      method === 'team/capacity/read'
        ? !validTeamCapacity(reply.graph, reply.capacity)
        : !!reply.capacity
    )
      throw Error('TEAM_CAPACITY_INVALID')
    if (
      method === 'team/library/read'
        ? !validLibraryResponse(siteAddress, reply.graph, reply.library)
        : !!reply.library
    )
      throw Error('TEAM_LIBRARY_INVALID')
    if (
      feedback
        ? !validFeedbackResponse(method, siteAddress, reply.graph, reply.feedback)
        : !!reply.feedback
    )
      throw Error('TEAM_FEEDBACK_INVALID')
    if (method === 'team/executor/read') {
      if (
        !reply.graph ||
        !validExecutorPreview(reply.graph, reply.executor) ||
        (reply.executor.status === 'configured' && reply.executor.program !== granted.executor)
      )
        throw Error('TEAM_EXECUTOR_PREVIEW_INVALID')
    } else if (reply.executor) throw Error('TEAM_EXECUTOR_PREVIEW_INVALID')
    if (
      method === 'team/site/read' &&
      (!reply.graph || !validSiteResponse(siteAddress, reply.graph, reply.site))
    )
      throw Error('TEAM_SITE_INVALID')
    if ((reply.site && method !== 'team/site/read') || reply.terminal)
      throw Error('TEAM_SITE_INVALID')
    if (reply.session_id !== undefined || reply.testPort !== undefined) {
      if (
        method !== 'team/site/take' ||
        !owner ||
        client !== owner ||
        !validTerminalClaim(siteAddress, reply) ||
        typeof reply.testPort !== 'number'
      )
        throw Error('TEAM_SITE_INVALID')
      const next = await runtime.serverForParams({ deviceId })
      current()
      if (next.id !== deviceId || hookTargetScope(next) !== scope) throw Error('TEAM_OWNER_CHANGED')
      const terminal = runtime.remoteSessions.registerStartedTerminal(
        server,
        owner,
        reply,
        workspacePath
      )
      return {
        graph: reply.graph,
        operation,
        terminal: { sessionId: terminal.session_id, testPort: reply.testPort },
      }
    }
    if (reply.outputs != null) {
      const graph = reply.graph
      if (
        (method !== 'team/result/read' && method !== 'team/knowledge/read') ||
        !graph?.resultId ||
        !['completed', 'waiting_review'].includes(graph.state) ||
        !Array.isArray(reply.outputs) ||
        reply.outputs.length > graph.nodes.length ||
        new Set(reply.outputs.map(row => row.nodeId)).size !== reply.outputs.length ||
        reply.outputs.some(row => {
          const attempts = graph.attempts.filter(attempt => attempt.nodeId === row.nodeId)
          return (
            !isTeamOutput(row) ||
            typeof row.text !== 'string' ||
            !row.text.trim() ||
            new TextEncoder().encode(row.text).byteLength > TEAM_OUTPUT_MAX_BYTES ||
            !attempts.some(
              attempt =>
                attempt.attemptId === row.attemptId &&
                ['reported', 'verified'].includes(attempt.state) &&
                attempts.every(other => other === attempt || other.generation < attempt.generation)
            )
          )
        })
      )
        throw Error('TEAM_OUTPUT_INVALID')
    }
    return reply
  }
  const value = owner
    ? await perform(owner)
    : await runtime.withWorkspaceReadClient(server, perform, workspacePath)
  const next = await runtime.serverForParams({ deviceId })
  current()
  if (next.id !== deviceId || hookTargetScope(next) !== scope) throw new Error('TEAM_OWNER_CHANGED')
  return value
}
