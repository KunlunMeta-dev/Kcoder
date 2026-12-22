import { isThreadContextUsage } from '../../../../../shared/generated/contractGuards.mjs'
import { projectPersistedThread } from './threadSnapshotTask'
import { isPeerAgentMessage, peerAgentMetadata } from '../../../../../shared/peerAgentMessage'
import { isRuntimeDebugEnabled } from '@/lib/diagnosticPreferences'
import { normalizeWebSources } from '../../../../../shared/webSources'
import { normalizeReviewEvidence } from '../../../../../shared/reviewEvidence'
import { isRegisteredHistoryWorkspace } from '../../../../../shared/workspaceHistory'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import { toolObservationOutput } from '../../toolObservationOutput'
import { taskConnectionStatus } from '../../taskConnectionStatus'
import i18n from '@/i18n'
import { normalizeTurnFileCapture } from '../../../../../shared/turnFileCapture'
import {
  isPersistedKCoderAttachmentBlock,
  parsePersistedKCoderAttachmentBlocks,
  parsePersistedKCoderUserMessage,
  visibleRuntimeUserMessage,
} from '@/lib/runtime-user-message'
import { sameWorkspacePath, workspacePathKey } from '@/lib/workspace-path-identity'
import { decodeProviderFailure } from '@wegent/chat-core'
import { GatewayRpcError, safeGatewayFailureDiagnostic, type GatewayServer } from '../../gatewayRpc'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import {
  INITIAL_TRANSCRIPT_LIMIT,
  NATIVE_TRANSCRIPT_PAGE_LIMIT,
  requestTranscriptPage,
  requestTranscriptWindow,
  type ThreadReadResult,
} from '../../gatewayTranscriptPage'
import { observeThreadGoalStatuses } from './goalStatusBatch'
import { transcriptSnapshotRunning } from '../../threadRunSummary'
import { scanWorkspaces } from '../../workspaceScan'
import { WorkspaceScanCancelledError } from '../../workspaceScanError'
import {
  PERSISTED_THREAD_MISS_THRESHOLD,
  record,
  runtimeTaskId,
  text,
  type GatewayTask,
  type GatewayWorkspaceDescriptor,
} from './contracts'
import type { GatewayRuntimeCore } from './core'
import type { NormalizedRuntimeMessage } from '@/types/api'
import { isHistoryOnlyTask, NativeHistoryOnlyError } from './historyOnlyTask'
import { rememberSessionAddressExpectation, bindSessionAddressExpectation, captureRequestSessionAddressExpectation } from './sessionAddressExpectation'
import { assertTaskIndexOwner, hydratePersistedTask, markTaskIndexConflict, needsTaskIndexReview } from './coldTaskIndex'
import { readStandaloneIndex, unboundChatRows, type ListedWorkspace } from './standaloneChats'
import { readThreadInventory, type ThreadInventory } from './threadInventory'
import { readInterruptedTurnRecovery } from './interruptedTurnRecovery'

export async function searchTasks(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const query = (text(params.query) ?? '').toLocaleLowerCase()
  const workspaces = await this.hydrateAllPersistedTasks()
  const limitValue = typeof params.limit === 'number' ? Math.trunc(params.limit) : 20
  const limit = Math.min(Math.max(limitValue, 1), 100)
  const servers = new Map((await this.servers()).map(server => [server.id, server]))
  const requestedDeviceId = text(params.deviceId)
  const requestedWorkspace = text(params.workspacePath)
  const coldRows = unboundChatRows(this, workspaces)
  const cold = new Set(coldRows)
  const generation = this.workspaceScanGeneration
  const cancelled = () => this.disposed || generation !== this.workspaceScanGeneration
  const matchesByTarget = new Map<string, Map<string, string>>()
  const candidates = [
    ...this.tasks.values(),
    ...coldRows,
    ...(params.includeArchived === true ? this.archivedTasks.values() : []),
  ]
    .filter(task => !task.ephemeral)
    .filter(task => servers.has(task.serverId))
    .filter(task => !requestedDeviceId || task.serverId === requestedDeviceId)
    .filter(
      task => !requestedWorkspace || sameWorkspacePath(task.workspacePath, requestedWorkspace)
    )
    .sort((left, right) => right.updatedAt - left.updatedAt)
  const items: Array<Record<string, unknown>> = []
  const clients = new Map<string, GatewayClient>()
  try {
    for (const task of candidates) {
      if (items.length >= limit) break
      const titleMatch = task.title.toLocaleLowerCase().indexOf(query)
      let snippet = titleMatch >= 0 ? task.title : null
      let matchStart = titleMatch
      let transcriptMatch: Awaited<ReturnType<GatewayRuntimeCore['searchTaskTranscript']>> = null
      if (snippet === null) {
        try {
          const server = servers.get(task.serverId)
          if (!server) continue
          // A title miss is not proof that a cold conversation has no matching
          // message. Ask the original target once, then confirm only candidate
          // hits via the normal workspace-bound transcript projection.
          if (cold.has(task)) {
            if (!query || Array.from(query).length > 256) continue
            let matches = matchesByTarget.get(server.id)
            if (!matches) {
              matches = new Map()
              matchesByTarget.set(server.id, matches)
              const found = await this.withWorkspaceReadClient(server, async client => {
                if (!client.supportsExperimental?.('threadStandaloneSearchV1') ||
                    !client.supportsExperimental?.('threadStandaloneIndexV1')) return
                return readStandaloneIndex(client, cancelled, query)
              })
              for (const row of found?.items ?? []) {
                if (!row.archivedAt) matches.set(row.threadId, row.workspacePath)
              }
            }
            const path = matches.get(task.threadId)
            if (!path || !sameWorkspacePath(task.workspacePath, path) || cancelled()) continue
          }
          const clientKey = `${task.serverId}\0${workspacePathKey(task.workspacePath)}`
          let client = clients.get(clientKey)
          if (!client) {
            client = await this.connectClient(server, 'runtime', task.workspacePath)
            clients.set(clientKey, client)
          }
          try {
            transcriptMatch = await this.searchTaskTranscript(client, task, query)
          } finally {
            if (cold.has(task)) {
              clients.delete(clientKey)
              client.close()
            }
          }
          if (!transcriptMatch || cancelled()) continue
          snippet = transcriptMatch.snippet
          matchStart = transcriptMatch.matchStart
        } catch (error) {
          console.warn(
            `[KCoder] 无法搜索任务 当前任务 的 transcript`,
            safeGatewayFailureDiagnostic(error)
          )
          continue
        }
      }
      const targetWorkspaces = workspaces.filter(workspace => workspace.deviceId === task.serverId)
      items.push({
        address: {
          deviceId: task.serverId,
          taskId: task.taskId,
          threadId: task.threadId,
          workspacePath: task.workspacePath,
        },
        runtime: task.runtime,
        title: task.title,
        snippet,
        matchStart,
        matchEnd: matchStart + query.length,
        ...(transcriptMatch
          ? {
              messageId: transcriptMatch.messageId,
              messageRole: transcriptMatch.messageRole,
              messageCreatedAt: transcriptMatch.messageCreatedAt,
            }
          : {}),
        updatedAt: new Date(task.updatedAt).toISOString(),
        deviceName: servers.get(task.serverId)?.label ?? task.serverId,
        workspacePath: task.workspacePath,
        unassignedProject: targetWorkspaces.length > 0 && targetWorkspaces.every(workspace => !workspace.error) &&
          !isRegisteredHistoryWorkspace(task.workspacePath, targetWorkspaces.map(workspace => workspace.workspacePath), workspacePathKey),
        archived: this.archivedTasks.has(task.taskId),
        project: null,
      })
    }
  } finally {
    for (const client of clients.values()) client.close()
  }
  return { success: true, items }
}

export async function searchTaskTranscript(
  this: GatewayRuntimeCore,
  client: GatewayClient,
  task: GatewayTask,
  query: string
): Promise<{
  snippet: string
  matchStart: number
  messageId: string | null
  messageRole: string | null
  messageCreatedAt: string | null
} | null> {
  let beforeCursor: string | null = null
  let pages = 0
  const transcriptMessages: Array<Record<string, unknown>> = []
  // A cursor can be invalidated between two pages (compaction or rollback).
  // The server answers TRANSCRIPT_CURSOR_STALE (-32041), and the only safe
  // recovery is to restart from an authoritative cursor-less snapshot: pages
  // are never reordered or merged by timestamp.
  let restartAllowed = true
  for (;;) {
    let requestedCursor: string | null = beforeCursor
    try {
      do {
        requestedCursor = beforeCursor
        const result: {
          messages?: Array<Record<string, unknown>>
          hasMoreBefore?: boolean
          beforeCursor?: string | null
        } = await client.request('thread/read', {
          threadId: task.threadId,
          limit: 100,
          ...(beforeCursor ? { beforeCursor } : {}),
        })
        const messages = Array.isArray(result.messages) ? result.messages : []
        transcriptMessages.unshift(...messages)
        pages += 1
        beforeCursor = result.hasMoreBefore === true ? text(result.beforeCursor) : null
      } while (beforeCursor && pages < 5)
      break
    } catch (error) {
      if (
        !restartAllowed ||
        !requestedCursor ||
        !(error instanceof GatewayRpcError && error.code === -32041)
      )
        throw error
      // Exactly one restart: a cursor that keeps going stale must surface
      // instead of spinning.
      restartAllowed = false
      beforeCursor = null
      pages = 0
      transcriptMessages.length = 0
    }
  }
  for (const rawMessage of transcriptMessages) {
    const rawContent = text(record(rawMessage).content) ?? ''
    const content =
      text(record(rawMessage).role) === 'user' ? visibleRuntimeUserMessage(rawContent) : rawContent
    const found = content.toLocaleLowerCase().indexOf(query)
    if (found < 0) continue
    const start = Math.max(0, found - 60)
    const end = Math.min(content.length, found + query.length + 100)
    const prefix = start > 0 ? '…' : ''
    const suffix = end < content.length ? '…' : ''
    return {
      snippet: `${prefix}${content.slice(start, end)}${suffix}`,
      matchStart: prefix.length + found - start,
      messageId: text(record(rawMessage).id),
      messageRole: text(record(rawMessage).role),
      messageCreatedAt:
        typeof record(rawMessage).timestampMs === 'number'
          ? new Date(Number(record(rawMessage).timestampMs)).toISOString()
          : null,
    }
  }
  return null
}

export async function hydrateAllPersistedTasks(this: GatewayRuntimeCore): Promise<ListedWorkspace[]> {
  const servers = await this.servers()
  // Cold pane readers join the existing sidebar scan instead of each queuing
  // another full workspace scan before the conversation can display history.
  const listed = await this.request('runtime.tasks.list', {}) as { workspaces: ListedWorkspace[] }
  await this.hydrateArchivedWorktreeTasks(servers)
  return listed.workspaces
}

export async function managedWorktrees(
  this: GatewayRuntimeCore,
  server: GatewayServer
): Promise<Array<Record<string, unknown>>> {
  const client = await this.commandClient(server)
  const result = await client.request<{ items?: Array<Record<string, unknown>> }>(
    'runtime.worktrees.list',
    { deviceId: server.id }
  )
  return Array.isArray(result.items) ? result.items.map(record) : []
}

export async function hydrateArchivedWorktreeTasks(
  this: GatewayRuntimeCore,
  servers: GatewayServer[]
): Promise<void> {
  for (const server of servers) {
    let worktrees: Array<Record<string, unknown>>
    try {
      worktrees = await this.managedWorktrees(server)
    } catch (error) {
      if (!this.disposed) {
        console.warn(`[KCoder] 无法读取 目标 的工作树归档索引`, safeGatewayFailureDiagnostic(error))
      }
      continue
    }
    for (const worktree of worktrees) {
      const conversations = Array.isArray(worktree.conversations)
        ? worktree.conversations.map(record)
        : []
      for (const conversation of conversations) {
        const threadId = text(conversation.threadId)
        const taskId =
          text(conversation.taskId) ?? (threadId ? runtimeTaskId(server, threadId) : null)
        const workspacePath =
          text(conversation.workspacePath) ?? text(worktree.path) ?? server.workspacePath
        if (!threadId || !taskId || !workspacePath || this.tasks.has(taskId)) continue
        const now = Date.now()
        const createdAt = Number(conversation.createdAt)
        const updatedAt = Number(conversation.updatedAt)
        const task: GatewayTask = {
          serverId: server.id,
          taskId,
          threadId,
          workspacePath,
          ...(text(conversation.projectKey) ? { projectKey: text(conversation.projectKey)! } : {}),
          ...(text(conversation.projectName)
            ? { projectName: text(conversation.projectName)! }
            : {}),
          title: text(conversation.title) ?? `KCoder 会话 ${threadId.slice(0, 8)}`,
          runtime: 'kcoder',
          ...(text(conversation.model) ? { model: text(conversation.model)! } : {}),
          persisted: true,
          running: false,
          createdAt: Number.isFinite(createdAt) ? createdAt : now,
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
          runtimeHandle: { threadId },
        }
        this.archivedTasks.set(taskId, task)
        this.threadByTask.set(taskId, threadId)
        this.taskByThread.set(this.threadKey(server.id, threadId), taskId)
      }
    }
  }
}

export async function restoreArchivedTaskWorkspace(
  this: GatewayRuntimeCore,
  task: GatewayTask
): Promise<void> {
  const server = (await this.servers()).find(item => item.id === task.serverId)
  if (!server) throw new Error(`任务服务器已不存在：${task.serverId}`)
  const worktree = (await this.managedWorktrees(server)).find(item =>
    sameWorkspacePath(text(item.path), task.workspacePath)
  )
  if (!worktree || worktree.state === 'active') return
  if (worktree.state !== 'restorable') {
    throw new Error(`任务工作树不可恢复：${task.workspacePath}`)
  }
  const revision = Number(worktree.revision)
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error(`任务工作树缺少有效版本：${task.workspacePath}`)
  }
  const client = await this.commandClient(server)
  await client.request('runtime.worktrees.restore', {
    deviceId: server.id,
    path: task.workspacePath,
    expectedRevision: revision,
  })
}

export async function removeArchivedWorktreeConversation(
  this: GatewayRuntimeCore,
  task: GatewayTask
): Promise<void> {
  const server = (await this.servers()).find(item => item.id === task.serverId)
  if (!server) throw new Error(`任务服务器已不存在：${task.serverId}`)
  const worktree = (await this.managedWorktrees(server)).find(item =>
    sameWorkspacePath(text(item.path), task.workspacePath)
  )
  if (!worktree) return
  const client = await this.commandClient(server)
  await client.request('runtime.worktrees.conversations.remove', {
    deviceId: server.id,
    path: task.workspacePath,
    taskId: task.taskId,
  })
}

export function worktreeConversationReferences(
  this: GatewayRuntimeCore,
  serverId: string,
  workspacePath: string
): Array<Record<string, unknown>> {
  const conversations = new Map<string, GatewayTask>()
  for (const task of [...this.tasks.values(), ...this.archivedTasks.values()]) {
    if (task.serverId === serverId && sameWorkspacePath(task.workspacePath, workspacePath)) {
      conversations.set(task.taskId, task)
    }
  }
  return [...conversations.values()].map(task => ({
    deviceId: task.serverId,
    taskId: task.taskId,
    threadId: task.threadId,
    workspacePath: task.workspacePath,
    title: task.title,
    model: task.model ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }))
}

export async function linkManagedWorktreeConversation(
  this: GatewayRuntimeCore,
  server: GatewayServer,
  task: GatewayTask
): Promise<void> {
  if (sameWorkspacePath(task.workspacePath, server.workspacePath)) return
  const worktree = (await this.managedWorktrees(server)).find(item =>
    sameWorkspacePath(text(item.path), task.workspacePath)
  )
  if (!worktree) return
  const client = await this.commandClient(server)
  await client.request('runtime.worktrees.conversations.link', {
    deviceId: server.id,
    path: task.workspacePath,
    conversation: {
      deviceId: task.serverId,
      taskId: task.taskId,
      threadId: task.threadId,
      workspacePath: task.workspacePath,
      ...(task.projectKey ? { projectKey: task.projectKey } : {}),
      ...(task.projectName ? { projectName: task.projectName } : {}),
      title: task.title,
      model: task.model ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    },
  })
}

export async function hydratePersistedTasks(
  this: GatewayRuntimeCore,
  workspaces: GatewayWorkspaceDescriptor[],
  scanCancelled: () => boolean = () => false,
  source?: { workspace: GatewayWorkspaceDescriptor; inventory: ThreadInventory; threadId: string
    projection?: GatewayTask; checkReview: () => void }
): Promise<void> {
  const generation = this.workspaceScanGeneration
  const accountCurrent = captureAccountContextRevision()
  const cancelled = () =>
    this.disposed || generation !== this.workspaceScanGeneration || scanCancelled()
  const ordered = [...workspaces].sort((a, b) => Number(b.projectActive) - Number(a.projectActive))
  await scanWorkspaces(
    ordered,
    async workspace => {
      workspace.threadsComplete = false
      workspace.threadListIssueCount = 1
      workspace.threadListSyncFailed = false
      if (!workspace.available || workspace.server.status === 'offline') return
      const { server, workspacePath } = workspace
      try {
        await this.withWorkspaceOperation(server.id, workspacePath, () =>
          cancelled()
            ? Promise.resolve()
            : this.withWorkspaceReadClient(
                server,
                async client => {
                  if (client.supportsThreadResume?.() !== true) return
                  const target = source?.workspace === workspace ? source : undefined
                  const inventory = target ? target.inventory
                    : await readThreadInventory(this, workspace, client, () => !cancelled())
                  if (!inventory || cancelled()) return
                  const { threads, tasksBefore, complete: threadsComplete } = inventory
                  if (workspace.workspaceKind === 'chat' &&
                    threads.some(thread => !sameWorkspacePath(text(thread.cwd), workspacePath))) {
                    throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
                  }
                  // Only this ID was verified across all candidate workspaces.
                  const persistedThreads = target ? threads.filter(row => text(row.id) === target.threadId) : threads
                  if (target && (persistedThreads.length !== 1 || !sameWorkspacePath(text(persistedThreads[0].cwd), workspacePath)))
                    throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
                  workspace.threadListIssueCount = inventory.issueCount
                  const includeGoalStatus =
                    client.supportsExperimental?.('threadGoalStatusBatchV1') === true
                  const goalStatuses = includeGoalStatus
                    ? await observeThreadGoalStatuses(
                        client,
                        persistedThreads.map(value => text(record(value).id)).filter((id): id is string => id !== null),
                        () => cancelled() || !accountCurrent(server.id)
                      )
                    : undefined
                  if (cancelled()) return
                  if (includeGoalStatus && !accountCurrent(server.id))
                    throw new Error('account context changed during task scan')
                  let replacingProjection = false
                  if (target) {
                    target.checkReview()
                    // Another cold discovery can settle while this one waits
                    // for its peers or Goal reads. Never replace its binding.
                    const id = target.threadId
                    const address = this.threadKey(server.id, id)
                    const key = this.taskByThread.get(address) ?? runtimeTaskId(server, id)
                    const owner = this.tasks.get(key) ?? this.archivedTasks.get(key)
                    if (owner && (owner.serverId !== server.id || owner.threadId !== id))
                      throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
                    if (owner && !sameWorkspacePath(owner.workspacePath, workspacePath)) {
                      // A cold refresh may have shown either copy first. Discard
                      // only that exact, never-bound projection after a unique
                      // lookup. A live owner or a newer event always wins.
                      if (target.projection !== owner || this.taskIndexReview.get(address)?.projection !== owner ||
                          !owner.persisted || owner.ephemeral || this.clientByTask.has(key) ||
                          this.activeTurnByTask.has(key) || this.resumeClientByTask.has(key) ||
                          this.disconnectRecoveryByTask.has(key) || this.pendingTurnStartByTask.has(key) ||
                          this.pendingTaskInputs?.has(key))
                        throw new Error('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
                      replacingProjection = true
                    }
                  }
                  const seenThreadKeys = new Set<string>()
                  workspace.threadsComplete = threadsComplete
                  for (const value of persistedThreads) {
                    const thread = record(value)
                    const threadId = text(thread.id)
                    const threadKey = threadId ? this.threadKey(server.id, threadId) : null
                    if (!threadId || !threadKey) continue
                    const mappedId = this.taskByThread.get(threadKey) ?? runtimeTaskId(server, threadId)
                    const mapped = this.tasks.get(mappedId) ?? this.archivedTasks.get(mappedId)
                    if (!replacingProjection && mapped && mapped.serverId === server.id && mapped.threadId === threadId &&
                        !sameWorkspacePath(mapped.workspacePath, text(thread.cwd) ?? workspacePath)) {
                      markTaskIndexConflict(this, threadKey)
                      if (target) throw new Error('ORIGINAL_TASK_INDEX_AMBIGUOUS')
                      workspace.threadsComplete = false
                      workspace.threadListIssueCount = (workspace.threadListIssueCount ?? 0) + 1
                      continue
                    }
                    let goalStatusObservation = includeGoalStatus
                      ? (goalStatuses?.get(threadId) ?? { availability: 'unavailable' as const })
                      : undefined
                    seenThreadKeys.add(threadKey)
                    this.persistedThreadMisses.delete(threadKey)
                    const localMetadata = this.taskMetadata.get(threadKey)
                    if (localMetadata?.deletedAt) {
                      this.archivedTasks.delete(runtimeTaskId(server, threadId))
                      continue
                    }
                    const existingTaskId = this.taskByThread.get(threadKey)
                    const existing = !replacingProjection && existingTaskId ? this.tasks.get(existingTaskId) : undefined
                    if (includeGoalStatus && existing) {
                      const sameOwner = existing.serverId === server.id && existing.threadId === threadId &&
                        sameWorkspacePath(existing.workspacePath, workspacePath)
                      const unchanged = sameOwner && tasksBefore.has(existing.taskId) &&
                        tasksBefore.get(existing.taskId)?.goalStatusObservation === existing.goalStatusObservation
                      if (!unchanged)
                        goalStatusObservation = sameOwner
                          ? (existing.goalStatusObservation ?? { availability: 'unavailable' })
                          : { availability: 'unavailable' }
                    }
                    if (existing && !existing.persisted) {
                      if (includeGoalStatus && goalStatusObservation && existing.serverId === server.id &&
                          existing.threadId === threadId && sameWorkspacePath(existing.workspacePath, workspacePath)) {
                        const observation = goalStatusObservation
                        if (observation !== existing.goalStatusObservation) {
                          this.tasks.set(existing.taskId, {
                            ...existing,
                            goalStatusObservation: observation,
                            goalStatus: observation.availability === 'available' ? observation.status : undefined,
                          })
                        }
                      }
                      continue
                    }
                    const syntheticTaskId = runtimeTaskId(server, threadId)
                    let taskId = existingTaskId ?? syntheticTaskId
                    if (!existingTaskId && this.tasks.has(taskId)) {
                      let suffix = 2
                      while (this.tasks.has(`${syntheticTaskId}:${suffix}`)) suffix += 1
                      taskId = `${syntheticTaskId}:${suffix}`
                    }
                    const { task: hydratedTask, archived } = projectPersistedThread(
                      this, workspace, thread, taskId, existing, goalStatusObservation
                    )
                    // A list refresh has no attempt identity. It must not release an
                    // interrupt waiter or erase streaming text before the terminal arrives.
                    const awaitingInterrupt = this.activeTurnByTask.get(taskId)?.interruptPending
                    if (existing && (tasksBefore.get(existing.taskId)?.task !== existing ||
                        this.pendingTurnStartByTask.has(existing.taskId) || awaitingInterrupt)) {
                      hydratedTask.running = existing.running
                      hydratedTask.turnStatus = existing.turnStatus
                      hydratedTask.runSummary = existing.runSummary
                      hydratedTask.runActivity = existing.runActivity
                      hydratedTask.completedAt = existing.completedAt
                    } else if (!awaitingInterrupt && hydratedTask.runSummary?.mainTurn === 'idle') {
                      const active = this.activeTurnByTask.get(taskId)
                      if (active) {
                        active.complete()
                        this.activeTurnByTask.delete(taskId)
                        this.turnText.delete(`${taskId}:${active.turnId}`)
                        this.turnAttemptIds.delete(`${taskId}:${active.turnId}`)
                      }
                    }
                    this.threadByTask.set(taskId, threadId)
                    this.taskByThread.set(threadKey, taskId)
                    if (archived) {
                      this.tasks.delete(taskId)
                      taskConnectionStatus.clear(this, server.id, taskId)
                      this.archivedTasks.set(taskId, { ...hydratedTask, running: false })
                    } else {
                      this.archivedTasks.delete(taskId)
                      this.tasks.set(taskId, hydratedTask)
                    }
                    // A progressive scan may not yet have reached another copy.
                    if (!target) {
                      const review = this.taskIndexReview.get(threadKey)
                      const projection = this.tasks.get(taskId) ?? this.archivedTasks.get(taskId)
                      if (review && mapped && review.projection === mapped) review.projection = projection
                      else if (!mapped && !review && client.supportsExperimental?.('threadListCompleteness') === true &&
                          client.supportsExperimental?.('threadWorkspaceLookupV1') === true)
                        this.taskIndexReview.set(threadKey, { ambiguous: false, projection })
                    }
                  }
                  // A one-task lookup must never prune or update sibling rows.
                  if (target) return
                  if (includeGoalStatus) {
                    for (const task of this.tasks.values()) {
                      if (!task.persisted && task.serverId === server.id &&
                          sameWorkspacePath(task.workspacePath, workspacePath) &&
                          !seenThreadKeys.has(this.threadKey(server.id, task.threadId)) &&
                          !task.goalStatusObservation) {
                        this.tasks.set(task.taskId, {
                          ...task,
                          goalStatusObservation: { availability: 'unavailable' },
                        })
                      }
                    }
                  }
                  if (!workspace.threadsComplete) return
                  // An older inventory cannot remove tasks created or replaced during its read.
                  for (const task of this.tasks.values()) {
                    const threadKey = this.threadKey(server.id, task.threadId)
                    if (
                      task.serverId !== server.id ||
                      !sameWorkspacePath(task.workspacePath, workspacePath) ||
                      !task.persisted ||
                      task.ephemeral ||
                      tasksBefore.get(task.taskId)?.task !== task ||
                      seenThreadKeys.has(threadKey)
                    )
                      continue
                    if (this.activeTurnByTask.has(task.taskId)) {
                      this.persistedThreadMisses.delete(threadKey)
                      continue
                    }
                    const misses = (this.persistedThreadMisses.get(threadKey) ?? 0) + 1
                    this.persistedThreadMisses.set(threadKey, misses)
                    if (misses < PERSISTED_THREAD_MISS_THRESHOLD) continue
                    this.tasks.delete(task.taskId)
                    taskConnectionStatus.clear(this, server.id, task.taskId)
                    this.threadByTask.delete(task.taskId)
                    this.taskByThread.delete(threadKey)
                    this.taskIndexReview.delete(threadKey)
                    this.persistedThreadMisses.delete(threadKey)
                  }
                  for (const task of this.archivedTasks.values()) {
                    if (
                      task.serverId === server.id &&
                      sameWorkspacePath(task.workspacePath, workspacePath) &&
                      task.persisted &&
                      tasksBefore.get(task.taskId)?.task === task &&
                      !seenThreadKeys.has(this.threadKey(server.id, task.threadId))
                    ) {
                      this.archivedTasks.delete(task.taskId)
                      this.threadByTask.delete(task.taskId)
                      this.taskByThread.delete(this.threadKey(server.id, task.threadId))
                      this.taskIndexReview.delete(this.threadKey(server.id, task.threadId))
                    }
                  }
                },
                workspacePath
              )
        )
      } catch (error) {
        if (cancelled()) return
        // One unavailable target must not hide tasks from the remaining gateway servers.
        workspace.threadsComplete = false
        workspace.threadListIssueCount = Math.max(1, workspace.threadListIssueCount ?? 0)
        workspace.threadListSyncFailed = true
        if (source?.workspace === workspace) throw error
        console.warn(`[KCoder] 无法同步 目标 的持久任务`, safeGatewayFailureDiagnostic(error))
      }
    },
    cancelled
  )
}

export async function loadTaskTranscript(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>
) {
  const address = record(params.address)
  const attachToLiveTurn = params.attachToLiveTurn === true
  const accountCurrent = captureAccountContextRevision()
  captureRequestSessionAddressExpectation(this, params, accountCurrent)
  let generation = this.workspaceScanGeneration
  const requestedTaskId = text(params.taskId) ?? text(address.taskId)
  const taskId = this.resolveTaskId(requestedTaskId)
  const trace = (stage: string) => {
    if (isRuntimeDebugEnabled())
      console.debug('[KCoder Studio] Original transcript readiness', { stage, taskId, attachToLiveTurn })
  }
  trace('task_lookup')
  let indexedTargetScope: string | undefined
  let task = taskId ? (this.tasks.get(taskId) ?? this.archivedTasks.get(taskId)) : undefined
  if (needsTaskIndexReview(this, task) && this.compatibility.isRuntimeTaskId(requestedTaskId)) {
    const indexed = await hydratePersistedTask.call(this, requestedTaskId!, params)
    indexedTargetScope = indexed.targetScope
    // Discovery creates a fresh original binding. A sidebar navigation which
    // preceded that completed binding is not its account/target retirement.
    generation = indexed.generation
    const hydratedTaskId = this.resolveTaskId(requestedTaskId) ?? ''
    task = this.tasks.get(hydratedTaskId) ?? this.archivedTasks.get(hydratedTaskId)
  }
  const threadId = task?.threadId ?? text(params.threadId) ?? text(address.threadId)
  if (!task && requestedTaskId && !this.compatibility.isRuntimeTaskId(requestedTaskId)) {
    return {
      taskId: requestedTaskId,
      messages: [],
      fullContent: true,
      rangeStart: 0,
      rangeEnd: 0,
      hasMoreBefore: false,
      beforeCursor: null,
      hasMoreAfter: false,
      afterCursor: null,
    }
  }
  if (!taskId || !threadId || !task) throw new Error('任务地址不存在或尚未恢复')
  assertTaskIndexOwner(this, task)
  rememberSessionAddressExpectation(this, task, Object.hasOwn(params, 'expectedSessionAddress')
    ? params.expectedSessionAddress : address.expectedSessionAddress, accountCurrent)
  let loadedTask = task
  const server = (await this.servers()).find(item => item.id === loadedTask.serverId)
  if (!server) throw new Error(`任务服务器已不存在：${loadedTask.serverId}`)
  if (this.archivedTasks.has(taskId)) await this.restoreArchivedTaskWorkspace(loadedTask)
  const requestedDevice = text(params.deviceId) ?? text(address.deviceId)
  const requestedThread = text(params.threadId) ?? text(address.threadId)
  // Ordinary task links intentionally omit filesystem paths. Resolve that
  // address from the authenticated index, then fence this exact workspace
  // against target/account changes throughout attachment and history loading.
  const requestedWorkspace =
    text(params.workspacePath) ?? text(address.workspacePath) ?? loadedTask.workspacePath
  const targetScope = hookTargetScope(server)
  if (indexedTargetScope !== undefined && indexedTargetScope !== targetScope)
    throw new Error('LIVE_TRANSCRIPT_ORIGINAL_OWNER_UNAVAILABLE')
  const liveTaskIdentity = {
    serverId: loadedTask.serverId,
    threadId: loadedTask.threadId,
    workspacePath: loadedTask.workspacePath,
  }
  let historyOnly = isHistoryOnlyTask(this, loadedTask)
  const assertLiveScope = (client?: GatewayClient) => {
    assertTaskIndexOwner(this, loadedTask)
    if (!attachToLiveTurn) return
    if (
      this.disposed ||
      this.workspaceScanGeneration !== generation ||
      !accountCurrent(loadedTask.serverId) ||
      (client && !historyOnly && this.clientByTask.get(taskId) !== client)
    ) {
      throw new WorkspaceScanCancelledError('LIVE_TRANSCRIPT_ORIGINAL_OWNER_UNAVAILABLE')
    }
  }
  const assertLiveOwner = async (client?: GatewayClient) => {
    if (!attachToLiveTurn) return
    assertLiveScope(client)
    const currentTask = this.tasks.get(taskId)
    if (
      !requestedTaskId ||
      requestedDevice !== loadedTask.serverId ||
      requestedThread !== loadedTask.threadId ||
      !requestedWorkspace ||
      !sameWorkspacePath(requestedWorkspace, loadedTask.workspacePath) ||
      currentTask?.threadId !== liveTaskIdentity.threadId ||
      currentTask.serverId !== liveTaskIdentity.serverId ||
      !sameWorkspacePath(currentTask.workspacePath, liveTaskIdentity.workspacePath) ||
      (client && !historyOnly && this.appServerDisconnectedClients.has(client))
    )
      throw new Error('LIVE_TRANSCRIPT_ORIGINAL_OWNER_UNAVAILABLE')
    const currentTarget = await this.serverForParams({ deviceId: loadedTask.serverId })
    assertLiveScope(client)
    if (hookTargetScope(currentTarget) !== targetScope)
      throw new Error('LIVE_TRANSCRIPT_ORIGINAL_OWNER_UNAVAILABLE')
  }
  await assertLiveOwner()
  trace('owner_checked')
  let borrowedClient = loadedTask.ephemeral === true || attachToLiveTurn && !historyOnly
  let client: GatewayClient | undefined
  if (attachToLiveTurn && !historyOnly) {
    try { client = await this.readyTaskClient(loadedTask) }
    catch (error) {
      if (!(error instanceof NativeHistoryOnlyError) || !isHistoryOnlyTask(this, loadedTask)) throw error
      historyOnly = true
      borrowedClient = false
    }
  }
  if (!client) client = borrowedClient
    ? this.clientByTask.get(taskId)
    : await this.connectClient(server, 'runtime', loadedTask.workspacePath)
  if (!client) throw new Error('临时会话连接已结束')
  try {
    bindSessionAddressExpectation(this, loadedTask, client)
    trace('client_ready')
    await assertLiveOwner(client)
    if (!borrowedClient && client.supportsThreadResume?.() !== true)
      throw new Error('KCoder app-server 不支持历史会话读取')
  } catch (error) {
    if (!borrowedClient) client.close()
    throw error
  }
  const firstWindow = !text(params.beforeCursor) && !text(params.afterCursor)
  const requestedLimit = Math.trunc(Math.min(Math.max(Number(params.limit) || INITIAL_TRANSCRIPT_LIMIT, 1), INITIAL_TRANSCRIPT_LIMIT))
  const readParams = {
    threadId,
    limit: Math.min(requestedLimit, NATIVE_TRANSCRIPT_PAGE_LIMIT),
    ...(text(params.beforeCursor) ? { beforeCursor: text(params.beforeCursor) } : {}),
  }
  let result: ThreadReadResult | undefined
  let readSucceeded = false
  let reviewEvidenceSupported = false
  let fileCaptureSupported = false
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        result = firstWindow && (params.includeFullContent === true || requestedLimit > NATIVE_TRANSCRIPT_PAGE_LIMIT)
          ? await requestTranscriptWindow(client, threadId, async () => {
              if (this.disposed || !accountCurrent(loadedTask.serverId))
                throw new WorkspaceScanCancelledError('LIVE_TRANSCRIPT_ORIGINAL_OWNER_UNAVAILABLE')
              await assertLiveOwner(client)
            }, params.includeFullContent === true ? 'full' : requestedLimit)
          : await requestTranscriptPage<ThreadReadResult>(client, readParams)
        // A wire reply can overtake asynchronous projection of earlier events.
        // Drain that existing prefix before the live pane resets to this snapshot;
        // otherwise its completed reply can be followed by an old live start.
        if (attachToLiveTurn) await this.notificationQueueByClient.get(client)
        trace('history_received')
        await assertLiveOwner(client)
        reviewEvidenceSupported = client.supportsExperimental?.('turnReviewEvidenceV1') === true
        fileCaptureSupported = client.supportsExperimental?.('turnFileCaptureV1') === true
        readSucceeded = true
        break
      } catch (error) {
        assertLiveScope(client)
        const newlyStartedPersistenceRace =
          loadedTask.persisted === false &&
          error instanceof Error &&
          error.message.toLowerCase().includes('persisted thread not found')
        if (!newlyStartedPersistenceRace) throw error
        if (attempt < 3) {
          await new Promise(resolveDelay => window.setTimeout(resolveDelay, 40 * (attempt + 1)))
        }
      }
    }
  } finally {
    if (!borrowedClient) client.close()
  }
  // thread/start returns the canonical id before the first history snapshot is guaranteed to be
  // visible. The active stream already owns the optimistic/seeded messages, so an empty page is
  // safer than emitting a false transcript failure after the bounded persistence retry.
  result ??= {
    messages: [],
    rangeStart: 0,
    rangeEnd: 0,
    hasMoreBefore: false,
    beforeCursor: null,
  }
  if (readSucceeded && loadedTask.persisted === false) {
    // Reading history may overlap a start/end event. Persist only the metadata
    // flag on the current binding; never restore the pre-read execution state.
    const current = this.tasks.get(taskId)
    if (current?.serverId === loadedTask.serverId && current.threadId === loadedTask.threadId &&
      sameWorkspacePath(current.workspacePath, loadedTask.workspacePath)) {
      loadedTask = current.persisted === true ? current : { ...current, persisted: true }
      this.tasks.set(taskId, loadedTask)
    }
  }
  const rangeStart = Number.isFinite(result.rangeStart) ? Number(result.rangeStart) : 0
  const messages = Array.isArray(result.messages)
    ? result.messages.flatMap<NormalizedRuntimeMessage>((value, index) => {
        const message = record(value)
        const id = text(message.id)
        const peer = isPeerAgentMessage(message)
        const role = peer ? 'peer_agent' : text(message.role)
        const rawContent = typeof message.content === 'string' ? message.content : ''
        if (peer) {
          if (!id || !rawContent) return []
          const timestamp = Number(message.timestampMs)
          const validTimestamp = Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= 8_640_000_000_000_000
          return [{ id, role: 'peer_agent', origin: 'peer_agent', content: rawContent,
            agentMessage: peerAgentMetadata(message, threadId), status: 'completed',
            ...(text(message.turnId) ? { turnId: text(message.turnId) } : {}),
            contentTruncated: message.contentTruncated === true,
            ...(typeof message.contentOriginalChars === 'number' && Number.isSafeInteger(message.contentOriginalChars) &&
              message.contentOriginalChars >= 0 ? { contentOriginalChars: message.contentOriginalChars } : {}),
            messageIndex: rangeStart + index, subtaskId: `${threadId}:history:${rangeStart + index}`,
            createdAt: new Date(validTimestamp ? timestamp : Date.now()).toISOString() }]
        }
        const persistedUserMessage =
          role === 'user'
            ? parsePersistedKCoderUserMessage(rawContent)
            : { content: rawContent, attachments: [], clientMessageId: undefined }
        const structuredAttachments =
          role === 'user' ? parsePersistedKCoderAttachmentBlocks(message.blocks) : []
        const persistedAttachments =
          structuredAttachments.length > 0
            ? structuredAttachments
            : persistedUserMessage.attachments
        const content = persistedUserMessage.content
        const blocks = Array.isArray(message.blocks)
          ? message.blocks
              .filter(value => !isPersistedKCoderAttachmentBlock(value))
              .map(value => {
                const rawBlock = record(value)
                const hasImages =
                  Array.isArray(rawBlock.outputImages) || rawBlock.outputImagesOmitted === true
                const block = { ...rawBlock }
                const nativeCallId = text(rawBlock.id) ?? text(rawBlock.tool_use_id)
                block.webSources = nativeCallId
                  ? normalizeWebSources(rawBlock.webSources, {
                      threadId: loadedTask.threadId ?? undefined,
                      turnId: text(message.turnId) ?? undefined,
                      attemptId: text(message.attemptId) ?? undefined,
                      toolCallId: nativeCallId,
                    })
                  : undefined
                if (hasImages) {
                  block.tool_output = toolObservationOutput({
                    ...rawBlock,
                    output: rawBlock.tool_output ?? rawBlock.toolOutput,
                  })
                  delete block.toolOutput
                  delete block.outputImages
                  delete block.outputImagesOmitted
                }
                const blockId = text(block.id) ?? text(block.tool_use_id)
                const interrupted = blockId
                  ? this.interruptedBackgroundToolByKey.get(`${taskId}\0${blockId}`)
                  : undefined
                const missingResult = block.recovery_reason === 'result_unavailable'
                const recoveredBlock = interrupted
                  ? {
                      ...block,
                      status: 'error',
                      tool_output: interrupted.output,
                      toolOutput: interrupted.output,
                    }
                  : missingResult
                    ? {
                        ...block,
                        status: 'result_unrecorded',
                        tool_output: i18n.t('common:runtimeRecovery.toolResultUnavailable'),
                      }
                    : block
                if (text(recoveredBlock.type) !== 'file_changes') {
                  return interrupted || missingResult || hasImages ? recoveredBlock : value
                }
                const fileChanges = record(
                  recoveredBlock.fileChanges ?? recoveredBlock.file_changes
                )
                if (!text(fileChanges.artifact_id)) {
                  return interrupted || missingResult || hasImages ? recoveredBlock : value
                }
                const normalized = { ...fileChanges, device_id: loadedTask.serverId }
                return {
                  ...recoveredBlock,
                  fileChanges: normalized,
                  file_changes: normalized,
                }
              })
          : []
        const reviewEvidence = reviewEvidenceSupported && role === 'assistant'
          ? normalizeReviewEvidence(message.reviewEvidence, {
              threadId,
              turnId: text(message.turnId) ?? undefined,
              attemptId: text(message.attemptId) ?? undefined,
            })
          : undefined
        if (
          !id ||
          !role ||
          (!content &&
            blocks.length === 0 &&
            !reviewEvidence &&
            persistedAttachments.length === 0 &&
            !['cancelled', 'failed'].includes(text(message.status) ?? ''))
        )
          return []
        const timestamp = Number(message.timestampMs)
        const validTimestamp =
          Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= 8_640_000_000_000_000
        return [
          {
            id,
            ...(persistedUserMessage.clientMessageId
              ? { clientMessageId: persistedUserMessage.clientMessageId }
              : text(message.clientMessageId)
                ? { clientMessageId: text(message.clientMessageId) }
                : {}),
            ...(text(message.turnId) ? { turnId: text(message.turnId) } : {}),
            ...(reviewEvidence && { reviewEvidence }),
            ...(fileCaptureSupported && {
              fileChangesCapture: normalizeTurnFileCapture(message.fileChangesCapture, {
                threadId,
                turnId: text(message.turnId) ?? undefined,
                attemptId: text(message.attemptId) ?? undefined,
              }),
            }),
            role,
            content,
            ...(persistedAttachments.length > 0
              ? {
                  attachments: persistedAttachments.map((attachment, attachmentIndex) => ({
                    id: -((rangeStart + index + 1) * 1_000 + attachmentIndex + 1),
                    filename: attachment.filename,
                    file_size: attachment.fileSize,
                    mime_type: attachment.mimeType,
                    status: 'ready',
                    file_extension: attachment.filename.includes('.')
                      ? `.${attachment.filename.split('.').at(-1)}`
                      : '',
                    created_at: new Date(validTimestamp ? timestamp : Date.now()).toISOString(),
                    local_path: attachment.path,
                    local_preview_url: attachment.path,
                    runtime_device_id: loadedTask.serverId,
                    runtime_thread_id: threadId,
                    runtime_workspace_path: loadedTask.workspacePath,
                  })),
                }
              : {}),
            ...(blocks.length > 0 ? { blocks } : {}),
            contentTruncated: message.contentTruncated === true,
            contentOriginalChars:
              typeof message.contentOriginalChars === 'number'
                ? message.contentOriginalChars
                : undefined,
            messageIndex: rangeStart + index,
            subtaskId: `${threadId}:history:${rangeStart + index}`,
            status: text(message.status) || 'done',
            ...(text(message.error) ? { error: text(message.error) } : {}),
            ...(text(message.errorType) ? { errorType: text(message.errorType) } : {}),
            attemptId: text(message.attemptId) ?? undefined,
            continuedByAttemptId: text(message.continuedByAttemptId) ?? undefined,
            providerFailure: decodeProviderFailure(
              message.providerFailure ?? message.provider_failure
            ),
            createdAt: new Date(validTimestamp ? timestamp : Date.now()).toISOString(),
          },
        ]
      })
    : []
  const running = historyOnly ? undefined : transcriptSnapshotRunning(result.thread, loadedTask.running)
  const interruptedTurnRecoveryV1 =
    readSucceeded && !historyOnly && attachToLiveTurn && running === false &&
    !readParams.beforeCursor && !text(params.afterCursor) &&
    !this.activeTurnByTask.has(taskId) && !this.pendingTurnStartByTask.has(taskId) &&
    this.clientByTask.get(taskId) === client
      ? readInterruptedTurnRecovery(client, loadedTask)
      : undefined
  return {
    taskId,
    ...(readSucceeded && requestedTaskId === taskId ? { resolvedAddress: {
      deviceId: loadedTask.serverId,
      taskId,
      threadId: loadedTask.threadId,
      workspacePath: loadedTask.workspacePath,
      runtimeHandle: loadedTask.runtimeHandle,
    } } : {}),
    workspacePath: loadedTask.workspacePath,
    runtime: loadedTask.runtime,
    ...(historyOnly ? { historyReadOnly: true } : {}),
    ...(interruptedTurnRecoveryV1 ? { interruptedTurnRecoveryV1 } : {}),
    running,
    title: loadedTask.title,
    contextUsage: isThreadContextUsage(result.contextUsage)
      ? { ...result.contextUsage, modelContextWindow: result.contextUsage.modelContextWindow ?? 0 }
      : undefined,
    messages,
    fullContent:
      result.hasMoreBefore !== true && !messages.some(message => message.contentTruncated === true),
    historyReset: result.historyReset === true,
    rangeStart,
    rangeEnd: Number.isFinite(result.rangeEnd)
      ? Number(result.rangeEnd)
      : rangeStart + messages.length,
    hasMoreBefore: result.hasMoreBefore === true,
    beforeCursor: text(result.beforeCursor),
    hasMoreAfter: false,
    afterCursor: null,
  }
}
