import { useTaskViewAttachment } from '@/kcoder/useTaskViewAttachment'
import { RewindDialog } from './RewindDialog'
import { useTaskReviewContext } from '@/features/task-comparison/useTaskReviewContext'
import { WorkspaceHtmlPreviewContext } from '@/features/workbench/workspaceHtmlPreviewContext'
import { EnvironmentTaskReview } from '@/features/task-comparison/EnvironmentTaskReview'
import { composerInputHistoryScope } from '@/components/chat/composer/composerInputHistory'
import { ComposerLayoutTransition } from '@/components/chat/composer/ComposerLayoutTransition'
import { ApprovalActivityScope } from '@/components/chat/ApprovalActivity'
import { ConversationWidgetsProvider } from '@/components/chat/widgets/ConversationWidgetsProvider'
import { PANE_RESIZE_HANDLE } from '../useHorizontalPaneResize'
import {
  ScrollableMessageArea,
  type TranscriptNavigationControl,
} from '@/components/chat/ScrollableMessageArea'
import { WorkspaceMarkdownImageLoaderContext } from '@/components/chat/workspaceMarkdownImageLoaderContext'
import { WorkbenchMainHeaderPortal } from '@/components/topnav/TitlebarActionsPortal'
import { PageLoadingState } from '../PageLoadingState'
import { runtimeProjectLabel } from '@/kcoder/gatewayServerLabel'
import { cn } from '@/lib/utils'
import { Suspense, lazy, memo, useEffect, useRef, useState } from 'react'
import { BufferedChatInput } from '../BufferedChatInput'
import { DesktopEmptyTaskLauncher } from '../DesktopEmptyTaskLauncher'
import { TaskExpertControl } from '@/features/experts/TaskExpertControl'
import { DesktopTopBar } from '../DesktopTopBar'
import { DeviceStatusPrompt } from '../DeviceStatusPrompt'
import { MigrationFirstUseLauncher } from '@/features/migration-first-use/MigrationFirstUseLauncher'
import { SubagentStatusIndicator } from '../SubagentStatusIndicator'
import { requestOpenCloudDeviceSettings } from '../workbenchShellEvents'
import { RightWorkspacePanel } from '../workspace-panels/RightWorkspacePanel'
import { MemoizedBottomWorkspacePanel } from './PaneBottomPanel'
import { PaneComposer } from './PaneComposer'
import {
  DESKTOP_MESSAGE_LIST_CLASS,
  DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS,
  DESKTOP_STICKY_COMPOSER_FOOTER_CLASS,
  RIGHT_PANEL_HANDLE_TRANSITION_CLASS,
  RIGHT_PANEL_SHELL_TRANSITION_CLASS,
  RIGHT_PANEL_WIDTH_TRANSITION_CLASS,
} from './paneLayoutStyles'
import { PaneOverlays } from './PaneOverlays'
import { type DesktopWorkbenchPaneProps } from './types'
import { RetainedPage } from '../retainedPages'
import { usePaneChrome } from './usePaneChrome'
import { usePaneCloudBindings } from './usePaneCloudBindings'
import { usePaneIdentity } from './usePaneIdentity'
import { usePanePanelActions } from './usePanePanelActions'
import { usePaneSlashActions } from './usePaneSlashActions'
import { NativeSlashTerminalDialog } from './NativeSlashTerminalDialog'
import { usePaneWorkspacePanels } from './usePaneWorkspacePanels'
import { usePaneWorkspaceResources } from './usePaneWorkspaceResources'
import { DeferredWorkflowExecutionCanvas as WorkflowExecutionCanvas } from '@/features/workflows/DeferredWorkflowExecutionCanvas'
import { EvolutionConversationProvider } from '@/kcoder/evolution/EvolutionConversationProvider'

const WorkflowConversationCanvas = lazy(() =>
  import('@/features/workflows/WorkflowConversationCanvas').then(module => ({
    default: module.WorkflowConversationCanvas,
  }))
)

export const DesktopWorkbenchPane = memo(function DesktopWorkbenchPane(
  props: DesktopWorkbenchPaneProps
) {
  const identity = usePaneIdentity(props)
  const cloudBindings = usePaneCloudBindings(identity)
  const workspacePanels = usePaneWorkspacePanels(cloudBindings)
  const workspaceResources = usePaneWorkspaceResources(workspacePanels)
  const panelActions = usePanePanelActions(workspaceResources)
  const taskReviewOperations = useTaskReviewContext(
    panelActions.currentRuntimeTask,
    panelActions.paneSession.sessionTemplateBinding?.id
  )
  const reviewScope = JSON.stringify([
    panelActions.currentRuntimeTask?.deviceId,
    panelActions.currentRuntimeTask?.taskId,
    taskReviewOperations?.owner.scope,
  ])
  const [reviewOpenScope, setReviewOpenScope] = useState<string | null>(null)
  useEffect(
    () => setReviewOpenScope(null),
    [reviewScope, panelActions.paneActive, panelActions.workbenchVisible]
  )
  useTaskViewAttachment(
    panelActions.currentRuntimeTask,
    panelActions.workbenchVisible,
    panelActions.currentRuntimeTaskSummary?.optimistic === true,
    panelActions.paneSession.reportViewFailure
  )
  const chrome = usePaneChrome(panelActions, () => setReviewOpenScope(reviewScope))
  const model = chrome
  const transcriptNavigationRef = useRef<TranscriptNavigationControl | null>(null)
  const slashProjectChat = model.projectChatWithModelSelectorSignal
  const slash = usePaneSlashActions(
    model.currentRuntimeTask,
    model.runtimeWork,
    model.currentProject?.id,
    model.paneActive && model.workbenchVisible &&
      !model.paneSession.historyReadOnly && !model.workflowComposerIntent?.active,
    {
      session: model.paneSession,
      target: model.composerWorkspaceTarget,
      isGateway: model.isGateway,
      openDiff: model.workspaceTarget && model.loadEnvironmentDiff
        ? model.openDefaultEnvironmentChangesReview : undefined,
      contextUsage: model.projectChat.contextUsage,
      integrations: {
        openTemporaryChat: model.openTemporaryChatTab,
        permission: {
          value: slashProjectChat.selectedModelOptions.kcoderPermissionMode,
          set: mode => slashProjectChat.setSelectedModelOption('kcoderPermissionMode', mode),
          disabled: model.paneIsBusy || slashProjectChat.isOptionsLocked,
        },
        subagents: {
          statuses: model.subagentWorkspaceHost.statuses,
          open: model.subagentWorkspaceHost.openAgent,
          close: model.subagentWorkspaceHost.workspace?.onClose,
        },
        transcript: transcriptNavigationRef,
        openDiagnostics: model.currentRuntimeTask && model.isGateway
          ? () => model.setFeedbackDialogOpen(true)
          : undefined,
      },
    }
  )
  const {
    subagentWorkspaceHost,
    workflowComposerIntent,
    workbenchVisible,
    sidebarCollapsed,
    sidebarResizing,
    workspaceSessionApi,
    paneActive,
    background,
    workspaceFileApi,
    upgradingDevices,
    upgradeDevice,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    forkCurrentRuntimeTask,
    services,
    t,
    currentRuntimeTask,
    currentProject,
    turnNavigationPortalTarget,
    setTurnNavigationPortalTarget,
    environmentInfoTransitionEnabled,
    paneSession,
    workflowScope,
    activeWorkflow,
    activeWorkflowKey,
    onWorkflowDirtyChange,
    runtimeTaskTitle,
    submitPaneInput,
    visibleCloudMentionCandidates,
    cloudProjectMentionCandidates,
    handleSelectCloudProject,
    workspaceProject,
    workspaceTarget,
    fileWorkspaceTargetError,
    loadEnvironmentDiff,
    isBootstrapping,
    devices,
    runtimeTaskWorkspacePath,
    loadWorkspaceMarkdownImage,
    rightPanelOpen,
    rightPanelView,
    setEmbeddedBrowserUrl,
    embeddedBrowserOpenRequest,
    workspaceBrowserDocument,
    temporaryChatInitialInputsRef,
    temporaryChatAutoSubmitTabsRef,
    bottomPanelOpenByKey,
    openFileRequest,
    fileNavigationScope,
    fileCommentController,
    fileEditorNavigation,
    commitFileOpenRequest,
    cancelFileOpenRequest,
    setHasPreviousTurnReview,
    isGateway,
    workbenchMainRef,
    workbenchScrollRef,
    workbenchContentWidth,
    setEnvironmentInfoPanelRef,
    reviewState,
    rightSplitChatWidth,
    rightSplitResizing,
    handleRightSplitResizeStart,
    workflowNarrow,
    workflowPaneExists,
    workflowCanvasVisible,
    workflowSplit,
    workflowNarrowShown,
    closeWorkflowCanvas,
    chatColumnWidth,
    environmentInfoDocked,
    environmentInfoOpen,
    rightPanelShellWidth,
    chatContentResizing,
    embeddedBrowserLabel,
    activeDeviceId,
    settingsTemplateBadge,
    settingsTemplatePicker,
    nativeLocalBrowser,
    canOpenRuntimeBrowser,
    effectiveWorkspaceTarget,
    fileWorkspaceTargets,
    composerWorkspaceTarget,
    fileWorkspaceTarget,
    canBrowseFiles,
    effectiveRightPanelTabs,
    shouldRenderRightPanel,
    preferLocalWorkspaceTerminal,
    bottomPanelWorkspaceKey,
    bottomPanelContextsToRender,
    previousTurnReviewRef,
    paneMessages,
    pendingRequestUserInput,
    rightPanelPlanContent,
    paneQueuedMessages,
    paneGuidanceMessages,
    paneIsBusy,
    setModelSelectorOpenSignal,
    pendingModelRetryRef,
    setProjectMenuOpenSignal,
    setProjectMenuAnchorElement,
    hasConversation,
    hasMainBackground,
    canEditLastUserMessage,
    composerSupportsGoal,
    noStandaloneCompatibleDevice,
    composerDisabled,
    inlineComposerDisabledReason,
    projectChatWithModelSelectorSignal,
    emptyProjectWork,
    selectTaskSuggestion,
    selectRightPanelTab,
    addSelectionToConversation,
    askSelectionInSidebar,
    openAssistantPlan,
    closeRightPanelTab,
    openReviewFromDiffLoader,
    selectReviewView,
    selectFilesView,
    selectFileWorkspaceTarget,
    selectBrowserView,
    selectTerminalView,
    selectChatView,
    selectPlanView,
    openWorkspaceFileFromMessage,
    openHtmlContentFromMessage,
    openLocalSkillFile,
    refreshReview,
    reviewViewOptions,
    invalidateRollbackReview,
    fileChangesDiffPreviewDisabledSubtaskId,
    pauseCurrentResponse,
    shortenCurrentWait,
    shortenWaitAvailable,
    compactCurrentContext,
    setCurrentGoal,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
    closeBottomPanelContext,
    handleTerminalTabsEmpty,
    paneTaskTitle,
    showPageTopBar,
    hasSubagentStatuses,
    topRightActions,
    gatewayMainHeaderContent,
  } = model
  const composerWork = hasConversation ? model.paneProjectWork : emptyProjectWork
  return (
    <RetainedPage open={paneActive && workbenchVisible}>
    <WorkspaceHtmlPreviewContext.Provider value={openHtmlContentFromMessage}>
    <main
      ref={workbenchMainRef}
      className={cn(
        'absolute inset-x-0 bottom-0 flex min-w-0 flex-1 flex-col overflow-hidden',
        hasMainBackground ? 'bg-background/20' : 'bg-background',
        'transition-[margin] duration-[300ms] ease-[cubic-bezier(0.16,1,0.3,1)]',
        sidebarResizing && 'transition-none',
        'top-0',
        !isGateway && 'mt-1.5 rounded-xl border border-border/60 shadow-[0_3px_16px_rgba(0,0,0,0.04)]'
      )}
    >
      <ComposerLayoutTransition
        active={paneActive && workbenchVisible && !chatContentResizing}
        scopeKey={JSON.stringify([activeDeviceId, effectiveWorkspaceTarget?.path])}
        chromeKey={JSON.stringify([hasConversation, composerWork?.isGitProject,
          composerWork?.branchLoading, composerWork?.executionModeLocked,
          projectChatWithModelSelectorSignal.isModelSelectionReady])}
      >
      {/* Portals escape the hidden cached pane, so only the visible active pane may own the header. */}
      {gatewayMainHeaderContent && paneActive && workbenchVisible ? (
        <WorkbenchMainHeaderPortal>{gatewayMainHeaderContent}</WorkbenchMainHeaderPortal>
      ) : null}
      <>
        {!isGateway && (
          <div
            data-testid="workspace-panel-floating-actions"
            className="pointer-events-auto absolute right-8 top-1.5 z-popover flex shrink-0 items-center gap-1"
          >
            {topRightActions}
          </div>
        )}
        {showPageTopBar && (
          <DesktopTopBar
            testId="workbench-topbar"
            className={cn(
              'absolute left-0 top-0 z-chrome h-11 overflow-visible border-b border-border/50 pr-7',
              background.imagePath && background.inTopBar ? 'bg-background/20' : 'bg-background/95',
              isGateway && sidebarCollapsed ? 'pl-[14rem]' : 'pl-4',
              rightSplitResizing || workflowSplit.resizing
                ? 'transition-none'
                : RIGHT_PANEL_WIDTH_TRANSITION_CLASS
            )}
            style={{ width: chatColumnWidth }}
          />
        )}
        {paneTaskTitle}
      </>
      <div className="relative flex min-h-0 flex-1 overflow-visible">
        <div
          ref={setTurnNavigationPortalTarget}
          data-testid="message-turn-navigation-overlay"
          className={cn(
            'pointer-events-none absolute bottom-0 left-0 z-popover',
            showPageTopBar ? 'top-11' : 'top-0'
          )}
          style={{ width: chatColumnWidth }}
        />
        <div
          ref={workbenchScrollRef}
          data-testid="desktop-workbench-content"
          inert={workflowNarrowShown || undefined}
          aria-hidden={workflowNarrowShown || undefined}
          className={cn(
            'relative grid h-full min-w-0 flex-none grid-cols-[minmax(0,1fr)_auto]',
            hasConversation ? 'overflow-x-hidden overflow-y-auto' : 'overflow-hidden',
            rightSplitResizing || workflowSplit.resizing
              ? 'transition-none'
              : RIGHT_PANEL_WIDTH_TRANSITION_CLASS,
            showPageTopBar && 'pt-11'
          )}
          style={{ width: chatColumnWidth }}
        >
          {isBootstrapping ? (
            <div className="flex min-w-0 flex-1" data-testid="desktop-workbench-loading" />
          ) : hasConversation ? (
            <div className={cn('relative min-h-0 min-w-0 flex-1', hasSubagentStatuses && 'pt-12')}>
              <ApprovalActivityScope>
              <EvolutionConversationProvider address={currentRuntimeTask}>
                <ConversationWidgetsProvider
                  address={currentRuntimeTask}
                  messages={paneMessages}
                  onSendPrompt={text =>
                    paneSession.setInput(
                      paneSession.input.trim() ? `${paneSession.input}\n\n${text}` : text
                    )
                  }
                >
                  <WorkspaceMarkdownImageLoaderContext.Provider value={loadWorkspaceMarkdownImage}>
                    <ScrollableMessageArea
                      peerMessageAddress={currentRuntimeTask ?? undefined}
                      messages={paneMessages}
                      loading={paneSession.transcriptLoading}
                      isWaitingForAssistant={paneSession.status.isWaitingForAssistantIndicator}
                      localTurnWait={paneSession.status.localTurnWait}
                      hasMoreBefore={paneSession.transcriptHasMoreBefore}
                      loadingMoreBefore={paneSession.transcriptLoadingMoreBefore}
                      turnNavigation={paneSession.turnNavigation}
                      loadedTranscriptRanges={paneSession.loadedTranscriptRanges}
                      onLoadMoreBefore={paneSession.loadMoreTranscriptBefore}
                      onLoadFullTranscript={paneSession.loadFullTranscript}
                      loadingFullTranscript={paneSession.transcriptLoadingFullContent}
                      onLoadTurnNavigationItem={paneSession.loadTranscriptTurnNavigationItem}
                      onLoadTranscriptGap={paneSession.loadTranscriptGap}
                      importedHistoryTaskId={currentRuntimeTask?.taskId}
                      historyWorkspacePath={
                        currentRuntimeTask?.workspacePath || runtimeTaskWorkspacePath || undefined
                      }
                      toolsCatalogTaskId={currentRuntimeTask?.taskId}
                      toolsCatalogServerId={currentRuntimeTask?.deviceId}
                      conversationKey={
                        currentRuntimeTask
                          ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
                          : null
                      }
                      className="h-full"
                      scrollTestId="desktop-chat-scroll"
                      externalScrollRef={workbenchScrollRef}
                      transcriptNavigationRef={transcriptNavigationRef}
                      turnNavigationPortalTarget={turnNavigationPortalTarget}
                      scrollerClassName="overflow-visible scrollbar-none"
                      messageListClassName={cn(
                        DESKTOP_MESSAGE_LIST_CLASS,
                        chatContentResizing && 'transition-none'
                      )}
                      stickyFooterClassName={cn(
                        DESKTOP_STICKY_COMPOSER_FOOTER_CLASS,
                        hasMainBackground
                          ? 'from-transparent via-transparent'
                          : 'from-background via-background',
                        chatContentResizing && 'transition-none'
                      )}
                      stickyFooter={<PaneComposer model={model} slashActions={slash.commands} />}
                      scrollButtonClassName={DESKTOP_SCROLL_TO_BOTTOM_BUTTON_CLASS}
                      devices={devices}
                      onRetryFailedMessage={message => {
                        void paneSession.retryFailedMessage(message)
                      }}
                      onSwitchModelForFailedMessage={message => {
                        pendingModelRetryRef.current = message
                        setModelSelectorOpenSignal(signal => signal + 1)
                      }}
                      onLoadFileChangesDiff={(subtaskId, fileChanges) =>
                        loadTurnFileChangesDiff(
                          subtaskId,
                          paneMessages,
                          fileChanges,
                          currentRuntimeTask
                        )
                      }
                      onRevertFileChanges={(subtaskId, fileChanges) =>
                        revertTurnFileChanges(
                          subtaskId,
                          paneMessages,
                          fileChanges,
                          currentRuntimeTask
                        )
                      }
                      onOpenFileChangesReview={({
                        subtaskId,
                        loadDiff,
                        reviewTitle,
                        defaultFileTreeVisible,
                        focusFilePath,
                      }) => {
                        previousTurnReviewRef.current = {
                          loadDiff,
                          defaultFileTreeVisible,
                          sourceSubtaskId: subtaskId,
                        }
                        setHasPreviousTurnReview(true)
                        void openReviewFromDiffLoader(loadDiff, {
                          reviewTitle,
                          reviewMode: 'previous-turn',
                          defaultFileTreeVisible,
                          focusFilePath,
                          sourceSubtaskId: subtaskId,
                        })
                      }}
                      fileChangesDiffPreviewDisabledSubtaskId={
                        fileChangesDiffPreviewDisabledSubtaskId
                      }
                      onOpenWorkspaceFile={openWorkspaceFileFromMessage}
                      onOpenLocalSkillFile={openLocalSkillFile}
                      onRequestUserInputSubmit={paneSession.sendRequestUserInputResponse}
                      onRequestUserInputIgnore={paneSession.ignoreRequestUserInput}
                      onOpenAssistantPlan={openAssistantPlan}
                      onEditLastUserMessage={async (message, text) => {
                        const sent = await paneSession.editLastUserMessage(message, text)
                        if (sent) invalidateRollbackReview()
                        return sent
                      }}
                      canEditLastUserMessage={canEditLastUserMessage}
                      onForkMessage={message => {
                        const workspacePath =
                          currentRuntimeTask?.workspacePath || runtimeTaskWorkspacePath
                        if (!currentRuntimeTask || !message.turnId || !workspacePath) return
                        return forkCurrentRuntimeTask(
                          {
                            deviceId: currentRuntimeTask.deviceId,
                            workspacePath,
                          },
                          { source: currentRuntimeTask, lastTurnId: message.turnId, onError: paneSession.reportError }
                        ).catch(error => paneSession.reportError(error instanceof Error ? error.message : t('workbench.task_fork_failed')))
                      }}
                      hideRequestUserInputBlocks={Boolean(pendingRequestUserInput)}
                      hiddenRequestUserInputIds={paneSession.answeredRequestUserInputIds}
                      onAddSelectionToConversation={addSelectionToConversation}
                      onAskSelectionInSidebar={askSelectionInSidebar}
                    />
                  </WorkspaceMarkdownImageLoaderContext.Provider>
                </ConversationWidgetsProvider>
              </EvolutionConversationProvider>
              </ApprovalActivityScope>
            </div>
          ) : (
            <DesktopEmptyTaskLauncher
              draft={paneSession.input}
              active={paneActive && workbenchVisible}
              draftScope={JSON.stringify([projectChatWithModelSelectorSignal.scopeKey, activeDeviceId, currentProject?.id, effectiveWorkspaceTarget?.path])}
              projectName={currentProject ? runtimeProjectLabel(currentProject, t) : undefined}
              onOpenProjectSelector={anchorElement => {
                setProjectMenuAnchorElement(anchorElement)
                setProjectMenuOpenSignal(signal => signal + 1)
              }}
              onSelectSuggestion={selectTaskSuggestion}
              composer={
                <>
                  <MigrationFirstUseLauncher
                    enabled={paneActive && workbenchVisible && !isBootstrapping}
                    targetId={activeDeviceId}
                    workspacePath={effectiveWorkspaceTarget?.path}
                  />
                  <DeviceStatusPrompt
                    devices={devices}
                    upgradingDevices={upgradingDevices}
                    onUpgradeDevice={upgradeDevice}
                    onOpenCloudDeviceSettings={requestOpenCloudDeviceSettings}
                    activeDeviceId={activeDeviceId}
                    requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                    hideAvailableUpdates
                    className="mb-3"
                  />
                  <BufferedChatInput
                    slashActions={slash.commands}
                    historyMessages={paneSession.messages}
                    inputHistoryScope={composerInputHistoryScope(
                      currentRuntimeTask,
                      projectChatWithModelSelectorSignal.scopeKey
                    )}
                    value={paneSession.input}
                    onChange={paneSession.setInput}
                    onSubmit={submitPaneInput}
                    disabled={composerDisabled}
                    submitDisabled={paneSession.status.isSubmitting}
                    error={paneSession.error}
                    errorRecovery={paneSession.errorRecovery}
                    disabledReason={inlineComposerDisabledReason}
                    placeholder={t('workbench.input_placeholder', '随心输入')}
                    variant="desktop"
                    toolbarLeadingContext={
                      !currentRuntimeTask && paneActive && !workflowComposerIntent?.active ? (
                        <TaskExpertControl
                          address={currentRuntimeTask}
                          deviceId={activeDeviceId}
                          workspacePath={effectiveWorkspaceTarget?.path}
                        />
                      ) : undefined
                    }
                    projectChat={projectChatWithModelSelectorSignal}
                    projectWork={emptyProjectWork}
                    queuedMessages={paneQueuedMessages}
                    guidanceMessages={paneGuidanceMessages}
                    codeComments={paneSession.codeCommentContexts}
                    cloudMentionCandidates={visibleCloudMentionCandidates}
                    cloudProjectCandidates={cloudProjectMentionCandidates}
                    cloudSpaceEnabled={Boolean(services?.deliveryApi)}
                    onSelectCloudProject={handleSelectCloudProject}
                    isStreaming={paneIsBusy}
                    onPause={pauseCurrentResponse}
                    onShortenWait={shortenCurrentWait}
                    shortenWaitAvailable={shortenWaitAvailable}
                    onCompactContext={compactCurrentContext}
                    goal={paneSession.goal}
                    sessionMode={paneSession.sessionMode}
                    workflowIntent={workflowComposerIntent}
                    workflowNavigationActive={paneActive}
                    settingsTemplatePicker={settingsTemplatePicker}
                    settingsTemplateBadge={settingsTemplateBadge}
                    onInspectExecutionModes={() =>
                      paneSession.getRuntimeSessionModes({
                        ...(currentRuntimeTask ? { address: currentRuntimeTask } : {}),
                        deviceId: effectiveWorkspaceTarget?.deviceId,
                        workspacePath: effectiveWorkspaceTarget?.path,
                      })
                    }
                    goalContinuing={paneSession.goalContinuing}
                    taskPlan={paneSession.taskPlan}
                    taskPlanStale={paneSession.taskPlanStale}
                    goalDraftActive={paneSession.goalDraftActive}
                    goalDraftMode={paneSession.goalDraftMode}
                    onSetGoal={composerSupportsGoal ? setCurrentGoal : undefined}
                    onCancelGoalDraft={paneSession.cancelGoalDraft}
                    onEditGoal={paneSession.editCurrentGoal}
                    onPauseGoal={pauseCurrentGoal}
                    onResumeGoal={resumeCurrentGoal}
                    onClearGoal={clearCurrentGoal}
                    onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                    onCheckQueuedMessage={paneActive && !composerDisabled ? paneSession.checkQueuedMessage : undefined}
                    onReorderQueuedMessages={paneSession.reorderQueuedMessages}
                    queuePaused={paneSession.queuedMessagesPaused}
                    onResumeQueue={paneSession.resumeQueuedMessages}
                    onResumeQueueWithInput={paneSession.resumeQueuedMessagesWithInput}
                    onClearQueue={paneSession.clearQueuedMessages}
                    onSendQueuedAsGuidance={paneSession.sendQueuedAsGuidance}
                    onInterruptAndSendQueuedMessage={paneSession.interruptAndSendQueued}
                    onEditQueuedMessage={paneSession.editQueuedMessage}
                    onCancelGuidanceMessage={paneSession.cancelGuidanceMessage}
                    onClearCodeComments={paneSession.clearCodeComments}
                    onOpenSkillFile={openLocalSkillFile}
                    workspaceTarget={composerWorkspaceTarget}
                    workspaceFileApi={workspaceFileApi}
                  />
                </>
              }
            />
          )}
          <aside
            data-testid="environment-info-panel-container"
            className={cn(
              'sticky top-0 z-popover flex h-full w-0 shrink-0 self-start flex-col overflow-hidden has-[[data-environment-info-popover]]:w-[320px] has-[[data-environment-info-popover]]:overflow-visible',
              hasSubagentStatuses && 'overflow-visible',
              environmentInfoTransitionEnabled
                ? 'transition-[width] duration-[300ms] ease-[cubic-bezier(0.16,1,0.3,1)]'
                : 'transition-none'
            )}
          >
            <div ref={setEnvironmentInfoPanelRef} className="shrink-0" />
            {hasSubagentStatuses && (
              <div
                data-testid="workbench-subagent-status-row"
                className={
                  environmentInfoDocked && environmentInfoOpen
                    ? 'ml-2 mt-3 w-[300px]'
                    : 'absolute right-3 top-3 w-max'
                }
              >
                <SubagentStatusIndicator
                  statuses={subagentWorkspaceHost.statuses}
                  onOpenAgent={subagentWorkspaceHost.openAgent}
                />
              </div>
            )}
          </aside>
        </div>
        {workflowCanvasVisible && !workflowNarrow && (
          <div
            {...workflowSplit.handleProps}
            data-testid="workflow-canvas-resize"
            aria-label={t('workflowCanvas.resizeCanvas')}
            className={`${PANE_RESIZE_HANDLE} absolute inset-y-0 -translate-x-1/2`}
            style={{ left: workflowSplit.width }}
          />
        )}
        {workflowPaneExists && activeWorkflow && currentRuntimeTask?.deviceId && (
          <div
            key={`${workflowScope}:${activeWorkflowKey}`}
            data-testid="workflow-pane"
            className={cn(
              'min-h-0 min-w-0 bg-background',
              !workflowCanvasVisible
                ? 'hidden'
                : workflowNarrow
                  ? workflowNarrowShown
                    ? 'absolute inset-0 z-popover flex'
                    : 'hidden'
                  : 'flex flex-1'
            )}
          >
            <Suspense fallback={<PageLoadingState />}>
              {activeWorkflow.version || activeWorkflow.runId ? (
                <WorkflowExecutionCanvas
                  serverId={currentRuntimeTask.deviceId}
                  threadId={currentRuntimeTask.taskId}
                  reference={activeWorkflow}
                  active={
                    paneActive &&
                    workbenchContentWidth > 0 &&
                    workflowCanvasVisible &&
                    (!workflowNarrow || workflowNarrowShown)
                  }
                  onClose={closeWorkflowCanvas}
                  onOpenAgent={(id, provenance) =>
                    subagentWorkspaceHost.openAgent(
                      id,
                      provenance?.runId ?? activeWorkflow.runId,
                      provenance?.nodeId
                    )
                  }
                />
              ) : (
                <WorkflowConversationCanvas
                  serverId={currentRuntimeTask.deviceId}
                  definitionId={activeWorkflow.id}
                  active={
                    paneActive &&
                    workbenchContentWidth > 0 &&
                    workflowCanvasVisible &&
                    (!workflowNarrow || workflowNarrowShown)
                  }
                  onClose={closeWorkflowCanvas}
                  onDirtyChange={onWorkflowDirtyChange}
                />
              )}
            </Suspense>
          </div>
        )}
        {rightPanelOpen && (
          <div
            data-testid="right-workspace-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('workbench.resize_right_workspace_panel')}
            aria-controls="right-workspace-panel-shell"
            className={cn(
              'absolute bottom-[-6px] top-0 z-critical w-1.5 -translate-x-1/2 cursor-col-resize bg-transparent after:absolute after:bottom-0 after:left-1/2 after:top-0 after:w-px after:-translate-x-1/2 after:bg-transparent after:transition-colors after:duration-150 after:ease-out hover:after:bg-primary/40',
              rightSplitResizing || workflowSplit.resizing
                ? 'transition-none'
                : RIGHT_PANEL_HANDLE_TRANSITION_CLASS
            )}
            style={{ left: rightSplitChatWidth }}
            onPointerDown={handleRightSplitResizeStart}
          />
        )}
        <div
          id="right-workspace-panel-shell"
          data-testid="right-workspace-panel-shell"
          className={cn(
            'relative z-popover min-w-0 shrink-0 overflow-hidden',
            hasMainBackground ? 'bg-background/20' : 'bg-background',
            rightSplitResizing || workflowSplit.resizing
              ? 'transition-none'
              : RIGHT_PANEL_SHELL_TRANSITION_CLASS,
            rightPanelOpen
              ? 'pointer-events-auto border-l border-border/60 opacity-100'
              : 'pointer-events-none opacity-0'
          )}
          style={{ width: rightPanelShellWidth }}
          aria-hidden={!rightPanelOpen}
        >
          {shouldRenderRightPanel && (
            <RightWorkspacePanel
              showWorkbenchBackground={hasMainBackground}
              visible={paneActive && workbenchVisible && rightPanelOpen}
              activeView={rightPanelView}
              openTabs={effectiveRightPanelTabs}
              currentProject={workspaceProject}
              canOpenBrowser={canOpenRuntimeBrowser}
              nativeLocalBrowser={nativeLocalBrowser}
              onBrowserAgent={nativeLocalBrowser && !composerDisabled && !paneIsBusy && /Windows/i.test(navigator.userAgent) ? () => {
                const intent = '[$Computer Use](plugin://kcoder-windows-computer-use@kcoder-bundled)'
                if (!paneSession.input.trimStart().startsWith(intent)) {
                  paneSession.setInput(`${intent} ${t('workbench.native_browser.instruction')} ${paneSession.input}`)
                }
                requestAnimationFrame(() => workbenchMainRef.current?.querySelector<HTMLElement>(
                  '[data-testid="desktop-floating-composer-card"] [data-testid="chat-message-input"]'
                )?.focus())
              } : undefined}
              canBrowseFiles={canBrowseFiles}
              currentRuntimeTask={currentRuntimeTask}
              devices={devices}
              workspaceTarget={effectiveWorkspaceTarget}
              fileWorkspaceTarget={fileWorkspaceTarget}
              fileWorkspaceTargets={fileWorkspaceTargets}
              preferLocalTerminal={preferLocalWorkspaceTerminal}
              terminalContextTitle={runtimeTaskTitle}
              workspaceSessionApi={workspaceSessionApi}
              workspaceFileApi={workspaceFileApi}
              openFileRequest={openFileRequest}
              fileNavigationScope={fileNavigationScope}
              fileCommentController={fileCommentController}
              fileEditorNavigation={fileEditorNavigation}
              onCommitFileOpenRequest={commitFileOpenRequest}
              onCancelFileOpenRequest={cancelFileOpenRequest}
              workspaceTargetError={fileWorkspaceTargetError}
              review={reviewState}
              planContent={rightPanelPlanContent}
              embeddedBrowserLabel={embeddedBrowserLabel}
              embeddedBrowserOpenRequest={embeddedBrowserOpenRequest}
              workspaceBrowserDocument={workspaceBrowserDocument}
              externalFileDock={model.externalFileDock}
              onEmbeddedBrowserUrlChange={setEmbeddedBrowserUrl}
              codeCommentCount={paneSession.codeCommentContexts.length}
              reviewViewOptions={reviewViewOptions}
              canOpenReview={Boolean(loadEnvironmentDiff && workspaceTarget)}
              onAddCodeComment={paneSession.addCodeComment}
              onSelectFileWorkspaceTarget={selectFileWorkspaceTarget}
              onSelectReview={selectReviewView}
              onSelectTerminal={selectTerminalView}
              onSelectBrowser={selectBrowserView}
              onSelectFiles={selectFilesView}
              onSelectChat={selectChatView}
              onSelectPlan={selectPlanView}
              onSelectTab={selectRightPanelTab}
              onCloseTab={closeRightPanelTab}
              onRefreshReview={reviewState.reloadDiff ? refreshReview : undefined}
              getChatInitialInput={tab => temporaryChatInitialInputsRef.current.get(tab)}
              shouldAutoSubmitChat={tab => temporaryChatAutoSubmitTabsRef.current.has(tab)}
              onChatInitialInputSubmitted={tab => temporaryChatAutoSubmitTabsRef.current.delete(tab)}
            />
          )}
        </div>
      </div>
      {bottomPanelContextsToRender.map(context => {
        const active = context.key === bottomPanelWorkspaceKey
        return (
          <MemoizedBottomWorkspacePanel
            key={context.key}
            panelKey={context.key}
            open={active && (bottomPanelOpenByKey[context.key] ?? false)}
            active={active}
            context={context}
            workspaceSessionApi={workspaceSessionApi}
            showWorkbenchBackground={hasMainBackground}
            onRequestClose={closeBottomPanelContext}
            onTerminalTabsEmpty={handleTerminalTabsEmpty}
          />
        )
      })}
      <EnvironmentTaskReview
        ownerScope={reviewScope}
        open={
          reviewOpenScope === reviewScope &&
          Boolean(currentRuntimeTask) &&
          paneActive &&
          workbenchVisible
        }
        onClose={() => setReviewOpenScope(null)}
        messages={paneMessages}
        taskOperations={taskReviewOperations}
        onAddToDraft={(text, reference) => {
          setReviewOpenScope(null)
          addSelectionToConversation(text, reference ?? text)
        }}
        onOpenFile={(path, options) => {
          setReviewOpenScope(null)
          void openWorkspaceFileFromMessage(path, options)
        }}
        onLoadFullTranscript={paneSession.loadFullTranscript}
        loadingFullTranscript={paneSession.transcriptLoadingFullContent}
        hasMoreBefore={paneSession.transcriptHasMoreBefore}
        onLoadMoreBefore={paneSession.loadMoreTranscriptBefore}
        loadingMoreBefore={paneSession.transcriptLoadingMoreBefore}
      />
      <PaneOverlays model={model} />
      {slash.rewind && <RewindDialog {...slash.rewind} />}
      {slash.nativeTerminal && <NativeSlashTerminalDialog {...slash.nativeTerminal} />}
      </ComposerLayoutTransition>
    </main>
    </WorkspaceHtmlPreviewContext.Provider>
    </RetainedPage>
  )
})
