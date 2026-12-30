import { hasActiveRuntimeTaskObservation } from '@/features/workbench/runtimeTaskLifecycle/workListProjection'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import type { RuntimeTaskAddress } from '@/types/api'
import type { TeamCheckStatus, ThreadExpertResult } from '../../../../../shared/generated/contracts'
import { requestTaskExpert } from '../../gatewayTaskExpert'
import type { GatewayServer } from '../../gatewayRpc'
import { isChannelTurnBusy, isRuntimeInputRejected } from '../../rpcOutcome'
import type { GatewayRuntimeCore } from './core'
import { runtimeTaskId, text } from './contracts'
import { attachedWorkClient, type TeamGraph, type TeamNode, type TeamRoot } from './teamWork'

export type ReceiptState = 'ready' | 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown'
export type MemberState = ReceiptState | 'blocked' | 'busy' | 'unavailable' | 'expert'
export interface MemberTurn {
  interaction?: 'approval' | 'question'
  verification?: {
    status: TeamCheckStatus
    file?: string
    command?: string
    digest?: string
    exitCode?: number
  }
  address?: RuntimeTaskAddress & { threadId: string }
  nodeId: string
  state: MemberState
  turnId?: string
}

export interface RunContext {
  runtime: GatewayRuntimeCore
  server: GatewayServer
  root: TeamRoot
  graphId: string
  check: () => Promise<void>
  signal?: AbortSignal
  ensureRoot?: (signal?: AbortSignal) => Promise<void>
  resolve?: (node: TeamNode, create: boolean, signal?: AbortSignal) => Promise<string | undefined>
}

export function reserveMember(nodeId: string, title: string, dependsOn: string[] = []): TeamNode {
  const slot = 'slot-' + nodeId
  return { nodeId, sourceThreadId: slot, workId: slot, scopeRef: 'prepare', title, dependsOn }
}

export function reservedMember(node: TeamNode) {
  return (
    node.scopeRef === 'prepare' &&
    node.workId === 'slot-' + node.nodeId &&
    node.sourceThreadId === node.workId
  )
}

export function memberAddress(ctx: RunContext, threadId: string) {
  return {
    deviceId: ctx.root.deviceId,
    workspacePath: ctx.root.workspacePath,
    threadId,
    taskId: runtimeTaskId(ctx.server, threadId),
  }
}

// A member is an original resident conversation, never a client alias or the root.
function memberOwner(ctx: RunContext, threadId: string) {
  const { runtime } = ctx
  ctx.signal?.throwIfAborted()
  const address = memberAddress(ctx, threadId)
  const { deviceId, workspacePath, taskId } = address
  const task = runtime.tasks.get(taskId)
  const client = attachedWorkClient(runtime, deviceId, workspacePath, threadId)
  if (
    runtime.disposed ||
    !client ||
    !client.supportsExperimental?.('turnReceiptsV1') ||
    !client.supportsExperimental('teamWorkCreateV1') ||
    !task ||
    task.scheduled ||
    task.ephemeral ||
    task.threadId !== threadId ||
    task.serverId !== deviceId ||
    runtime.threadByTask.get(taskId) !== threadId ||
    !sameWorkspacePath(task.workspacePath, workspacePath)
  )
    throw Error('TEAM_OWNER_CHANGED')
  return { task, client, address }
}

function identity(ctx: RunContext, node?: TeamNode) {
  const threadId = node?.sourceThreadId ?? ctx.root.threadId
  // The native receipt lookup is scoped to one original thread. Retain the
  // old root identity only for observing pre-multi-session submissions.
  const clientMessageId = node
    ? 'project-member-' + ctx.graphId + '-' + threadId
    : 'project-run-' + ctx.graphId
  const key =
    (node ? 'kcoder.project-member.v1:' : 'kcoder.project-submission.v1:') +
    threadId +
    ':' +
    ctx.graphId
  return { threadId, clientMessageId, key }
}

export async function observeMember(ctx: RunContext, node?: TeamNode): Promise<MemberTurn> {
  const member =
    node && ctx.resolve ? await ctx.resolve(node, false, ctx.signal) : node?.sourceThreadId
  if (node && !member) {
    if (!reservedMember(node)) throw Error('TEAM_OWNER_CHANGED')
    return { nodeId: node.nodeId, state: 'ready' }
  }
  const { threadId, clientMessageId, key } = identity(
    ctx,
    node && member ? { ...node, sourceThreadId: member } : undefined
  )
  const { client, address } = memberOwner(ctx, threadId)
  const { receipt } = await client.request<{
    receipt: { threadId: string; turnId: string; status: ReceiptState } | null
  }>('turn/receipt/read', { threadId, clientMessageId }, { signal: ctx.signal })
  if (memberOwner(ctx, threadId).client !== client) throw Error('TEAM_OWNER_CHANGED')
  const base = { address, nodeId: node?.nodeId ?? '' }
  const storage = node ? localStorage : sessionStorage
  // A marker blocks a missing receipt, but never proves acceptance or success.
  if (receipt === null) return { ...base, state: storage.getItem(key) ? 'unknown' : 'ready' }
  if (
    receipt?.threadId !== threadId ||
    !text(receipt.turnId) ||
    !['running', 'completed', 'failed', 'interrupted', 'unknown'].includes(receipt.status)
  )
    throw Error('TEAM_RECEIPT_INVALID')
  return { ...base, state: receipt.status, turnId: receipt.turnId }
}

function idle(ctx: RunContext, threadId: string) {
  const { task, client, address } = memberOwner(ctx, threadId)
  const { runtime } = ctx
  const { taskId } = address
  return hasActiveRuntimeTaskObservation(task) ||
    runtime.activeTurnByTask.has(taskId) ||
    runtime.pendingTurnStartByTask.has(taskId) ||
    runtime.pendingTaskInputs.get(taskId)?.size ||
    runtime.disconnectRecoveryByTask.has(taskId)
    ? undefined
    : client
}

async function applyExpert(ctx: RunContext, node: TeamNode) {
  const ref = node.expert
  if (!ref) return
  const address = memberAddress(ctx, node.sourceThreadId)
  const options = { signal: ctx.signal }
  const read = (await requestTaskExpert.call(ctx.runtime, address, options)) as ThreadExpertResult
  await ctx.check()
  const matches = (value: ThreadExpertResult) => {
    const actual = value.expert?.definition
    return (
      actual?.id === ref.id &&
      actual.version === ref.version &&
      actual.definitionSha256 === ref.definitionSha256
    )
  }
  if (matches(read)) return
  // Never overwrite a user's existing selection on an unrelated revision.
  if (read.expert || !idle(ctx, node.sourceThreadId)) throw Error('TEAM_EXPERT_CHANGED')
  const changed = (await requestTaskExpert.call(
    ctx.runtime,
    {
      ...address,
      change: { expectedRevision: read.revision, expert: ref },
    },
    options
  )) as ThreadExpertResult
  if (!matches(changed)) throw Error('TEAM_EXPERT_CHANGED')
}

export type MemberRoster = {
  ownThreadId: string
  upstream: ReadonlyMap<string, string>
  peers: { nodeId: string; threadId: string; running: boolean }[]
}

// Only the live scheduler may fill conversation IDs. Project text stays in the
// user message, never in system instructions or tool arguments by interpolation.
export function memberPrompt(
  graph: TeamGraph,
  node: TeamNode,
  english: boolean,
  roster?: MemberRoster
) {
  const label = (en: string, zh: string) => (english ? en : zh)
  const byId = new Map(graph.nodes.map(n => [n.nodeId, n]))
  const taskNumber = (n: TeamNode) =>
    String(graph.nodes.findIndex(item => item.nodeId === n.nodeId) + 1).padStart(2, '0')
  const reference = (id: string, thread?: string) => {
    const other = byId.get(id)
    if (
      !other ||
      !other.title ||
      other === node ||
      (roster && (!thread || thread === roster.ownThreadId))
    )
      throw Error('TEAM_GRAPH_INVALID')
    const address =
      thread ??
      (reservedMember(other)
        ? label('assigned on dispatch', '派发时填入会话 ID')
        : other.sourceThreadId)
    return '– ' + taskNumber(other) + ' · ' + other.title + ' (' + address + ')'
  }
  const upstream = node.dependsOn.map(id => reference(id, roster?.upstream.get(id)))
  const peers =
    roster?.peers.map(
      peer =>
        reference(peer.nodeId, peer.threadId) +
        ' · ' +
        (peer.running ? label('Already running', '已在执行') : label('Same batch', '同批派发'))
    ) ?? []
  const downstream = graph.nodes.filter(n => n.dependsOn.includes(node.nodeId)).map(taskNumber)
  return [
    label('Project · ', '项目 · ') + graph.title,
    label('Member · ', '成员 · ') + taskNumber(node) + ' / ' + graph.nodes.length,
    label('Your thread ID · ', '本会话 ID · ') +
      (roster?.ownThreadId ??
        (reservedMember(node) ? label('assigned on dispatch', '派发时填入') : node.sourceThreadId)),
    label('Your assignment · ', '本会话任务 · ') + node.title,
    ...(node.expert
      ? [label('Expert · ', '专家 · ') + node.expert.id + ' @ ' + node.expert.version]
      : []),
    ...(node.priority ? [label('Priority · ', '优先级 · ') + node.priority] : []),
    ...(upstream.length
      ? [
          '',
          label(
            'Direct inputs · verify the actual output before relying on it',
            '前置任务 · 先核对实际成果，再使用'
          ),
          ...upstream,
        ]
      : []),
    ...(peers.length
      ? [
          '',
          label(
            'Parallel peers · scope and thread ID at dispatch',
            '并行协作 · 派发时的分工与会话 ID'
          ),
          ...peers,
          label(
            'Coordinate overlapping changes directly if needed. Leave each peer’s assignment to them.',
            '各自完成分工。修改范围重叠时，自主联系对方协商。'
          ),
        ]
      : []),
    ...(downstream.length
      ? [
          '',
          label('Handoff for tasks · ', '交付给后续任务 · ') + downstream.join(', '),
          label(
            'Leave usable outputs and indicate their locations, interface and checks.',
            '请留下可用成果，说明位置、接口约定和验证结果。'
          ),
        ]
      : []),
    '',
    label(
      'Deliver your assigned result with checks and any unresolved limitations.',
      '请交付本项任务的实际成果，说明核验结果和未解决的问题。'
    ),
  ].join('\n')
}

export async function prepareMember(
  ctx: RunContext,
  graph: TeamGraph,
  node: TeamNode
): Promise<MemberTurn> {
  await ctx.check()
  const bound = ctx.resolve ? await ctx.resolve(node, true, ctx.signal) : node.sourceThreadId
  if (!bound || bound === graph.threadId || (reservedMember(node) && bound === node.sourceThreadId))
    throw Error('TEAM_MEMBER_MISSING')
  const current = await observeMember(
    { ...ctx, resolve: undefined },
    { ...node, sourceThreadId: bound }
  )
  if (current.state !== 'ready') return current
  return idle(ctx, bound) ? current : { ...current, state: 'busy' }
}

export async function sendMember(
  ctx: RunContext,
  graph: TeamGraph,
  node: TeamNode,
  english: boolean,
  roster: MemberRoster
): Promise<MemberTurn> {
  await ctx.check()
  const actual = { ...node, sourceThreadId: roster.ownThreadId }
  const { threadId, clientMessageId, key } = identity(ctx, actual)
  const current = await observeMember({ ...ctx, resolve: undefined }, actual)
  if (!current.address) throw Error('TEAM_MEMBER_MISSING')
  if (current.state !== 'ready') return current
  const client = idle(ctx, threadId)
  if (!client) return { ...current, state: 'busy' }
  if (node.expert) {
    try {
      await applyExpert(ctx, actual)
    } catch {
      return { ...current, state: 'expert' }
    }
  }
  await ctx.check()
  if (idle(ctx, threadId) !== client) return { ...current, state: 'busy' }
  const message = memberPrompt(graph, node, english, roster)
  localStorage.setItem(key, '1')
  try {
    const response = await ctx.runtime.sendTask(
      { address: current.address, clientMessageId, message },
      ctx.server,
      false,
      client
    )
    if (response?.accepted === false) {
      localStorage.removeItem(key)
      return { ...current, state: 'busy' }
    }
    const turnId = 'turnId' in response ? text(response.turnId) : null
    if (
      !response.accepted ||
      response.taskId !== current.address.taskId ||
      response.deviceId !== ctx.server.id ||
      !turnId
    )
      return { ...current, state: 'unknown' }
    return { ...current, state: 'running', turnId }
  } catch (error) {
    if (isChannelTurnBusy(error) || isRuntimeInputRejected(error)) {
      localStorage.removeItem(key)
      return { ...current, state: 'unavailable' }
    }
    return { ...current, state: 'unknown' }
  }
}
