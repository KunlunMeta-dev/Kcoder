import { sameWorkspacePath, workspacePathKey } from '@/lib/workspace-path-identity'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import { GatewayRpcError, type GatewayServer } from '../../gatewayRpc'
import { gatewayReconnectDelay } from '../../gatewayConnectionBudget'
import { nativeStartupDiagnosticFromError } from '../../../../../shared/nativeStartupDiagnostic.mjs'
import { WorkspaceScanCancelledError } from '../../workspaceScanError'
import { record, runtimeTaskId, text, type GatewayTask, type GatewayWorkspaceDescriptor } from './contracts'
import type { GatewayRuntimeCore } from './core'
import { persistentTaskWorkspaceHints } from './persistentTaskWorkspace'
import { completeWorkspaceHints } from './completeWorkspaceHints'
import { verifyColdWorkspaces, withColdBatch } from './coldWorkspaceReads'
import { generatedConversationPath } from './standaloneChats'
import { readThreadInventory, type ThreadInventory } from './threadInventory'

type Discovery = { targetScope: string; generation: number }
type PendingDiscovery = {
  isCurrent: () => boolean
  promise: Promise<Discovery>
}
const pendingDiscoveries = new WeakMap<GatewayRuntimeCore, Map<string, PendingDiscovery>>()
const MAX_CANDIDATES = 256
const MAX_EXCLUSIONS = 256 // One gateway/thread/exclusions request per discovery.

function exclusionPaths(runtime: GatewayRuntimeCore, server: GatewayServer, scope: string, eligible: string[]) {
  const overflow = eligible.length - MAX_EXCLUSIONS
  if (overflow <= 0) return eligible
  // Reserve batch slots for directories that would otherwise need a cold
  // process. Connection presence only orders work; the direct reader still
  // checks the owner, the live connection and the exact thread inventory.
  const direct = new Set<string>()
  for (let i = eligible.length - 1; i >= 0 && direct.size < overflow; i--) {
    const path = eligible[i]
    const key = `${server.id}\0${workspacePathKey(runtime.compatibility.commandWorkspace(path, server.workspacePath))}`
    if (runtime.commandClientByServer.has(key) && runtime.commandClientScopeByKey.get(key) === scope)
      direct.add(path)
  }
  return eligible.filter(path => !direct.has(path)).slice(-MAX_EXCLUSIONS)
}

export function needsTaskIndexReview(runtime: GatewayRuntimeCore, task: GatewayTask | undefined) {
  return !task || Boolean(runtime.taskIndexReview?.size &&
    runtime.taskIndexReview.has(runtime.threadKey(task.serverId, task.threadId)))
}

export function assertTaskIndexOwner(runtime: GatewayRuntimeCore, task: Pick<GatewayTask, 'serverId' | 'threadId'>) {
  if (runtime.taskIndexReview?.size && runtime.taskIndexReview.get(runtime.threadKey(task.serverId, task.threadId))?.ambiguous)
    throw new Error('ORIGINAL_TASK_INDEX_AMBIGUOUS')
}

export function markTaskIndexConflict(runtime: GatewayRuntimeCore, key: string) {
  runtime.taskIndexReview.set(key, { ambiguous: true, projection: runtime.taskIndexReview.get(key)?.projection })
}

/** Ordinary task URLs carry identity, never a filesystem path or a selected-target grant. */
export async function hydratePersistedTask(
  this: GatewayRuntimeCore,
  requestedTaskId: string,
  params: Record<string, unknown>,
): Promise<Discovery> {
  const accountCurrent = captureAccountContextRevision()
  const servers = await this.servers()
  const origins = servers.filter(server => requestedTaskId.startsWith(`${server.runtime ?? 'kcoder'}:${server.id}:`))
  if (origins.length !== 1) throw new Error('ORIGINAL_TASK_TARGET_UNAVAILABLE')
  const server = origins[0]
  const threadId = requestedTaskId.slice(`${server.runtime ?? 'kcoder'}:${server.id}:`.length)
  const address = record(params.address)
  const requestedDevices = [params.deviceId, params.device_id, address.deviceId, address.device_id].map(text).filter(Boolean)
  const requestedThreads = [params.threadId, address.threadId].map(text).filter(Boolean)
  if (!threadId || requestedDevices.some(id => id !== server.id) || requestedThreads.some(id => id !== threadId))
    throw new Error('ORIGINAL_TASK_IDENTITY_CHANGED')
  const scope = hookTargetScope(server)
  const configuration = this.configurationEpochByTarget.get(server.id)
  const current = () => !this.disposed && accountCurrent(server.id) &&
    this.configurationEpochByTarget.get(server.id) === configuration
  const assertCurrent = async () => {
    if (!current()) throw new WorkspaceScanCancelledError('ORIGINAL_TASK_TARGET_CHANGED')
    const target = await this.serverForParams({ deviceId: server.id })
    if (!current()) throw new WorkspaceScanCancelledError('ORIGINAL_TASK_TARGET_CHANGED')
    if (hookTargetScope(target) !== scope)
      throw new Error('ORIGINAL_TASK_TARGET_CHANGED')
  }
  await assertCurrent()
  const reads = pendingDiscoveries.get(this) ?? new Map<string, PendingDiscovery>()
  pendingDiscoveries.set(this, reads)
  const key = JSON.stringify([requestedTaskId, scope])
  let pending = reads.get(key)
  if (!pending?.isCurrent()) {
    const generation = this.workspaceScanGeneration
    pending = {
      isCurrent: () => current() && this.workspaceScanGeneration === generation,
      promise: discoverOriginalTask(this, server, threadId, current, assertCurrent),
    }
    reads.set(key, pending)
    const entry = pending
    const retire = () => { if (reads.get(key) === entry) reads.delete(key) }
    void entry.promise.then(retire, retire)
  }
  const result = await pending.promise
  await assertCurrent()
  const task = this.tasks.get(requestedTaskId) ?? this.archivedTasks.get(requestedTaskId)
  const paths = [params.workspacePath, address.workspacePath].map(text).filter(Boolean)
  if (paths.some(path => !sameWorkspacePath(task?.workspacePath, path)))
    throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
  return { ...result }
}

/** Metadata discovery may be shared; attachment and each caller's identity checks are not. */
async function discoverOriginalTask(
  runtime: GatewayRuntimeCore,
  server: GatewayServer,
  threadId: string,
  isCurrent: () => boolean,
  assertCurrent: () => Promise<void>,
): Promise<Discovery> {
  const scope = hookTargetScope(server)
  // A superseded sidebar scan can return no descriptors. An empty result
  // from that scan cannot establish uniqueness for this task.
  const registry = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const generation = runtime.workspaceScanGeneration
      const rows = await runtime.workspaceDescriptors([server], server, () => !isCurrent())
      await assertCurrent()
      if (generation === runtime.workspaceScanGeneration) return rows
    }
    throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
  }
  const threadKey = runtime.threadKey(server.id, threadId)
  const review = runtime.taskIndexReview.get(threadKey)
  const assertReviewCurrent = () => {
    const latest = runtime.taskIndexReview.get(threadKey)
    if (latest?.ambiguous && latest !== review) throw new Error('ORIGINAL_TASK_INDEX_AMBIGUOUS')
  }
  const descriptors = await registry()
  const candidates = new Map(descriptors.map(workspace => [workspacePathKey(workspace.workspacePath), workspace]))
  const liveHints = await completeWorkspaceHints(runtime, server, assertCurrent)
  await assertCurrent()
  // A broker can retire while the expanded directory is read. Verify the
  // union of both observations, including unregistered original paths.
  const include = (path: string) => {
    const key = workspacePathKey(path)
    if (!candidates.has(key)) candidates.set(key, {
      server, workspacePath: path, workspaceKind: generatedConversationPath(path) ? 'chat' : 'workspace', label: server.label,
      projectKey: `runtime-target:${server.id}`, projectName: server.label,
      projectActive: false, projectPinned: false, pinnedTaskIds: [], available: true,
    })
  }
  const observedPaths = [...(server.workspaceHints?.paths ?? []), ...liveHints]
  for (const path of observedPaths) include(path)
  const persistentHints = await persistentTaskWorkspaceHints(runtime, server, threadId, assertCurrent)
  await assertCurrent()
  for (const path of persistentHints) include(path)
  if (candidates.size > MAX_CANDIDATES + MAX_EXCLUSIONS) throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
  // Query enrolled local processes in one round trip. Hints, unavailable
  // workspaces, and any candidate without a current proof still need a direct read.
  if (server.transport === 'local' && !server.security && persistentHints.length) {
    const expected = new Set(persistentHints.map(workspacePathKey))
    const eligible = [...candidates.values()].filter(workspace => workspace.available &&
      workspace.workspaceKind === 'chat' && generatedConversationPath(workspace.workspacePath) &&
      !expected.has(workspacePathKey(workspace.workspacePath))).map(workspace => workspace.workspacePath)
    if (candidates.size > MAX_CANDIDATES) {
      // The complete observation supersedes the first page only for the live
      // budget. Retired chats stay in candidates until verified like visited chats.
      const live = new Set(liveHints.map(workspacePathKey))
      const historical = eligible.filter(path => !live.has(workspacePathKey(path)))
      if (candidates.size - historical.length > MAX_CANDIDATES) throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
    }
    const paths = exclusionPaths(runtime, server, scope, eligible)
    if (paths.length && runtime.commandClientByServer.has(
      `${server.id}\0${workspacePathKey(runtime.compatibility.commandWorkspace(undefined, server.workspacePath))}`)) {
      const excluded = await withColdBatch(runtime, server.id, paths.length, async () => {
        await assertCurrent()
        return runtime.withWorkspaceReadClient(server, async client => {
          if (client.supportsExperimental?.('gatewayThreadExclusionsV1') !== true ||
              client.supportsExperimental?.('threadListExactIdV1') !== true) return []
          await assertCurrent()
          const response = await client.request('gateway/thread/exclusions', { threadId, workspacePaths: paths })
            .catch(async error => {
              if (!(error instanceof GatewayRpcError) || error.code !== -32020) throw error
              await assertCurrent()
              throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE', { cause: error })
            })
          await assertCurrent()
          const result = record(response)
          const indexes = result.excluded
          if (result.threadId !== threadId || !Array.isArray(indexes) || indexes.length > paths.length ||
              indexes.some(index => !Number.isSafeInteger(index) || index < 0 || index >= paths.length) ||
              new Set(indexes).size !== indexes.length) throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
          return indexes.map(index => workspacePathKey(paths[index]))
        }, server.workspacePath, false)
      })
      await assertCurrent()
      for (const path of excluded) candidates.delete(path)
    }
  }
  if (candidates.size > MAX_CANDIDATES) throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
  const matches: Array<{ workspace: GatewayWorkspaceDescriptor; inventory: ThreadInventory }> = []
  let recoveredHandshake = false
  await verifyColdWorkspaces(runtime, server.id, [...candidates.values()], assertCurrent, async (workspace, guards) => {
    if (!workspace.available) throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
    let entered = false
    const inspect = () => runtime.withWorkspaceReadClient(server, async client => {
      entered = true
      // The read entry has just verified its connection. Check for retirement
      // synchronously so Git discovery cannot overtake this first page.
      guards.assertActive()
      if (!isCurrent() || runtime.isRestartingServer(server.id) || hookTargetScope(server) !== scope)
        throw new WorkspaceScanCancelledError('ORIGINAL_TASK_TARGET_CHANGED')
      if (client.supportsThreadResume?.() !== true) throw new Error('ORIGINAL_TASK_INDEX_UNSUPPORTED')
      const inventory = await readThreadInventory(runtime, workspace, client, async page => {
        await guards.checkPage()
        if (page.completeness === 'partial') throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
        return true
      }, threadId)
      if (!inventory?.complete) throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
      for (const value of inventory.threads) {
        const thread = record(value)
        if (text(thread.id) !== threadId) continue
        const cwd = text(thread.cwd)
        if (!cwd || !sameWorkspacePath(cwd, workspace.workspacePath))
          throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
        if (matches.length) {
          if (runtime.taskByThread.has(threadKey)) markTaskIndexConflict(runtime, threadKey)
          throw new Error('ORIGINAL_TASK_INDEX_AMBIGUOUS')
        }
        matches.push({ workspace, inventory })
      }
    }, workspace.workspacePath, false, open => {
      entered = true
      return guards.scheduleTransient(open)
    })
    try {
      await inspect()
    } catch (error) {
      // Only a failed shared handshake is recoverable. No page, attachment
      // or model request has been issued for this candidate at this point.
      const failure = nativeStartupDiagnosticFromError(error)
      if (entered || recoveredHandshake || server.transport !== 'local' || server.security ||
          !(error instanceof GatewayRpcError) || error.code !== -32071 || error.targetId !== server.id ||
          error.reason !== 'connection' || error.operation !== 'runtime-session' ||
          failure?.code !== 'native_startup_failed' || failure.phase !== 'initialize' || failure.signal)
        throw error
      recoveredHandshake = true
      await new Promise(resolve => setTimeout(resolve, gatewayReconnectDelay(250)))
      await guards.checkPage()
      await inspect()
    }
  })
  const source = matches[0]
  if (!source) throw new Error('ORIGINAL_TASK_NOT_FOUND')
  const { workspace } = source
  await assertCurrent()
  assertReviewCurrent()
  await runtime.hydratePersistedTasks([workspace], () => !isCurrent(), {
    ...source, threadId, projection: review?.ambiguous ? review.projection : undefined, checkReview: assertReviewCurrent,
  })
  await assertCurrent()
  if (!workspace.threadsComplete || workspace.threadListSyncFailed)
    throw new Error('ORIGINAL_TASK_INDEX_UNAVAILABLE')
  const taskId = runtimeTaskId(server, threadId)
  const task = runtime.tasks.get(taskId) ?? runtime.archivedTasks.get(taskId)
  if (!task || task.serverId !== server.id || task.threadId !== threadId ||
      !sameWorkspacePath(task.workspacePath, workspace.workspacePath))
    throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
  assertReviewCurrent()
  runtime.taskIndexReview.delete(threadKey)
  return { targetScope: scope, generation: runtime.workspaceScanGeneration }
}
