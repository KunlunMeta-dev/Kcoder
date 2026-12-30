// The renderer never owns dispatch on a negotiated host. A missing or
// malformed response cannot authorize a second send via the legacy lane.
import {
  isTeamWorkspaceStatus,
  isTeamWorkspaceRule,
  isTeamWorkspaceLayout,
} from '../../../../../shared/generated/contractGuards.mjs'
import type { TeamWorkspaceLayout } from '../../../../../shared/generated/contracts'
import { memberAddress, type MemberState, type RunContext } from './teamWorkspaceMembers'
import { attachedWorkClient, type TeamGraph } from './teamWork'
import type { ProjectTurn } from './teamProjectExecution'

const states = new Set([
  'ready',
  'running',
  'unknown',
  'blocked',
  'paused',
  'completed',
  'stopping',
  'stopped',
])
const phases = new Set([
  'ready',
  'running',
  'completed',
  'failed',
  'unknown',
  'interrupted',
  'blocked',
  'busy',
  'expert',
  'unavailable',
])

export const workspaceCommit = (value?: string | null) =>
  !!value && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)

export function workspaceDirectory(value: string) {
  return (
    new TextEncoder().encode(value).length <= 1024 &&
    !/[:\\\p{Cc}]/u.test(value) &&
    value
      .split('/')
      .every(
        part =>
          part.length > 0 &&
          part.trim() === part &&
          !part.endsWith('.') &&
          part.toLowerCase() !== '.git'
      )
  )
}

export function validWorkspaceLayout(
  layout: unknown,
  graph: TeamGraph
): layout is TeamWorkspaceLayout {
  return (
    isTeamWorkspaceLayout(layout) &&
    graph.nodes.length > 0 &&
    layout.members.length === graph.nodes.length &&
    (layout.mode === 'protected'
      ? layout.baseCommit == null
      : workspaceCommit(layout.baseCommit)) &&
    layout.members.every(
      (row, index) =>
        row.nodeId === graph.nodes[index].nodeId &&
        (row.directory == null ||
          (layout.mode === 'protected' && workspaceDirectory(row.directory)))
    )
  )
}

// A write receipt must preserve exactly the reviewed scope, including an
// explicitly shared workspace. Null and absent optionals are wire equivalents.
function layoutIdentity(layout?: TeamWorkspaceLayout | null) {
  return !layout
    ? null
    : JSON.stringify([
        layout.mode,
        layout.baseCommit ?? null,
        layout.members.map(m => [m.nodeId, m.readOnly, m.directory ?? null]),
      ])
}

// Cancellation only needs the verified original controller and run. A
// damaged member can prevent a full graph read, but cannot be allowed to
// keep all of its siblings running. Never launch or resume on this path.
export async function stopHostedExecution(
  ctx: RunContext,
  graphRevision: number,
  params: Record<string, unknown>
): Promise<ProjectTurn> {
  const { root, runtime, graphId } = ctx
  const { runId, requestId } = params
  if (
    params.action !== 'stopExecution' ||
    params.confirmed !== true ||
    typeof runId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,96}$/.test(runId) ||
    typeof requestId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,96}$/.test(requestId) ||
    params.layout != null ||
    params.verification != null
  )
    throw Error('TEAM_CONFIRMATION_REQUIRED')
  const owner = () => attachedWorkClient(runtime, root.deviceId, root.workspacePath, root.threadId)
  const client = owner()
  if (!client?.supportsExperimental?.('teamRunV2')) throw Error('TEAM_PROJECT_UNSUPPORTED')
  const base = { threadId: root.threadId, workId: root.workId, graphId }
  const observe = async (stop: boolean) => {
    await ctx.check()
    if (client !== owner()) throw Error('TEAM_OWNER_CHANGED')
    const result = await client.request<unknown>(
      stop ? 'team/run/control' : 'team/run/read',
      stop ? { ...base, graphRevision, runId, requestId, action: 'stop', confirmed: true } : base,
      { signal: ctx.signal }
    )
    await ctx.check()
    if (client !== owner()) throw Error('TEAM_OWNER_CHANGED')
    if (!isTeamWorkspaceStatus(result) || !states.has(result.state))
      throw Error('TEAM_RECEIPT_INVALID')
    if (
      result.runId !== runId ||
      result.graphId !== graphId ||
      result.graphRevision !== graphRevision
    )
      throw Error('TEAM_PROJECT_CHANGED')
    return result
  }
  const previous = await observe(false)
  const terminal = ['stopped', 'completed', 'blocked']
  const value =
    terminal.includes(previous.state) || (previous.state === 'stopping' && !previous.canStop)
      ? previous
      : await observe(true)
  if ((!terminal.includes(value.state) && value.state !== 'stopping') || value.scheduled)
    throw Error('TEAM_RECEIPT_INVALID')
  return {
    hosted: true,
    runId,
    state: value.state as ProjectTurn['state'],
    scheduled: false,
    canStop: value.canStop,
    canStart: false,
    members: [],
  }
}

export async function hostedExecution(
  ctx: RunContext,
  graph: TeamGraph,
  params: Record<string, unknown>,
  prior: ProjectTurn | undefined
): Promise<ProjectTurn | undefined> {
  if (params.action === 'stopExecution')
    return stopHostedExecution(ctx, graph.graphRevision, params)
  const { root, runtime, graphId } = ctx
  const client = attachedWorkClient(runtime, root.deviceId, root.workspacePath, root.threadId)
  if (!client?.supportsExperimental?.('teamRunV2')) throw Error('TEAM_PROJECT_UNSUPPORTED')
  const verificationSupported = client.supportsExperimental?.('teamRunVerificationV1') === true
  const revisionSupported = client.supportsExperimental?.('teamRunRevisionV1') === true
  const layoutSupported = client.supportsExperimental?.('teamWorkspaceLayoutV1') === true
  const proposal = params.layout
  if (
    proposal != null &&
    (!layoutSupported ||
      params.action !== 'execute' ||
      (params.runId && (!revisionSupported || !params.expectedRunRevision)) ||
      !validWorkspaceLayout(proposal, graph))
  )
    throw Error('TEAM_LAYOUT_INVALID')
  // The read and ownership checks may outlive the originating form.
  const layout = proposal == null ? undefined : structuredClone(proposal)
  const requestedLayout = layoutIdentity(layout)
  const rules = params.verification
  if (
    rules != null &&
    (!verificationSupported ||
      params.action !== 'execute' ||
      params.runId ||
      !Array.isArray(rules) ||
      !rules.length ||
      rules.length > graph.nodes.length ||
      rules.some(
        rule =>
          !isTeamWorkspaceRule(rule) ||
          !graph.nodes.some(n => n.nodeId === rule.nodeId) ||
          (!rule.file && !rule.command)
      ) ||
      new Set(rules.map(rule => rule.nodeId)).size !== rules.length)
  ) {
    throw Error('TEAM_VERIFICATION_INVALID')
  }
  if (
    layout &&
    Array.isArray(rules) &&
    rules.some(
      rule => rule.command && layout.members.some(m => m.nodeId === rule.nodeId && m.readOnly)
    )
  )
    throw Error('TEAM_LAYOUT_INVALID')
  const { threadId, workId } = root
  const base = { threadId, workId, graphId }
  const query = async (method: string, payload: Record<string, unknown>) => {
    await ctx.check()
    if (client !== attachedWorkClient(runtime, root.deviceId, root.workspacePath, threadId))
      throw Error('TEAM_OWNER_CHANGED')
    const value = await client.request<unknown>(method, payload, { signal: ctx.signal })
    await ctx.check()
    if (
      client !== attachedWorkClient(runtime, root.deviceId, root.workspacePath, threadId) ||
      !isTeamWorkspaceStatus(value) ||
      value.graphId !== graphId ||
      value.graphRevision !== graph.graphRevision ||
      (revisionSupported && value.runId && !/^[0-9a-f]{64}$/.test(value.runRevision ?? '')) ||
      (!revisionSupported && value.runRevision != null) ||
      (value.layout != null &&
        (!layoutSupported || !value.runId || !validWorkspaceLayout(value.layout, graph))) ||
      !states.has(value.state) ||
      value.members.length !== graph.nodes.length ||
      value.members.some(
        (m, index) =>
          m.nodeId !== graph.nodes[index].nodeId ||
          !phases.has(m.state) ||
          (m.interaction != null &&
            (!revisionSupported ||
              m.state !== 'running' ||
              !m.turnId ||
              !['question', 'approval'].includes(m.interaction))) ||
          m.threadId === threadId ||
          (m.turnId && !m.threadId)
      ) ||
      new Set(value.members.flatMap(m => (m.threadId ? [m.threadId] : []))).size !==
        value.members.filter(m => m.threadId).length
    )
      throw Error('TEAM_RECEIPT_INVALID')
    return value
  }
  let value = await query('team/run/read', base)
  if (
    prior?.runId &&
    (value.runId !== prior.runId || layoutIdentity(value.layout) !== layoutIdentity(prior.layout))
  )
    throw Error('TEAM_PROJECT_CHANGED')
  if (!value.runId && !prior) return undefined
  if (params.action !== 'executionStatus') {
    if (
      params.confirmed !== true ||
      typeof params.requestId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(params.requestId)
    )
      throw Error('TEAM_CONFIRMATION_REQUIRED')
    const body = {
      ...base,
      graphRevision: graph.graphRevision,
      requestId: params.requestId,
      confirmed: true,
    }
    if (!value.runId) {
      if (
        params.runId ||
        params.action !== 'execute' ||
        !prior?.canStart ||
        prior.legacy ||
        ((rules != null || layout != null) && prior.members.some(m => !!m.turnId)) ||
        !value.canStart
      )
        throw Error('TEAM_PROJECT_CHANGED')
      value = await query('team/run/start', {
        ...body,
        english: params.english === true,
        strict: params.strict === true,
        ...(revisionSupported && { revisionGuard: true }),
        ...(rules != null && { verification: rules }),
        ...(layout != null && { layout }),
      })
      if (layoutIdentity(value.layout) !== requestedLayout) throw Error('TEAM_RECEIPT_INVALID')
      if (
        Array.isArray(rules) &&
        rules.some(rule => {
          const accepted = value.members.find(m => m.nodeId === rule.nodeId)?.verification
          return (
            !accepted ||
            (accepted.file ?? null) !== (rule.file ?? null) ||
            (accepted.command ?? null) !== (rule.command ?? null)
          )
        })
      )
        throw Error('TEAM_RECEIPT_INVALID')
    } else {
      const action =
        params.action === 'execute' ? 'resume' : params.action === 'pauseExecution' ? 'pause' : null
      if (!action || params.runId !== value.runId || (action === 'resume' && !value.canStart))
        throw Error('TEAM_PROJECT_CHANGED')
      if (revisionSupported && params.expectedRunRevision !== value.runRevision)
        throw Error('TEAM_PROJECT_CHANGED')
      if (layout) {
        const previous = value.layout
        if (
          !previous ||
          action !== 'resume' ||
          value.state !== 'paused' ||
          previous.mode !== layout.mode ||
          (previous.baseCommit ?? null) !== (layout.baseCommit ?? null) ||
          value.members.some((m, index) => {
            const before = previous.members[index],
              next = layout.members[index]
            const locked =
              m.threadId || m.turnId || m.verification || !['ready', 'blocked'].includes(m.state)
            return (
              locked &&
              (before.readOnly !== next.readOnly ||
                (before.directory ?? null) !== (next.directory ?? null))
            )
          })
        )
          throw Error('TEAM_LAYOUT_INVALID')
      }
      const priorLayout = layoutIdentity(layout ?? value.layout)
      const control =
        action === 'resume' && value.layout
          ? 'resume_scoped'
          : action === 'resume' &&
              verificationSupported &&
              value.members.some(m => !!m.verification)
            ? 'resume_verified'
            : action
      value = await query('team/run/control', {
        ...body,
        action: control,
        runId: value.runId,
        ...(revisionSupported && { expectedRunRevision: value.runRevision }),
        ...(layout && { layout }),
      })
      if (value.runId !== params.runId) throw Error('TEAM_PROJECT_CHANGED')
      if (layoutIdentity(value.layout) !== priorLayout) throw Error('TEAM_RECEIPT_INVALID')
    }
    if (!value.runId) throw Error('TEAM_RECEIPT_INVALID')
  }
  return {
    hosted: true,
    layoutSupported,
    revisionSupported,
    recoveryRequired: revisionSupported && value.recoveryRequired === true,
    runRevision: value.runRevision ?? undefined,
    layout: value.layout ?? undefined,
    verificationSupported,
    runId: value.runId ?? undefined,
    state: value.state as ProjectTurn['state'],
    scheduled: value.scheduled,
    canStart: value.canStart,
    canStop: value.canStop,
    strict: value.strict,
    members: value.members.map(m => ({
      nodeId: m.nodeId,
      state: m.state as MemberState,
      ...((m.interaction === 'approval' || m.interaction === 'question') && {
        interaction: m.interaction,
      }),
      ...(verificationSupported &&
        m.verification && {
          verification: {
            status: m.verification.status,
            ...(m.verification.file != null && { file: m.verification.file }),
            ...(m.verification.command != null && { command: m.verification.command }),
            ...(m.verification.digest != null && { digest: m.verification.digest }),
            ...(m.verification.exitCode != null && { exitCode: m.verification.exitCode }),
          },
        }),
      ...(m.threadId && { address: memberAddress(ctx, m.threadId) }),
      ...(m.turnId && { turnId: m.turnId }),
    })),
  }
}
