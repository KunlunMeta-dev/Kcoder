import { useEffect, useRef, useState } from 'react'
import { LOCAL_USER } from '@/api/local/localSession'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'
import { hasRuntimeTransport } from '@/lib/runtime-transport'
import type { WorkbenchState } from '@/types/workbench'
import { pendingInputAccountScope, writeComposerDraft } from './pendingInputStorage'
import { workbenchModelTarget } from './workbenchModelTarget'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'

interface BlankScope {
  key: string
  deviceId?: string
  recover: boolean
  storageKey: string | null
  accountScope: string | null
}

/**
 * The pane generation changes for a new task. Selecting a different workspace
 * within that pane must return to the last draft owned by that workspace.
 * Keep private account and path data out of the UI and diagnostic scope keys.
 */
export function useWorkbenchComposerScope(
  state: WorkbenchState,
  userId: number,
  inputs: Readonly<Record<string, string>>
) {
  const { currentRuntimeTask, standaloneChatKey: generation } = state
  const modelTarget = workbenchModelTarget(state)
  const { deviceId, workspacePath } = modelTarget
  const projectId = state.currentProject?.id ?? null
  // Keep the original local address. Signed-in users need their own slot.
  const blankAddress = [projectId, workspacePath ?? null]
  if (userId !== LOCAL_USER.id) blankAddress.push(userId)
  const composerDraftKey = deviceId
    ? `${deviceId}:${currentRuntimeTask?.taskId ?? `blank:${JSON.stringify(blankAddress)}`}`
    : null
  const composerDraftAccountScope = composerDraftKey ? pendingInputAccountScope(composerDraftKey) : null
  const hostedDraft = !isKCoderGatewayPage() && !hasRuntimeTransport() && !composerDraftAccountScope
  const owner = hostedDraft ? JSON.stringify([userId]) : JSON.stringify([
    userId, composerDraftKey, composerDraftAccountScope,
    // Unresolved workspaces cannot borrow another project's in-memory draft.
    !composerDraftKey ? [projectId, state.selectedDeviceWorkspaceId] : null,
  ])
  const [drafts, setDrafts] = useState(() => ({
    generation: 0,
    nextId: 0,
    byOwner: new Map<string, BlankScope>(),
  }))
  const fresh = generation !== drafts.generation
  let selected = drafts.byOwner.get(owner)
  if (!currentRuntimeTask && (fresh || !selected)) {
    // A fresh chat can be seeded by the skill or plugin action before rendering.
    selected = {
      key: fresh || drafts.nextId === 0 ? `blank:${generation}` : `blank:workspace:${drafts.nextId}`,
      deviceId,
      recover: !fresh,
      storageKey: composerDraftKey,
      accountScope: composerDraftAccountScope,
    }
    setDrafts({
      generation,
      nextId: drafts.nextId + 1,
      byOwner: new Map(drafts.byOwner).set(owner, selected),
    })
  } else if (fresh) {
    // The submitted blank has become a task, not a new blank in another workspace.
    setDrafts({ ...drafts, generation })
  }

  // Submit may clear the input in the same render that opens the provisional
  // task. Save changed drafts even when hidden, but only their latest generation.
  const saved = useRef({ inputs, byOwner: drafts.byOwner })
  useEffect(() => {
    const previous = saved.current
    saved.current = { inputs, byOwner: drafts.byOwner }
    for (const [owner, scope] of drafts.byOwner) {
      const content = inputs[scope.key]
      const reset = !scope.recover && previous.byOwner.get(owner) !== scope
      if (!reset && previous.inputs[scope.key] === content) continue
      if (scope.storageKey && scope.accountScope && pendingInputAccountScope(scope.storageKey) === scope.accountScope)
        writeComposerDraft(scope.storageKey, content ?? '', 'window')
    }
  }, [drafts.byOwner, inputs])

  function invalidateBlankDrafts(targetId: string) {
    const retired = new Set<string>()
    for (const scope of drafts.byOwner.values()) {
      if (scope.deviceId === targetId) retired.add(scope.key)
    }
    if (retired.size) setDrafts(current => ({
      ...current,
      byOwner: new Map([...current.byOwner].filter(([, scope]) => scope.deviceId !== targetId)),
    }))
    return retired
  }
  return {
    modelTarget,
    composerDraftKey,
    composerDraftAccountScope,
    hostedDraft,
    projectChatScopeKey: currentRuntimeTask ? getRuntimeTaskChatScopeKey(currentRuntimeTask) : selected!.key,
    canRecoverComposerDraft: Boolean(currentRuntimeTask || selected?.recover),
    invalidateBlankDrafts,
  }
}
