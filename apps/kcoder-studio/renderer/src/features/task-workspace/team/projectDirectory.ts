import type { ProjectList, ProjectRow } from '@/kcoder/gateway/runtime/teamProjects'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { workspaceStop } from './workspaceStop'

export type DirectoryRow = ProjectRow & { retained?: boolean; progressStale?: boolean }
export type Directory = Omit<ProjectList, 'projects'> & { projects: DirectoryRow[] }
export type ProjectFilter = 'current' | 'running' | 'attention' | 'archived'

export function directoryRun(row: DirectoryRow, deviceId: string, workspacePath: string) {
  const { overview } = row
  const run = overview?.run
  if (
    !run ||
    row.archived ||
    row.archiveUnknown ||
    row.retained ||
    row.progressStale ||
    row.deviceId !== deviceId ||
    !sameWorkspacePath(row.workspacePath, workspacePath) ||
    row.workId !== overview.workId ||
    row.threadId !== overview.threadId ||
    !row.workId.startsWith('team-project-') ||
    !['mixed', 'workspace'].includes(overview.mode) ||
    !['running', 'paused', 'unknown', 'stopping'].includes(run.state) ||
    typeof run.canStop !== 'boolean' ||
    !Number.isSafeInteger(run.graphRevision) ||
    run.graphRevision < 1 ||
    ![run.graphId, run.runId].every(
      id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(id)
    )
  )
    return
  return run
}

export type DirectoryRun = NonNullable<ReturnType<typeof directoryRun>>

export function directoryStop(row: DirectoryRow, run: DirectoryRun) {
  const { deviceId, workspacePath, threadId, workId } = row
  const { graphId, graphRevision } = run
  return workspaceStop({ deviceId, workspacePath, threadId, workId, graphId, graphRevision })
}

export function matchesProject(row: DirectoryRow, filter: ProjectFilter) {
  if (filter === 'archived') return row.archived
  if (row.archived) return false
  if (filter === 'running') return row.overview?.active
  if (filter === 'attention') return (row.overview?.attention ?? 0) > 0
  return true
}

export function withProgress(row: DirectoryRow, overview: ProjectRow['overview']): DirectoryRow {
  if (overview) return { ...row, overview, progressStale: false }
  return row.overview ? { ...row, progressStale: true } : row
}

// Keep the position of previously loaded rows while the refreshed scan is
// partial. A complete scan retires any rows it did not rediscover.
export function mergeDirectory(
  previous: Directory | undefined,
  page: ProjectList,
  append = false
): Directory {
  if (
    !previous?.supported ||
    !page.supported ||
    !sameWorkspacePath(previous.workspacePath, page.workspacePath)
  )
    return page
  const incomplete = page.incomplete || (append && previous.incomplete)
  const remaining = new Map(page.projects.map(row => [row.workId, row]))
  const projects: DirectoryRow[] = []
  for (const old of previous.projects) {
    const row = remaining.get(old.workId)
    if (row) {
      remaining.delete(row.workId)
      if (row.threadId !== old.threadId || row.deviceId !== old.deviceId) {
        projects.push(row)
        continue
      }
      const current = row.archiveUnknown ? { ...row, archived: old.archived } : row
      projects.push(
        page.canOverview && !row.overview && old.overview
          ? { ...current, overview: old.overview, progressStale: true }
          : current
      )
    } else if (append && !old.retained) {
      projects.push(old)
    } else if (incomplete || page.nextCursor) {
      projects.push({ ...old, retained: true })
    }
  }
  projects.push(...remaining.values())
  return { ...page, incomplete, projects }
}
