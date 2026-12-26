import type {
  RuntimeAdditionalContext,
  RuntimeExecutionModes,
  RuntimeGoal,
  RuntimeTaskAddress,
  RuntimeTaskCreateRequest,
} from '@/types/api'

export interface WorkbenchPaneSessionOptions {
  currentRuntimeTask: RuntimeTaskAddress | null
  channelInboxVisible?: boolean
  feedbackOwnerScope?: string
  feedbackDeviceId?: string
}

export interface SendRequestUserInputResponseOptions {
  appendUserMessage?: boolean
  forceDefaultCollaborationMode?: boolean
}

export interface RuntimePaneSendOptions extends RuntimeExecutionModes {
  /** Only the still-active voice call may bind a new client input before dispatch. */
  bindVoiceInput?: import('@/features/voice/useDuplexVoice').BindVoiceInput
  computerUse?: import('@/types/api').RuntimeComputerUseAuthorization
  onExecutionModeAccepted?: () => void
  guideWhenBusy?: boolean
  interruptWhenBusy?: boolean
  additionalContext?: RuntimeAdditionalContext
  initialKnowledgeHubSelection?: RuntimeTaskCreateRequest['initialKnowledgeHubSelection']
  onInitialKnowledgeSelectionAccepted?: () => void
  onRuntimeTaskCreated?: (address: RuntimeTaskAddress) => void
}

export interface SendRuntimeMessageOptions {
  computerUse?: import('@/types/api').RuntimeComputerUseAuthorization
  appendLocalMessage?: boolean
}

export interface LoadedTranscriptRange {
  start: number
  end: number
}

export interface RuntimeTaskLoadTarget {
  key: string
  identityKey: string
  address: RuntimeTaskAddress
}

export interface PendingRuntimeGoalState {
  creationPending?: boolean
  goal: RuntimeGoal
  targetKey: string | null
  targetIdentityKey: string | null
}

export interface GuidanceSplitBoundary {
  prefix: string
}
