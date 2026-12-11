import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { requestWorkflowComposerIntent, type WorkflowComposerIntent } from './useWorkflowComposerIntent'

type WorkflowRunDraft = NonNullable<WorkflowComposerIntent['run']> & {
  deviceId: string
  workspacePath: string
}

/** Open the target's ordinary composer only after the workspace open is accepted. */
export async function openWorkflowRunDraft(
  openWorkspace: (deviceId: string, workspacePath: string) => Promise<void>,
  run: WorkflowRunDraft
) {
  const accountIsCurrent = captureAccountContextRevision()
  await openWorkspace(run.deviceId, run.workspacePath)
  if (!accountIsCurrent(run.deviceId)) return false
  requestWorkflowComposerIntent({ active: false, run })
  return true
}
