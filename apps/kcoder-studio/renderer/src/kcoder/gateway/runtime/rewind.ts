import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { isContract } from '../../../../../shared/generated/validator.mjs'
import { isThreadRewindPreviewResult, isThreadRollbackResult } from '../../../../../shared/generated/contractGuards.mjs'
import { record, text } from './contracts'
import type { GatewayRuntimeCore } from './core'
import { requestResidentTask } from './threadResidency'

export async function rewindTask(
  this: GatewayRuntimeCore, params: Record<string, unknown>, apply: boolean,
) {
  const { taskId, task, client } = await this.taskConnection(params)
  const address = record(params.address)
  const handle = record(address.runtimeHandle)
  const workspace = text(address.workspacePath)
  const threadId = task.threadId
  const ids = [address.threadId, handle.threadId, handle.sessionId, handle.thread_id, handle.session_id]
  if (address.deviceId !== task.serverId || this.resolveTaskId(text(address.taskId)) !== taskId ||
      (workspace && !sameWorkspacePath(workspace, task.workspacePath)) ||
      ids.some(id => text(id) && text(id) !== threadId)) throw new Error('REWIND_SOURCE_CHANGED')
  if (this.activeTurnByTask.has(taskId)) throw new Error('REWIND_BUSY')
  if (client.supportsExperimental?.('threadRewindV1') !== true) throw new Error('REWIND_UNAVAILABLE')
  const wire = {
    threadId,
    ...(params.turn == null ? {} : { turn: params.turn }),
    ...(params.beforeTurn == null ? {} : { beforeTurn: params.beforeTurn }),
    ...(params.previewId == null ? {} : { previewId: params.previewId }),
  }
  if (!isContract(apply ? 'ThreadRewindApplyParams' : 'ThreadRewindPreviewParams', wire)) {
    throw new Error('REWIND_INVALID_SELECTION')
  }
  const method = apply ? 'thread/rewind/apply' : 'thread/rewind/preview'
  const connection = client.diagnosticConnection?.connectionId
  const response = await requestResidentTask(this, task, client, current => {
    if (current.supportsExperimental?.('threadRewindV1') !== true) throw new Error('REWIND_UNAVAILABLE')
    if (this.activeTurnByTask.has(taskId)) throw new Error('REWIND_BUSY')
    return connection && current.requestOnConnection
      ? current.requestOnConnection<unknown>(connection, method, wire)
      : current.request<unknown>(method, wire)
  }, { retry: !apply })
  if (!apply) {
    if (!isThreadRewindPreviewResult(response) || response.threadId !== threadId) {
      throw new Error('REWIND_INVALID_PREVIEW')
    }
    return response
  }
  if (!isThreadRollbackResult(response) || response.threadId !== threadId ||
      response.turn !== params.turn || (!response.failedFiles && !response.removedMessages)) {
    throw new Error('REWIND_UNCONFIRMED')
  }
  return response
}
