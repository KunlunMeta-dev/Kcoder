import { useMemo, useState } from 'react'
import type { RuntimeTaskCreateRequest } from '@/types/api'
import type { KnowledgeServerComposerTarget } from './knowledgeServerSession'

type InitialSelection = NonNullable<RuntimeTaskCreateRequest['initialKnowledgeHubSelection']>
type DraftSelection = InitialSelection & { ownerKey: string }

/** Keep unsent choices in this workbench window, including while creation is being reconciled. */
export function useKnowledgeServerDraftStore() {
  const [value, setValue] = useState<DraftSelection | null>(null)
  return useMemo(() => ({ value, setValue }), [value])
}

export type KnowledgeServerDraftStore = ReturnType<typeof useKnowledgeServerDraftStore>

export function knowledgeServerDraftControls(
  target: KnowledgeServerComposerTarget | undefined,
  draftKey: string | undefined,
  projectId: number | null,
  deviceWorkspaceId: number | null,
  store: KnowledgeServerDraftStore | undefined
) {
  if (!target || target.taskId !== null || !draftKey || !store) return { target }
  const ownerKey = JSON.stringify([target.ownerKey, draftKey, projectId, deviceWorkspaceId])
  const chosen = store.value?.ownerKey === ownerKey ? store.value : null
  const editor: KnowledgeServerComposerTarget = {
    ...target,
    ownerKey,
    draftSelection: chosen?.selection ?? [],
    onDraftSelectionChange(selection) {
      if (!target.isCurrent()) return
      store.setValue(selection.length ? { ownerKey, deviceId: target.serverId, selection } : null)
    },
  }
  return {
    target: editor,
    initialSelection: chosen ? { deviceId: chosen.deviceId, selection: chosen.selection } : undefined,
    // A late acknowledgement must not clear a newer edit or a different draft.
    consume: () => store.setValue(current => current === chosen ? null : current),
  }
}
