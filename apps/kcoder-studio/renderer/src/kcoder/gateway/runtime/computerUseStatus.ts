import i18n from '@/i18n'
import { abortable } from '@/lib/abortable'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import type { OwnedGatewayConnection } from '../../gatewayRuntimeTypes'
import { text } from './contracts'
import type { GatewayRuntimeCore } from './core'
import { isHistoryOnlyTask } from './historyOnlyTask'

interface StatusRead {
  current: () => boolean
  result: Promise<unknown>
}

const pendingByConnection = new WeakMap<OwnedGatewayConnection, Map<string | null, StatusRead>>()

export async function readComputerUseStatus(
  runtime: GatewayRuntimeCore,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  assertExpectedOwner?: () => void
): Promise<unknown> {
  const serverId = text(params.serverId)
  if (!serverId) throw new Error('A computer use target is required')
  const sourceCurrent = runtime.captureReadSource(serverId)
  const assertCurrent = (current = sourceCurrent) => {
    if (!current()) throw new Error('Desktop status source changed')
  }
  const assertCaller = () => {
    signal?.throwIfAborted()
    assertCurrent()
    assertExpectedOwner?.()
  }
  assertCaller()
  const requestedTaskId = text(params.taskId)
  const taskId = runtime.resolveTaskId(requestedTaskId)
  const task = taskId ? runtime.tasks.get(taskId) : undefined
  const knownTask = task ?? (taskId ? runtime.archivedTasks.get(taskId) : undefined)
  if (knownTask && knownTask.serverId !== serverId) throw new Error('Desktop status task target mismatch')
  const resident = task ? runtime.clientByTask.get(task.taskId) : undefined
  const residentConnection = resident && runtime.connectionsByClient.get(resident)
  const residentSocket = resident?.diagnosticConnection?.connectionId
  const threadId = task?.threadId
  const workspacePath = task?.workspacePath
  const residentCurrent = () => {
    if (!taskId || !resident || !residentConnection || runtime.resolveTaskId(requestedTaskId) !== taskId) return false
    const selected = runtime.tasks.get(taskId)
    return selected?.taskId === taskId && selected.serverId === serverId && selected.threadId === threadId &&
      sameWorkspacePath(selected.workspacePath, workspacePath) && runtime.clientByTask.get(taskId) === resident &&
      runtime.connectionsByClient.get(resident) === residentConnection && resident.diagnosticConnection?.connectionId === residentSocket &&
      !runtime.appServerDisconnectedClients.has(resident) && !runtime.disconnectRecoveryByTask.has(selected.taskId) &&
      !isHistoryOnlyTask(runtime, selected)
  }
  if (runtime.restartingAppServers)
    await abortable(runtime.assertRequestTargetAvailable(params), signal).finally(assertCaller)
  const target = await abortable(runtime.serverForParams({ deviceId: serverId }), signal).finally(assertCaller)
  if (target.transport !== 'local') throw new Error(i18n.t('common:computerUse.localOnly'))

  const borrow = residentConnection && residentCurrent() &&
    residentConnection.channel === 'runtime' && !residentConnection.nativeManagementOnly &&
    residentConnection.serverId === serverId && hookTargetScope(residentConnection.server) === hookTargetScope(target) &&
    sameWorkspacePath(residentConnection.workspacePath, workspacePath)
    ? residentConnection : undefined
  const client = borrow?.client ?? await abortable(runtime.commandClient(target), signal).finally(assertCaller)
  const connection = runtime.connectionsByClient.get(client)
  if (!connection) throw new Error('Desktop status connection is unavailable')
  const connectionId = client.diagnosticConnection?.connectionId
  const scope = borrow ? taskId : null
  const current = () => sourceCurrent() && !runtime.isRestartingServer(serverId) &&
    !runtime.appServerDisconnectedClients.has(client) && runtime.connectionsByClient.get(client) === connection &&
    client.diagnosticConnection?.connectionId === connectionId && (!borrow || residentCurrent())
  assertCurrent(current)
  if (client.supportsExperimental?.('computerUseStatusV1') !== true)
    return { availability: 'unsupported_protocol', canControl: false }

  let reads = pendingByConnection.get(connection)
  if (!reads) pendingByConnection.set(connection, (reads = new Map()))
  let reading = reads.get(scope)
  if (!reading?.current()) {
    // Share only an in-flight observation. Each new dialog still checks Native status.
    const pending = { current, result: Promise.resolve().then(async () => {
      if (borrow) await runtime.assertCommandTarget(target)
      assertCurrent(current)
      const result = borrow && connectionId && client.requestOnConnection
        ? client.requestOnConnection(connectionId, 'computerUse/status', {})
        : client.request('computerUse/status', {})
      return borrow ? result.finally(() => runtime.assertCommandTarget(target)) : result
    }) }
    reads.set(scope, pending)
    reading = pending
    const release = () => { if (reads.get(scope) === pending) reads.delete(scope) }
    void pending.result.then(release, release)
  }
  return abortable(reading.result, signal).finally(() => {
    assertCaller()
    assertCurrent(current)
  })
}
