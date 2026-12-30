import type {
  Attachment,
  CodexMemoryCitation,
  CodexReference,
  DeviceInfo,
  ModelOptions,
  ProjectWithTasks,
  RuntimeAdditionalContext,
  RuntimeContextUsage,
  RuntimeSendRequest,
  RuntimeTaskAddress,
  RuntimeTurnNavigationItem,
  RuntimeWorkListResponse,
  Team,
  TurnFileChangesSummary,
  User,
} from './api'
import type {
  BaseWorkbenchProcessingBlock,
  WorkbenchMessage as CoreWorkbenchMessage,
  WorkbenchMessageRole,
  WorkbenchMessageStatus,
  WorkbenchFileChangesBlock,
  WorkbenchPlanBlock,
  WorkbenchProcessingBlock,
  WorkbenchThinkingBlock,
  WorkbenchTextBlock,
  WorkbenchToolBlock,
  WorkbenchToolBlockStatus,
} from '@wegent/chat-core'
import type { CodeCommentContext } from './workspace-files'

export type MessageRole = WorkbenchMessageRole
export type MessageStatus = WorkbenchMessageStatus

export type ToolBlockStatus = WorkbenchToolBlockStatus

export type BaseProcessingBlock = BaseWorkbenchProcessingBlock

export type ToolBlock = WorkbenchToolBlock & {
  /** Show captured arguments and output even for tools that normally collapse to path summaries. */
  recordedDetails?: boolean
}

export type ThinkingBlock = WorkbenchThinkingBlock

export type TextBlock = WorkbenchTextBlock

export type PlanBlock = WorkbenchPlanBlock

export type FileChangesBlock = WorkbenchFileChangesBlock<TurnFileChangesSummary>

export type ProcessingBlock = Exclude<WorkbenchProcessingBlock<TurnFileChangesSummary>, WorkbenchToolBlock> | ToolBlock

export type MessageSource = NonNullable<CoreWorkbenchMessage['source']>

export type RuntimeWorkbenchMessageStatus = WorkbenchMessageStatus | 'cancelled'

export type RuntimeSubagentStatusState = 'running' | 'paused' | 'done' | 'interrupted'

export interface RuntimeSubagentStatus {
  retainedRuns?: number
  retainedRunLimit?: number
  capacityWarning?: boolean
  id: string
  agentId: string
  agentPath: string
  agentName: string
  status: RuntimeSubagentStatusState
  kind?: string
  steerStatus?: string
  steerMessageId?: string
  appliedSteerMessageIds?: string[]
  observedSteerMessageIds?: string[]
  clientMessageId?: string
  updatedAtMs?: number | null
}

export type WorkbenchMessage = Omit<
  CoreWorkbenchMessage<Attachment, TurnFileChangesSummary>,
  'blocks'
> & {
  blocks?: ProcessingBlock[]
  /** Presence marks a low-trust peer message, even when its source metadata is unreadable. */
  peerAgent?: import('../../../shared/peerAgentMessage').PeerAgentMessageMetadata | null
  runtimeMessageIndex?: number | null
  turnId?: string | null
  runtimeStatus?: RuntimeWorkbenchMessageStatus | null
  completedAt?: string | number | null
  stoppedNotice?: boolean | null
  /** A continuation was accepted for this failed attempt; retain its failure facts. */
  continuationAccepted?: boolean
  attemptId?: string
  /** Identifies a read-only process displayed without a runtime turn or attempt. */
  processPresentationId?: string
  continuedByAttemptId?: string
  /** Historical re-submission: points to the later response without erasing this failure. */
  retriedByMessageId?: string
  runtimeGoalRequest?: boolean | null
  runtimeGuidance?: boolean | null
  previousInputAtMs?: number
  runtimeGuidanceSplitBefore?: boolean | null
  runtimeGuidanceContinuation?: boolean | null
  codeComments?: CodeCommentContext[] | null
  references?: CodexReference[] | null
  memoryCitations?: CodexMemoryCitation[] | null
}

export type QueuedMessageStatus = 'queued' | 'sending' | 'failed' | 'unknown' | 'accepted' | 'running' | 'completed' | 'execution_failed' | 'interrupted' | 'applied'
export type GuidanceMessageStatus = 'sending' | 'queued' | 'applied' | 'expired' | 'failed'

export interface QueuedWorkbenchMessage {
  deliveryMode?: 'guidance'
  attachments?: Attachment[]
  /** Direct submissions share receipt tracking without becoming queued work. */
  directSubmission?: boolean
  turnId?: string
  /** Subagent command identity assigned when a local queue item is dispatched. */
  subagentClientMessageId?: string
  cancelRequested?: boolean
  id: string
  content: string
  status: QueuedMessageStatus
  createdAt: string
  error?: string
  notice?: string
}

export interface RuntimePaneQueuedMessage extends QueuedWorkbenchMessage {
  ownerKey?: string
  channelBusyRetryAt?: number
  interruptedTurnRecoveryV1?: RuntimeSendRequest['interruptedTurnRecoveryV1']
  modelSelectionMode?: RuntimeSendRequest['modelSelectionMode']
  turnMode?: RuntimeSendRequest['turnMode']
  displayContent?: string
  codeComments?: CodeCommentContext[]
  modelId?: string
  modelType?: RuntimeSendRequest['modelType']
  modelOptions?: ModelOptions
  runtimeGoalRequest?: boolean
  additionalContext?: RuntimeAdditionalContext
}

export interface GuidanceWorkbenchMessage {
  id: string
  content: string
  status: GuidanceMessageStatus
  createdAt: string
  error?: string
}

export interface RuntimePaneTranscript {
  resolvedAddress?: RuntimeTaskAddress
  historyReadOnly?: boolean
  interruptedTurnRecoveryV1?: import('../../../shared/interruptedTurnRecovery').InterruptedTurnRecoveryV1
  historyReset?: boolean
  messages: WorkbenchMessage[]
  running?: boolean
  contextUsage?: RuntimeContextUsage | null
  turnNavigation?: RuntimeTurnNavigationItem[]
  fullContent?: boolean
  rangeStart?: number | null
  rangeEnd?: number | null
  hasMoreBefore?: boolean
  beforeCursor?: string | null
  hasMoreAfter?: boolean
  afterCursor?: string | null
}

export interface RuntimePaneTranscriptLoadOptions {
  limit?: number
  beforeCursor?: string | null
  afterCursor?: string | null
  refresh?: boolean
  includeFullContent?: boolean
}

export type RuntimeTranscriptLoader = (
  address: RuntimeTaskAddress,
  options?: RuntimePaneTranscriptLoadOptions
) => Promise<RuntimePaneTranscript>

export type CloudWorkCheckKey = 'teams' | 'devices' | 'runtimeWork'
export type CloudWorkCheckStatus = 'idle' | 'syncing' | 'available' | 'empty' | 'unavailable'
export type CloudWorkAvailability = 'idle' | 'syncing' | 'available' | 'empty' | 'unavailable'
export type CloudSyncTrigger =
  'bootstrap' | 'manual-refresh' | 'cloud-connection' | 'device-event' | 'runtime-event' | 'poll'
export type CloudRuntimeAvailability =
  'idle' | 'syncing' | 'ready' | 'partial' | 'stale' | 'unavailable'
export type SyncCheckStateStatus = 'idle' | 'syncing' | 'success' | 'empty' | 'failed' | 'stale'

export interface SyncCheckState {
  status: SyncCheckStateStatus
  updatedAt: string | null
  error: string | null
}

export interface CloudRuntimeSnapshot {
  revision: number
  devices: DeviceInfo[]
  runtimeWork: RuntimeWorkListResponse
  teams: Team[]
  fetchedAt: string | null
  checks: Record<CloudWorkCheckKey, SyncCheckState>
}

export interface CloudRuntimeState {
  availability: CloudRuntimeAvailability
  current: CloudRuntimeSnapshot | null
  lastGood: CloudRuntimeSnapshot | null
  inFlightRevision: number | null
  lastTrigger: CloudSyncTrigger | null
  nextRevision: number
}

export interface CloudWorkStatus {
  availability: CloudWorkAvailability
  checks: Record<CloudWorkCheckKey, CloudWorkCheckStatus>
  error: string | null
  updatedAt: string | null
}

export interface ExpertTaskSelection {
  deviceId: string
  workspacePath: string
  reference: import('../../../shared/generated/contracts').AgentDefinitionRef
  title: string
}
export interface ExpertTaskDraft extends ExpertTaskSelection {
  draftKey: number
  projectId?: number | null
  entry?: 'expert' | 'task'
}
export type SelectDraftExpert = (
  expert: ExpertTaskSelection | null,
  owner: { draftKey: number; projectId: number | null }
) => void

export interface WorkbenchState {
  expertDraft?: ExpertTaskDraft | null
  user: User | null
  defaultTeam: Team | null
  projects: ProjectWithTasks[]
  devices: DeviceInfo[]
  runtimeWork: RuntimeWorkListResponse | null
  currentProject: ProjectWithTasks | null
  currentRuntimeTask: RuntimeTaskAddress | null
  standaloneChatKey: number
  selectedDeviceWorkspaceId: number | null
  pendingProjectWorkspaceProjectId: number | null
  standaloneDeviceId: string | null
  standaloneWorkspacePath: string | null
  isBootstrapping: boolean
  error: string | null
}
