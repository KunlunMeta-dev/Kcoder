import type { RuntimeGoalStatus, RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'

export type RuntimeTaskExecutionPhase = 'unknown' | 'idle' | 'starting' | 'running' | 'stopping'

export type RuntimeTaskTurnPhase = 'idle' | 'submitting' | 'awaiting' | 'streaming'

/** Ephemeral UI observation measured on this Studio client's monotonic clock. */
export interface LocalTurnWait {
  clientMessageId: string
  startedAt: number
  turnId?: string
}

export interface RuntimeTaskLifecycleState {
  address: RuntimeTaskAddress
  task: RuntimeTaskSummary | null
  executionPhase: RuntimeTaskExecutionPhase
  turnPhase: RuntimeTaskTurnPhase
  activeTurnId: string | null
  localTurnWait?: LocalTurnWait
  activeBackgroundAgents: ReadonlySet<string>
  goalStatus: RuntimeGoalStatus | null
  continuable: boolean
  unread: boolean
  expectedExecutorRunning: boolean | null
  expectedActivityWatermark: number | null
}

export interface RuntimeTaskLifecycleDerivedState {
  executionKnown: boolean
  /** Main execution only. A detached child never occupies the composer. */
  isForegroundRunning: boolean
  /** Aggregate activity for navigation, unread state and owner retention. */
  isRunning: boolean
  isTurnActive: boolean
  isThinking: boolean
  isBusy: boolean
  canSend: boolean
  canQueue: boolean
  shouldShowSidebarRunning: boolean
  shouldShowUnread: boolean
}

export interface RuntimeTaskLifecycleSnapshot {
  key: string
  address: RuntimeTaskAddress
  task: RuntimeTaskSummary | null
  execution: {
    phase: RuntimeTaskExecutionPhase
    known: boolean
    running: boolean
  }
  turn: {
    phase: RuntimeTaskTurnPhase
    active: boolean
    id?: string
    localWait?: LocalTurnWait
  }
  goalStatus: RuntimeGoalStatus | null
  continuable: boolean
  unread: boolean
  derived: RuntimeTaskLifecycleDerivedState
}

export type RuntimeTaskLifecycleEvent =
  | {
      type: 'executor_snapshot_received'
      address: RuntimeTaskAddress
      task: RuntimeTaskSummary
    }
  | { type: 'send_requested'; activityWatermark?: number; localWait?: LocalTurnWait }
  | { type: 'send_accepted'; localWait?: LocalTurnWait }
  | { type: 'send_rejected'; activityWatermark?: number; clientMessageId?: string }
  | { type: 'stop_requested' }
  | { type: 'stop_rejected' }
  | { type: 'executor_started' }
  | { type: 'executor_settled'; activityWatermark?: number }
  | { type: 'turn_started'; turnId?: string }
  | { type: 'turn_settled'; turnId?: string; activityWatermark?: number }
  | { type: 'background_reset' }
  | { type: 'background_activity'; agentId: string; status: string }
  | { type: 'turn_recovered'; streaming: boolean }
  | { type: 'goal_status_received'; goalStatus: RuntimeGoalStatus | null }
  | { type: 'marked_read' }
  | { type: 'marked_unread' }

export interface RuntimeTaskLifecycleStoreSnapshot {
  version: number
  tasks: ReadonlyMap<string, RuntimeTaskLifecycleSnapshot>
  runningTaskKeys: ReadonlySet<string>
  unreadTaskKeys: ReadonlySet<string>
}
