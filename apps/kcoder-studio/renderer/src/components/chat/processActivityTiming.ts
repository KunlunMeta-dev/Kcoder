import { isActiveToolCallStatus } from '@wegent/chat-core'
import type { ProcessingBlock } from '@/types/workbench'

export function hasLiveBackgroundTool(block: ProcessingBlock): boolean {
  if (block.type !== 'tool' || block.status === 'unknown' || block.status === 'error' ||
      block.backgroundTiming?.status !== 'running') return false
  const output = block.toolOutput
  const status = output && typeof output === 'object' && 'status' in output ? output.status : undefined
  return status !== 'paused' && status !== 'interrupted' && status !== 'cancelled' && status !== 'failed'
}

/** Group wall time spans its first event through its last receipt, including parallel calls. */
export function processActivityTiming(
  blocks: readonly ProcessingBlock[],
  thinkingActive: boolean,
): { running: boolean; startedAt?: number; completedAt?: number } {
  const validTime = (value: number | undefined): value is number =>
    value !== undefined && Number.isFinite(value) && value >= 0
  const running = blocks.some(block => hasLiveBackgroundTool(block) ||
    (isActiveToolCallStatus(block.status) && (block.type !== 'thinking' || thinkingActive)))
  const starts = blocks.map(block => block.type === 'tool' && block.backgroundTiming
    ? block.backgroundTiming.startedAtMs : block.createdAt)
  const startedAt = starts.length && starts.every(validTime) ? Math.min(...starts) : undefined
  const ends = blocks.map((block, index) => {
    const end = block.type === 'tool' && block.backgroundTiming
      ? block.backgroundTiming.completedAtMs : block.completedAt
    return validTime(end) && end >= starts[index] ? end : undefined
  })
  const completedAt = !running && ends.length && ends.every(validTime) ? Math.max(...ends) : undefined
  return { running, startedAt, completedAt }
}
