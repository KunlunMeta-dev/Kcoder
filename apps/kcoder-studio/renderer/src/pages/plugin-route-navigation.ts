import { openGroupChatList } from '@/features/group-chat/groupChatReview'
import { groupWorkspaceTarget } from '@/features/group-chat/groupWorkspaceTarget'
import { buildRuntimeTaskRoute, navigateTo } from '@/lib/navigation'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchState } from '@/types/workbench'

type OpenRuntimeTask = (address: RuntimeTaskAddress) => Promise<void>

export function createPluginRouteRuntimeTaskOpener(openRuntimeTask: OpenRuntimeTask) {
  return async (address: RuntimeTaskAddress) => {
    await openRuntimeTask(address)
    navigateTo(buildRuntimeTaskRoute(address))
  }
}

export function createPluginRouteGroupChatOpener(state: WorkbenchState) {
  return groupWorkspaceTarget(state).token ? openGroupChatList : undefined
}
