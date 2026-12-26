import { workspacePathKey } from '@/lib/workspace-path-identity'
import { isStandaloneThreadListResult } from '../../../../../shared/generated/contractGuards.mjs'
import type { StandaloneThreadSummary } from '../../../../../shared/generated/contracts'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { runtimeTaskId, type GatewayTask, type GatewayWorkspaceDescriptor } from './contracts'
import type { GatewayRuntimeCore } from './core'

// Recognize the layout produced by createConversationWorkspace on the target.
// Only consider paths supplied by the current Gateway or an owned task. A
// directory name alone never establishes a thread or grants access to it.
export function generatedConversationPath(path: string): boolean {
  if (path.length > 2048 || path !== path.trim() || /\p{Cc}/u.test(path)) return false
  const normalized = workspacePathKey(path)
  if (!/^(?:\/|[A-Z]:\/)/.test(normalized) || normalized.split('/').some(part => part === '.' || part === '..'))
    return false
  return /\/Documents\/KCoder\/\d{4}-\d{2}-\d{2}\/[a-z0-9][a-z0-9-]{0,19}-[a-z0-9]{8}$/.test(normalized)
}

export type StandaloneIndex = { items: StandaloneThreadSummary[]; issueCount: number }

export interface ListedWorkspace {
  deviceId: string
  workspacePath: string
  workspaceKind?: string
  tasks?: GatewayTask[]
  error?: string
}

// Use the same list snapshot for title searches and batch selection. Callers
// still resolve each original thread before any operation.
export function unboundChatRows(
  runtime: Pick<GatewayRuntimeCore, 'tasks' | 'archivedTasks'>,
  workspaces: ListedWorkspace[]
): GatewayTask[] {
  return workspaces.flatMap(row => row.workspaceKind === 'chat' && !row.error
    ? (row.tasks ?? []).filter(task => task.serverId === row.deviceId &&
      workspacePathKey(task.workspacePath) === workspacePathKey(row.workspacePath) &&
      !runtime.tasks.has(task.taskId) && !runtime.archivedTasks.has(task.taskId))
    : [])
}

export async function readStandaloneIndex(
  client: Pick<GatewayClient, 'request'>,
  cancelled: () => boolean,
  searchQuery?: string
): Promise<StandaloneIndex | undefined> {
  const cursors = new Set<string>()
  const ids = new Set<string>()
  const items: StandaloneThreadSummary[] = []
  let cursor: string | undefined
  let scanned = 0
  let issueCount = 0
  try {
    // A search page can inspect at most eight transcript heads. Account for
    // both the initial directory scan and the smaller publication pages.
    const maxPages = searchQuery ? 1024 + 16_384 / 8 : 1024
    for (let page = 0; page < maxPages; page++) {
      if (cancelled()) return undefined
      const result = await client.request<unknown>('thread/standalone/list', {
        limit: 64, ...(cursor ? { cursor } : {}), ...(searchQuery ? { searchQuery } : {}),
      })
      if (cancelled()) return undefined
      if (!isStandaloneThreadListResult(result) ||
          (result.completeness === 'complete' && (result.issueCount || result.nextCursor)) ||
          !Number.isSafeInteger(result.scannedProjects) || result.scannedProjects > 64 ||
          !Number.isSafeInteger(result.issueCount)) throw new Error('Invalid standalone page')
      scanned += result.scannedProjects
      if (scanned > 16_384 || items.length + result.items.length > 16_384) throw new Error('Standalone index too large')
      for (const row of result.items) {
        if (ids.has(row.threadId) || !generatedConversationPath(row.workspacePath) ||
            !Number.isSafeInteger(row.updatedAtMs) || !Number.isFinite(new Date(row.updatedAtMs).getTime())) {
          throw new Error('Invalid standalone row')
        }
        ids.add(row.threadId)
        items.push(row)
      }
      issueCount = Math.max(issueCount, result.issueCount)
      cursor = result.nextCursor ?? undefined
      if (!cursor) return { items, issueCount: Math.max(issueCount, Number(result.completeness === 'partial')) }
      if (cursors.has(cursor)) throw new Error('Repeated standalone cursor')
      cursors.add(cursor)
    }
  } catch {
    if (cancelled()) return undefined
  }
  // A broken optional index must not hide confirmed project conversations.
  return { items: [], issueCount: 1 }
}

// Display rows never enter the live task map. Direct reads, resumption and
// mutations must bind to the original Native thread independently.
export function standaloneRows(
  runtime: Pick<GatewayRuntimeCore, 'tasks' | 'archivedTasks'>,
  workspace: GatewayWorkspaceDescriptor,
  archived: boolean
) {
  const groups = new Map<string, GatewayTask[]>()
  const { server, standaloneIndex } = workspace
  if (!standaloneIndex || !workspace.available) return []
  for (const item of standaloneIndex.items) {
    const taskId = runtimeTaskId(server, item.threadId)
    if (Boolean(item.archivedAt) !== archived || runtime.tasks.has(taskId) || runtime.archivedTasks.has(taskId)) continue
    const key = workspacePathKey(item.workspacePath)
    const tasks = groups.get(key) ?? []
    tasks.push({
      taskId, threadId: item.threadId, workspacePath: item.workspacePath, serverId: server.id,
      title: item.title?.trim() || item.threadId, persisted: true, running: false, runtime: 'kcoder',
      createdAt: item.updatedAtMs, updatedAt: item.updatedAtMs, runtimeHandle: { threadId: item.threadId },
    })
    groups.set(key, tasks)
  }
  const pinned = new Map(workspace.pinnedTaskIds.map((id, position) => [id, position]))
  return [...groups.values()].map(tasks => ({
    workspacePath: tasks[0].workspacePath, workspaceKind: 'chat' as const,
    workspaceSource: 'local' as const, deviceId: server.id, deviceName: server.label,
    deviceStatus: server.status ?? 'online', available: true, label: server.label,
    threadsComplete: standaloneIndex.issueCount === 0, threadListIssueCount: standaloneIndex.issueCount,
    tasks: tasks.map(task => ({
      ...task, pinned: pinned.has(task.threadId), pinnedOrder: pinned.get(task.threadId) ?? null,
      runtimeHandle: { ...task.runtimeHandle, standalonePreview: true },
    })),
  }))
}
