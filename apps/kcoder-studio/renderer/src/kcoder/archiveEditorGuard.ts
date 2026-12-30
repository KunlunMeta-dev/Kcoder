import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkspaceFileEditorNavigation } from '@/types/workspace-files'

const editors = new Set<{ key: string; request?: WorkspaceFileEditorNavigation['request'] }>()
const identity = (address: RuntimeTaskAddress) => JSON.stringify([address.deviceId, address.taskId])

export function registerDirtyEditor(
  address: RuntimeTaskAddress,
  request?: WorkspaceFileEditorNavigation['request']
) {
  const entry = { key: identity(address), request }
  editors.add(entry)
  return () => {
    editors.delete(entry)
  }
}

export function dirtyEditor(address: RuntimeTaskAddress) {
  const key = identity(address)
  return [...editors].find(item => item.key === key)
}
