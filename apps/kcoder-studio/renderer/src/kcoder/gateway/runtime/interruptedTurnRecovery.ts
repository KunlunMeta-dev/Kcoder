import type { InterruptedTurnRecoveryV1 } from '../../../../../shared/interruptedTurnRecovery'
import type { captureAccountContextRevision } from '../../accountContextEvents'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import type { GatewayTask } from './contracts'

type OriginalTask = Pick<GatewayTask, 'taskId' | 'threadId' | 'serverId' | 'workspacePath'>
interface Observation extends OriginalTask {
  connectionId?: string
  accountCurrent: ReturnType<typeof captureAccountContextRevision>
  recovery: InterruptedTurnRecoveryV1
}

const byClient = new WeakMap<GatewayClient, Map<string, Observation>>()

export function rememberInterruptedTurnRecovery(
  client: GatewayClient,
  task: OriginalTask,
  recovery: InterruptedTurnRecoveryV1,
  accountCurrent: Observation['accountCurrent']
) {
  let observations = byClient.get(client)
  if (!observations) byClient.set(client, observations = new Map())
  observations.set(task.taskId, {
    ...task,
    connectionId: client.diagnosticConnection?.connectionId,
    accountCurrent,
    recovery,
  })
}

export function readInterruptedTurnRecovery(client: GatewayClient, task: OriginalTask) {
  const entry = byClient.get(client)?.get(task.taskId)
  if (!entry || entry.threadId !== task.threadId || entry.serverId !== task.serverId ||
    !sameWorkspacePath(entry.workspacePath, task.workspacePath) || !entry.accountCurrent(task.serverId) ||
    entry.connectionId !== client.diagnosticConnection?.connectionId) return undefined
  return entry.recovery
}

export function forgetInterruptedTurnRecovery(client: GatewayClient | undefined, taskId: string) {
  if (client) byClient.get(client)?.delete(taskId)
}
