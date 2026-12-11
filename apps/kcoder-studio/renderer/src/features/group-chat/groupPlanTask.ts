import { createContext, useContext } from 'react'
import { createGatewayGroupChat } from '@/kcoder/gatewayGroupChat'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import { createRandomUuid } from '@/lib/random-id'
import type {
  RuntimeSendRequest,
  RuntimeTaskAddress,
  RuntimeTaskCreateRequest,
  RuntimeTaskCreateResponse,
} from '@/types/api'
import type { GroupRoomState, PlanVersion } from '../../../../shared/generated/contracts'
import { groupStorageKeys } from './groupStorageScope'

/**
 * Hands a finalized plan to one ordinary agent task. The task is created through the
 * workbench's normal runtime task path, so its model, permissions and approvals are those
 * of any task; the room only records the link (`PlanConverted`). Producing the plan and
 * carrying it out stay two actions: nothing runs until the user asks for it.
 */
export interface GroupPlanTaskService {
  createTask(request: RuntimeTaskCreateRequest): Promise<RuntimeTaskCreateResponse>
  sendToTask?(request: RuntimeSendRequest): Promise<{accepted: boolean}>
  openTask(address: RuntimeTaskAddress): Promise<void>
  teamId: number
}

export interface GroupPlanTaskTarget {
  service: GroupPlanTaskService
  deviceId: string
  workspacePath?: string
  /** Stable account/workspace identity; never the connection's UI generation. */
  scopeKey: string
  /** Read old pending identities before permitting a new creation. */
  legacyScopeKey?: string
}

const GroupPlanTaskContext = createContext<GroupPlanTaskTarget | null>(null)
export const GroupPlanTaskProvider = GroupPlanTaskContext.Provider
export function useGroupPlanTaskTarget() {
  return useContext(GroupPlanTaskContext)
}

/** Labels the prompt is written with, in the room's locale. */
export interface GroupPlanTaskLabels {
  intro: (topic: string, version: number) => string
  conclusion: string
  actions: string
  verification: (text: string) => string
  plan: string
  instructions: string
}

export function groupPlanTaskPrompt(
  room: Pick<GroupRoomState, 'charter'>,
  plan: Pick<PlanVersion, 'version' | 'markdown' | 'conclusion' | 'actions'>,
  labels: GroupPlanTaskLabels
) {
  const parts = [labels.intro(room.charter.topic, plan.version)]
  if (plan.conclusion) parts.push(`## ${labels.conclusion}\n${plan.conclusion}`)
  if (plan.actions?.length) {
    parts.push(
      `## ${labels.actions}\n${plan.actions
        .map(
          (action, index) =>
            `${index + 1}. ${action.step}\n   ${labels.verification(action.verification)}`
        )
        .join('\n')}`
    )
  }
  parts.push(`## ${labels.plan}\n${plan.markdown}`)
  parts.push(labels.instructions)
  return parts.join('\n\n')
}

/** A task the room links to, opened by its thread. */
export function planTaskAddress(
  target: Pick<GroupPlanTaskTarget, 'deviceId' | 'workspacePath'>,
  threadId: string
): RuntimeTaskAddress {
  return {
    deviceId: target.deviceId,
    taskId: `kcoder:${target.deviceId}:${threadId}`,
    ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
  }
}

/** The hand-off in progress, kept until the room has recorded it. */
export interface PendingPlanTask {
  clientRequestId: string
  planVersion: number
  planSha256: string
  threadId?: string
}

const PREFIX = 'kcoder.groupPlanTask.v1:'
const storageKey = (scopeKey: string, roomId: string) => `${PREFIX}${scopeKey}:${roomId}`

export class PlanTaskStorageError extends Error {
  constructor(cause: unknown) {
    super('GROUP_PLAN_TASK_STORAGE_UNAVAILABLE', { cause })
    this.name = 'PlanTaskStorageError'
  }
}

function readPendingPlanTaskStrict(scopeKey: string, roomId: string, legacyScopeKey?: string): PendingPlanTask | null {
  try {
    if (!globalThis.localStorage) throw new Error('local storage is unavailable')
    let raw = globalThis.localStorage.getItem(storageKey(scopeKey, roomId))
    if (raw === null && legacyScopeKey) {
      for (const key of groupStorageKeys(PREFIX, scopeKey, `:${roomId}`, legacyScopeKey).slice(1)) {
        raw = globalThis.localStorage.getItem(key)
        if (raw !== null) break
      }
    }
    if (raw === null) return null
    const value = JSON.parse(raw) as Partial<PendingPlanTask>
    if (typeof value.clientRequestId === 'string' &&
      typeof value.planVersion === 'number' &&
      typeof value.planSha256 === 'string' &&
      (value.threadId === undefined || typeof value.threadId === 'string'))
      return value as PendingPlanTask
    throw new Error('pending hand-off identity is invalid')
  } catch (error) {
    throw new PlanTaskStorageError(error)
  }
}

export function readPendingPlanTask(scopeKey: string, roomId: string, legacyScopeKey?: string): PendingPlanTask | null {
  try {
    return readPendingPlanTaskStrict(scopeKey, roomId, legacyScopeKey)
  } catch {
    return null
  }
}

function writePendingPlanTask(scopeKey: string, roomId: string, value: PendingPlanTask | null) {
  try {
    if (value) {
      const encoded = JSON.stringify(value)
      if (!globalThis.localStorage) throw new Error('local storage is unavailable')
      globalThis.localStorage.setItem(storageKey(scopeKey, roomId), encoded)
      if (globalThis.localStorage.getItem(storageKey(scopeKey, roomId)) !== encoded)
        throw new Error('pending hand-off identity was not retained')
    }
    else globalThis.localStorage?.removeItem(storageKey(scopeKey, roomId))
  } catch (error) {
    // The request identity must survive a reload before task creation is sent.
    // Once the room recorded the link, a failed cleanup only retains that identity.
    if (value) throw new PlanTaskStorageError(error)
  }
}

/** After the user has checked the conversation list, a stuck hand-off may start over. */
export function discardPendingPlanTask(scopeKey: string, roomId: string, legacyScopeKey?: string) {
  clearPendingPlanTask(scopeKey, roomId, legacyScopeKey)
}

function clearPendingPlanTask(scopeKey: string, roomId: string, legacyScopeKey?: string, requestId?: string) {
  try {
    for (const key of groupStorageKeys(PREFIX, scopeKey, `:${roomId}`, legacyScopeKey)) {
      if (requestId !== undefined) {
        const raw = localStorage.getItem(key)
        const value: unknown = raw === null ? null : JSON.parse(raw)
        if (!value || typeof value !== 'object' || !('clientRequestId' in value) ||
            value.clientRequestId !== requestId) continue
      }
      localStorage.removeItem(key)
    }
  } catch {
    // Failed cleanup retains the identity; it must not erase another pending request.
  }
}

export type RecordedPlanTask = {
  clientRequestId: string
  taskThreadId: string
  planVersion: number
}

export function recordedPlanTasks(
  events: readonly ({ withheld: string } | { kind: string; payload?: unknown })[]
): RecordedPlanTask[] {
  return events.flatMap(event =>
    'kind' in event && event.kind === 'PlanConverted' ? [event.payload as RecordedPlanTask] : []
  )
}

export class PlanTaskUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super('GROUP_PLAN_TASK_UNCONFIRMED', { cause })
    this.name = 'PlanTaskUnconfirmedError'
  }
}

/**
 * Creates the task (at most once per pending identity), records the link, then opens the
 * task. A pending hand-off whose task is known is only recorded again, never recreated;
 * one whose task creation was not confirmed is reported, never blindly repeated.
 */
export async function handOffPlan({
  target,
  client,
  room,
  plan,
  prompt,
  title,
  recorded,
  signal,
}: {
  target: GroupPlanTaskTarget
  client: GatewayClient
  room: Pick<GroupRoomState, 'roomId' | 'lastSequence'> & Partial<Pick<GroupRoomState, 'charter'>>
  plan: Pick<PlanVersion, 'version' | 'sha256'>
  prompt: string
  title: string
  recorded: readonly RecordedPlanTask[]
  signal?: AbortSignal
}): Promise<RuntimeTaskAddress> {
  const { scopeKey } = target
  let pending = readPendingPlanTaskStrict(scopeKey, room.roomId, target.legacyScopeKey)
  if (pending && (pending.planVersion !== plan.version || pending.planSha256 !== plan.sha256))
    throw new PlanTaskUnconfirmedError(new Error('a hand-off of another plan version is pending'))
  const done = pending && recorded.find(task => task.clientRequestId === pending!.clientRequestId)
  if (done) {
    const address = planTaskAddress(target, done.taskThreadId)
    await target.service.openTask(address)
    clearPendingPlanTask(scopeKey, room.roomId, target.legacyScopeKey, pending!.clientRequestId)
    return address
  }
  if (pending && !pending.threadId) {
    // The earlier creation may have run; find it in the conversation list instead.
    throw new PlanTaskUnconfirmedError(new Error('the earlier task creation was not confirmed'))
  }
  if (!pending) {
    pending = {
      clientRequestId: `plantask-${createRandomUuid()}`,
      planVersion: plan.version,
      planSha256: plan.sha256,
    }
    writePendingPlanTask(scopeKey, room.roomId, pending)
    const source = room.charter?.source
    let threadId: string | undefined
    if (source) {
      try {
        const sent = await target.service.sendToTask?.({address: planTaskAddress(target, source.threadId), message: prompt, clientMessageId: pending.clientRequestId + '-plan'})
        if (!sent?.accepted) throw new Error('source task did not accept the plan')
        threadId = source.threadId
      } catch (error) {
        throw new PlanTaskUnconfirmedError(error)
      }
    } else {
      let created: RuntimeTaskCreateResponse
      try {
        created = await target.service.createTask({
          deviceId: target.deviceId,
          ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
          taskId: pending.clientRequestId,
          teamId: target.service.teamId,
          runtime: 'kcoder',
          message: prompt,
          clientMessageId: `${pending.clientRequestId}-plan`,
          title,
          modelSelectionMode: 'follow_target_default',
        })
      } catch (error) {
        throw new PlanTaskUnconfirmedError(error)
      }
      threadId =
        typeof created.runtimeHandle?.threadId === 'string'
          ? created.runtimeHandle.threadId
          : created.taskId.split(':').at(-1)
      if (!created.accepted || !threadId) throw new PlanTaskUnconfirmedError(created.error)
    }
    pending = { ...pending, threadId }
    try {
      writePendingPlanTask(scopeKey, room.roomId, pending)
    } catch (error) {
      // The original durable request ID still fences a creation that already ran.
      throw new PlanTaskUnconfirmedError(error)
    }
  }
  await createGatewayGroupChat(client).planToTask(
    {
      roomId: room.roomId,
      expectedSequence: room.lastSequence,
      clientRequestId: pending.clientRequestId,
      planVersion: pending.planVersion,
      planSha256: pending.planSha256,
      taskThreadId: pending.threadId!,
    },
    signal
  )
  const address = planTaskAddress(target, pending.threadId!)
  await target.service.openTask(address)
  clearPendingPlanTask(scopeKey, room.roomId, target.legacyScopeKey, pending.clientRequestId)
  return address
}
