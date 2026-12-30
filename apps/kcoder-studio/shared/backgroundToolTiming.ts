import type { BackgroundToolStatus } from './generated/contracts'

/** A native run clock is separate from the completed launch tool's receipt. */
export interface BackgroundToolTiming {
  jobId: string
  runId: string
  status: BackgroundToolStatus
  startedAtMs: number
  completedAtMs?: number
}

const validTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000

export function decodeBackgroundToolTiming(value: unknown): BackgroundToolTiming | undefined {
  if (!value || typeof value !== 'object') return
  const { jobId, runId, status, startedAtMs, completedAtMs } = value as Record<string, unknown>
  if (typeof jobId !== 'string' || !jobId.trim() || typeof runId !== 'string' || !runId.trim() ||
    !validTime(startedAtMs)) return
  if (status === 'running') return completedAtMs === undefined ? { jobId, runId, status, startedAtMs } : undefined
  if ((status === 'completed' || status === 'failed' || status === 'interrupted') &&
    validTime(completedAtMs) && completedAtMs >= startedAtMs)
    return { jobId, runId, status, startedAtMs, completedAtMs }
}
