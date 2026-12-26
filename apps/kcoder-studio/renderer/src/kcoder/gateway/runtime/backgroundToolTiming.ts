import { decodeBackgroundToolTiming } from '../../../../../shared/backgroundToolTiming'
import { emitRuntimeEvent as emit } from '../../gatewayServiceBridge'
import { isBackgroundToolTiming } from '../../../../../shared/generated/contractGuards.mjs'
import { EXECUTOR_EVENT } from './contracts'

/** Do not parse a shell's stdout or create an agent to infer a detached timer. */
export async function emitToolTiming(
  raw: unknown,
  threadId: string,
  owner: { taskId: string; deviceId: string; subtaskId: string; turnId?: string; attemptId?: string }
) {
  if (!isBackgroundToolTiming(raw) || raw.run.parentSessionId !== threadId || !raw.toolCallId.trim()) return
  const { toolCallId: blockId, run } = raw
  const backgroundTiming = decodeBackgroundToolTiming({
    jobId: run.agentId, runId: run.runId, status: raw.status,
    startedAtMs: raw.startedAtMs, completedAtMs: raw.completedAtMs,
  })
  if (!backgroundTiming) return
  await emit(EXECUTOR_EVENT, {
    event: 'response.block.updated',
    payload: { ...owner, data: { blockId, updates: { backgroundTiming } } },
  })
}
