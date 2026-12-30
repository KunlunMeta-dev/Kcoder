import { useEffect, useEffectEvent, type Dispatch, type SetStateAction } from 'react'
import { requestLocalExecutor, subscribeLocalExecutorEvents } from '@/host/localExecutor'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { validTeamChange } from '@/kcoder/gateway/runtime/teamChanges'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { withProgress, type Directory, type DirectoryRow } from './projectDirectory'

// Hints from already attached sessions invalidate only the affected projects.
// No directory scan, session attachment or idle polling is needed here.
export function useProjectListEvents(
  enabled: boolean,
  deviceId: string,
  list: Directory | undefined,
  setList: Dispatch<SetStateAction<Directory | undefined>>
) {
  const workspacePath = enabled && list?.events ? list.workspacePath : undefined
  const currentRows = useEffectEvent(() => list?.projects ?? [])
  useEffect(() => {
    if (!workspacePath) return
    const account = captureAccountContextRevision()
    const controller = new AbortController()
    const current = () => account(deviceId) && !controller.signal.aborted
    const pending = new Set<string>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let reading = false
    const schedule = () => {
      if (current() && !reading && !timer && pending.size) timer = setTimeout(refresh, 250)
    }
    const refresh = async () => {
      timer = undefined
      if (!current()) return
      const ids = Array.from(pending).slice(0, 32)
      for (const id of ids) pending.delete(id)
      const rows = currentRows().filter(row => ids.includes(row.workId))
      if (!rows.length) return schedule()
      reading = true
      const items = await requestLocalExecutor<NonNullable<DirectoryRow['overview']>[]>(
        'runtime.teamProjects',
        {
          action: 'overview',
          deviceId,
          workspacePath,
          projects: rows.map(({ threadId, workId }) => ({ threadId, workId })),
        },
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]) }
      ).catch(() => [])
      if (!current()) return
      // A manual refresh or archive may replace individual rows mid-request.
      setList(
        previous =>
          previous && {
            ...previous,
            projects: previous.projects.map(row =>
              rows.includes(row)
                ? withProgress(
                    row,
                    items.find(item => item.workId === row.workId && item.threadId === row.threadId)
                  )
                : row
            ),
          }
      )
      reading = false
      schedule()
    }
    const subscription = subscribeLocalExecutorEvents(({ event, payload }) => {
      if (
        !current() ||
        event !== 'response.team.changed' ||
        payload.deviceId !== deviceId ||
        typeof payload.workspacePath !== 'string' ||
        !sameWorkspacePath(payload.workspacePath, workspacePath)
      )
        return
      const change = payload.change
      if (
        !validTeamChange(change) ||
        !currentRows().some(
          row => row.workId === change.workId && row.threadId === change.threadId && !row.archived
        )
      )
        return
      pending.add(change.workId)
      schedule()
    }).catch(() => undefined)
    return () => {
      controller.abort()
      clearTimeout(timer)
      void subscription.then(unlisten => unlisten?.())
    }
  }, [deviceId, setList, workspacePath])
}
