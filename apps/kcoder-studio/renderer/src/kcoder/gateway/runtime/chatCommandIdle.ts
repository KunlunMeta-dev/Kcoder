import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { hasActiveRuntimeTaskObservation } from '@/features/workbench/runtimeTaskLifecycle/workListProjection'
import { threadRunActivity } from '../../threadRunSummary'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import type { GatewayServer } from '../../gatewayRpc'
import { runtimeProjectKey } from './contracts'
import type { GatewayRuntimeCore } from './core'
import { generatedConversationPath } from './standaloneChats'

// Repeated navigation borrows the same command socket for candidate checks.
// Closing between reads would replace every warm check with a new handshake.
const IDLE_MS = 60_000
type Attempt = Promise<GatewayClient>
type Lease = {
  readers: number
  timer?: ReturnType<typeof setTimeout>
  schedule: () => void
}
const leases = new WeakMap<Attempt, Lease>()

/** An unrestricted caller may keep the client, even before its first request. */
export function retainCommand(attempt: Attempt) {
  const lease = leases.get(attempt)
  if (!lease) return
  clearTimeout(lease.timer)
  leases.delete(attempt)
}

export function borrowCommand(attempt: Attempt) {
  const lease = leases.get(attempt)
  if (!lease) return
  clearTimeout(lease.timer)
  lease.readers++
  return () => {
    if (--lease.readers === 0 && leases.get(attempt) === lease) lease.schedule()
  }
}

function idleChat(runtime: GatewayRuntimeCore, server: GatewayServer, path: string, client: GatewayClient) {
  const descriptors = runtime.workspaceDescriptorCache.get(server)
  const root = server.workspacePath ?? descriptors?.find(row =>
    row.workspaceKind === 'workspace' && !row.projectSource)?.workspacePath
  if (!root || sameWorkspacePath(root, path) || descriptors?.some(row =>
    sameWorkspacePath(row.workspacePath, path) && (row.workspaceKind !== 'chat' || row.projectSource))) return false
  for (const other of runtime.connectionsByClient.values()) {
    if (other.client !== client && other.serverId === server.id && sameWorkspacePath(other.workspacePath, path))
      return false
  }
  const ids = new Set<string>()
  for (const task of runtime.tasks.values()) {
    if (task.serverId !== server.id || !sameWorkspacePath(task.workspacePath, path)) continue
    const id = task.taskId
    if (task.projectKey !== runtimeProjectKey(server.id) || !task.persisted || task.ephemeral || task.scheduled ||
        hasActiveRuntimeTaskObservation(task) || task.goalStatus === 'active' || task.turnStatus === 'inProgress' ||
        task.runActivity !== 'idle' || threadRunActivity('idle', task.runSummary) !== 'idle' ||
        runtime.clientByTask.has(id) || runtime.resumeClientByTask.has(id) ||
        runtime.disconnectRecoveryByTask.has(id) || runtime.activeTurnByTask.has(id) ||
        runtime.pendingTurnStartByTask.has(id) || runtime.pendingTaskInputs.get(id)?.size) return false
    ids.add(id)
  }
  if (!ids.size) return false
  for (const id of runtime.taskViewGenerations.keys())
    if (ids.has(runtime.resolveTaskId(id) ?? id)) return false
  for (const owner of runtime.clientByTask.values()) if (owner === client) return false
  for (const stream of runtime.agentConversationSubscriptions.values())
    if (stream.client === client || ids.has(stream.taskId)) return false
  for (const question of runtime.pendingQuestionByKey.values())
    if (question.client === client || ids.has(question.taskId)) return false
  for (const job of runtime.backgroundJobById.values()) if (ids.has(job.taskId)) return false
  return true
}

/** Called only at creation by a bounded observation. Never reclassify an existing owner. */
export function watchChatCommand(
  runtime: GatewayRuntimeCore, server: GatewayServer, path: string | undefined, key: string, attempt: Attempt
) {
  if (server.transport !== 'local' || server.runtime !== 'kcoder' || server.security || !path ||
      sameWorkspacePath(path, server.workspacePath) || !generatedConversationPath(path)) return
  const scope = hookTargetScope(server)
  const lease: Lease = { readers: 0, schedule: () => {} }
  leases.set(attempt, lease)
  void attempt.then(client => {
    if (leases.get(attempt) !== lease) return
    const id = client.diagnosticConnection?.connectionId
    if (!id || !client.supportsThreadResume?.() || !sameWorkspacePath(client.initializedWorkspacePath, path))
      return retainCommand(attempt)
    const check = () => {
      if (lease.readers || leases.get(attempt) !== lease) return
      const connection = runtime.connectionsByClient.get(client)
      if (!connection || connection.nativeManagementOnly || connection.channel !== 'runtime' ||
          connection.serverId !== server.id || hookTargetScope(connection.server) !== scope ||
          !sameWorkspacePath(connection.workspacePath, path) || !sameWorkspacePath(client.initializedWorkspacePath, path) ||
          client.diagnosticConnection?.connectionId !== id || runtime.appServerDisconnectedClients.has(client) ||
          runtime.commandClientByServer.get(key) !== attempt || runtime.commandClientScopeByKey.get(key) !== scope ||
          runtime.disposed || runtime.isRestartingServer(server.id)) return retainCommand(attempt)
      if (runtime.workspaceOperationByKey.has(key) || !idleChat(runtime, server, path, client))
        return lease.schedule()
      retainCommand(attempt)
      runtime.releaseClient(client)
    }
    lease.schedule = () => {
      const timer = setTimeout(() => {
        const queue = runtime.notificationQueueByClient.get(client)
        if (!queue) return retainCommand(attempt)
        void queue.then(() => {
          if (lease.timer !== timer || lease.readers || leases.get(attempt) !== lease) return
          if (runtime.notificationQueueByClient.get(client) !== queue) return lease.schedule()
          check()
        }, () => retainCommand(attempt))
      }, IDLE_MS)
      lease.timer = timer
    }
    if (!lease.readers) lease.schedule()
  }, () => retainCommand(attempt))
}
