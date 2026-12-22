import { useMemo } from 'react'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { createExecutorClientForWorkbenchServices } from '@/features/workbench/workbenchServices'
import type { GroupPlanTaskService } from './groupPlanTask'

/** The workbench's own runtime task path, so a handed-off plan is an ordinary task. */
export function useGroupPlanTaskService(): GroupPlanTaskService | undefined {
  const { services, state, openRuntimeTask, refreshWorkLists } = useWorkbench()
  const teamId = state.defaultTeam?.id
  return useMemo(() => {
    let executor
    try {
      executor = createExecutorClientForWorkbenchServices(services)
    } catch {
      return undefined
    }
    return {
      teamId: teamId ?? 0,
      createTask: request => executor.runtime.createRuntimeTask(request),
      sendToTask: request => executor.runtime.sendRuntimeMessage(request),
      async openTask(address) {
        await openRuntimeTask(address)
        // The accepted address is sufficient to open; unrelated list reads may be slow.
        void refreshWorkLists().catch(() => undefined)
      },
    }
  }, [services, teamId, openRuntimeTask, refreshWorkLists])
}
