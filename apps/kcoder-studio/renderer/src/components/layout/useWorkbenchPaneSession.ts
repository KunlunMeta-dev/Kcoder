import type { WorkbenchPaneSessionOptions } from './pane/sessionTypes'
import { useTranslation } from '@/hooks/useTranslation'
import { useCallback } from 'react'
import { recordTaskIndexReadFailure, taskIndexNotice } from '@/features/workbench/runtimeTaskConflict'
import type { RuntimeTaskAddress } from '@/types/api'
import { usePaneComposer } from './pane/usePaneComposer'
import { usePaneDiagnostics } from './pane/usePaneDiagnostics'
import { usePaneGoal } from './pane/usePaneGoal'
import { usePaneInteractions } from './pane/usePaneInteractions'
import { usePaneQueueControls } from './pane/usePaneQueueControls'
import { usePaneQueueDispatch } from './pane/usePaneQueueDispatch'
import { usePaneRestore } from './pane/usePaneRestore'
import { usePaneSend } from './pane/usePaneSend'
import { usePaneState } from './pane/usePaneState'
import { usePaneSubscription } from './pane/usePaneSubscription'
import { usePaneTranscript } from './pane/usePaneTranscript'
export {
  filterBufferedTranscriptActions,
  reconcileRuntimeConversationMessages,
  transcriptSettlesLatestSeededTurn,
} from './pane/paneMessageReducer'
export { requestUserInputAnswerScopeKey } from './pane/sessionIdentity'

export function useWorkbenchPaneSession(options: WorkbenchPaneSessionOptions) {
  const { t } = useTranslation('chat')
  const state = usePaneState(options)
  const { lifecycleStore } = state
  const reportViewFailure = useCallback((address: RuntimeTaskAddress, error: unknown) => {
    recordTaskIndexReadFailure(lifecycleStore, address, error)
  }, [lifecycleStore])
  const restored = usePaneRestore(state)
  const subscribed = usePaneSubscription(restored)
  const transcript = usePaneTranscript(subscribed)
  const sending = usePaneSend(transcript)
  const interactions = usePaneInteractions(sending)
  const queueDispatch = usePaneQueueDispatch(interactions)
  const composer = usePaneComposer(queueDispatch)
  const queueControls = usePaneQueueControls(composer)
  const goals = usePaneGoal(queueControls)
  const diagnostics = usePaneDiagnostics(goals)
  const {
    currentRuntimeTask,
    getRuntimeSessionModes,
    queuedMessages,
    queuedMessagesPaused,
    guidanceMessages,
    codeCommentContexts,
    hasCodeCommentDrafts,
    input,
    error,
    setError,
    errorRecovery,
    transcriptError,
    retryRuntimeTranscript,
    setInput,
    answeredRequestUserInputIds,
    requestUserInputAliasTrackerRef,
    transcriptLoading,
    historyReadOnly,
    indexConflict,
    interruptedTurnRecovery,
    canContinueInterruptedTurn,
    interruptedTurnRecoveryNeedsReceipt,
    continueInterruptedTurn,
    transcriptHasMoreBefore,
    transcriptLoadingMoreBefore,
    transcriptLoadingFullContent,
    transcriptFullContent,
    loadedTranscriptRanges,
    turnNavigation,
    subagentStatuses,
    taskPlan,
    taskPlanStale,
    goalDraftActive,
    goalDraftMode,
    steerSubagent,
    readSubagentArtifact,
    channelThread,
    channelTurnOwned,
    paneStatus,
    goal,
    loadMoreTranscriptBefore,
    loadTranscriptTurnNavigationItem,
    loadTranscriptGap,
    loadFullTranscript,
    retryFailedMessageInPane,
    sendRequestUserInputResponse,
    editLastUserMessageInPane,
    ignoreRequestUserInput,
    loadFullTranscriptForExport,
    send,
    addCodeComment,
    clearCodeComments,
    cancelQueuedMessage,
    checkQueuedMessage,
    resumeQueuedMessages,
    resumeQueuedMessagesWithInput,
    clearQueuedMessages,
    reorderQueuedMessages,
    editQueuedMessage,
    sendQueuedAsGuidance,
    interruptAndSendQueued,
    compactionActive,
    compactContext,
    setCurrentGoal,
    cancelGoalDraft,
    editCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    shortenCurrentWait,
    pauseCurrentResponse,
    clearCurrentGoal,
    cancelGuidanceMessage,
    goalContinuing,
    loadedSessionMode,
    loadedSessionTemplate,
  } = diagnostics
  return {
    getRuntimeSessionModes,
    workflowDefinitionId:
      loadedSessionMode?.taskId === currentRuntimeTask?.taskId
        ? loadedSessionMode?.workflowDefinitionId
        : undefined,
    sessionMode:
      loadedSessionMode?.taskId === currentRuntimeTask?.taskId
        ? loadedSessionMode?.mode
        : undefined,
    sessionTemplateBinding:
      loadedSessionTemplate?.taskId === currentRuntimeTask?.taskId
        ? (loadedSessionTemplate?.binding ?? null)
        : null,
    messages: indexConflict ? [] : channelThread.messages,
    channelInbox: indexConflict ? null : channelThread.pending,
    channelTurnOwned,
    queuedMessages: indexConflict ? [] : queuedMessages,
    queuedMessagesPaused,
    guidanceMessages,
    codeCommentContexts,
    hasCodeCommentDrafts,
    input,
    setInput,
    error: indexConflict ? t(taskIndexNotice(indexConflict)) : error ?? transcriptError,
    errorRecovery: !indexConflict && error ? errorRecovery : undefined,
    onRetryError: indexConflict || (!error && transcriptError) ? retryRuntimeTranscript : undefined,
    retryingError: Boolean(indexConflict || (!error && transcriptError)) && transcriptLoading,
    reportError: setError,
    reportViewFailure,
    status: paneStatus,
    sending: paneStatus.isSubmitting,
    waitingForAssistant: paneStatus.isWaitingForAssistantIndicator,
    answeredRequestUserInputIds,
    requestUserInputAliasTrackerRef,
    transcriptLoading,
    historyReadOnly,
    taskIndexConflict: Boolean(indexConflict),
    interruptedTurnRecovery,
    canContinueInterruptedTurn,
    interruptedTurnRecoveryNeedsReceipt,
    continueInterruptedTurn,
    transcriptHasMoreBefore,
    transcriptLoadingMoreBefore,
    transcriptLoadingFullContent,
    transcriptFullContent,
    loadedTranscriptRanges,
    turnNavigation,
    subagentStatuses,
    steerSubagent,
    readSubagentArtifact,
    goal,
    goalContinuing,
    taskPlan,
    taskPlanStale,
    goalDraftActive,
    goalDraftMode,
    loadMoreTranscriptBefore,
    loadFullTranscript,
    loadFullTranscriptForExport,
    loadTranscriptTurnNavigationItem,
    loadTranscriptGap,
    send,
    retryFailedMessage: retryFailedMessageInPane,
    editLastUserMessage: editLastUserMessageInPane,
    sendRequestUserInputResponse,
    ignoreRequestUserInput,
    addCodeComment,
    clearCodeComments,
    cancelQueuedMessage,
    checkQueuedMessage,
    resumeQueuedMessages,
    resumeQueuedMessagesWithInput,
    clearQueuedMessages,
    reorderQueuedMessages,
    sendQueuedAsGuidance,
    interruptAndSendQueued,
    editQueuedMessage,
    cancelGuidanceMessage,
    pauseCurrentResponse,
    shortenCurrentWait,
    compactionActive,
    compactContext,
    setCurrentGoal,
    cancelGoalDraft,
    editCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
  }
}
export type WorkbenchPaneSession = ReturnType<typeof useWorkbenchPaneSession>
