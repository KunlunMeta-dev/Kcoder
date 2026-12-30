import { isTeamChanged } from '../../../../../shared/generated/contractGuards.mjs'
import type { TeamChanged } from '../../../../../shared/generated/contracts'
import { emitRuntimeEvent } from '../../gatewayServiceBridge'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import type { GatewayRuntimeCore } from './core'
import { EXECUTOR_EVENT } from './contracts'
import { attachedWorkClient } from './teamWork'

export function validTeamChange(value: unknown): value is TeamChanged {
  return (
    isTeamChanged(value) &&
    Object.keys(value).length === 4 &&
    Number.isSafeInteger(value.graphRevision) &&
    value.graphRevision > 0 &&
    [value.threadId, value.workId, value.graphId].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))
  )
}

export async function forwardTeamChange(
  runtime: GatewayRuntimeCore,
  deviceId: string | undefined,
  client: GatewayClient | undefined,
  change: unknown
) {
  if (
    !deviceId ||
    !client ||
    !validTeamChange(change) ||
    runtime.disposed ||
    client.supportsExperimental?.('teamWorkEventsV1') !== true ||
    client.supportsExperimental?.('teamWorkReadV1') !== true
  )
    return
  const taskId = runtime.taskByThread.get(runtime.threadKey(deviceId, change.threadId))
  const task = taskId ? runtime.tasks.get(taskId) : undefined
  if (
    !task?.workspacePath ||
    task.ephemeral ||
    task.threadId !== change.threadId ||
    task.serverId !== deviceId ||
    attachedWorkClient(runtime, deviceId, task.workspacePath, change.threadId) !== client
  )
    return
  await emitRuntimeEvent(EXECUTOR_EVENT, {
    event: 'response.team.changed',
    payload: { deviceId, workspacePath: task.workspacePath, change },
  })
}
