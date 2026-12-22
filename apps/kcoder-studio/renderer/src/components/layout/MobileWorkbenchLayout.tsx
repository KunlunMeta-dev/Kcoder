import { contextPreflightRecovery } from '@wegent/chat-core'
import { ApprovalActivityScope } from '@/components/chat/ApprovalActivity'
import { EvolutionConversationProvider } from '@/kcoder/evolution/EvolutionConversationProvider'
import { AsyncQuestionPanel } from '@/components/chat/AsyncQuestionPanel'
import { TaskConnectionNotice } from '@/components/chat/composer/TaskConnectionNotice'
import { composerInputHistoryScope } from '@/components/chat/composer/composerInputHistory'
import { ComposerStatusRegion } from '@/components/chat/composer/ComposerStatusRegion'
import { ConversationWidgetsProvider } from '@/components/chat/widgets/ConversationWidgetsProvider'
import { useStudioWorkMode } from '@/features/workbench/studioWorkMode'
import { runtimeProjectLabel } from '@/kcoder/gatewayServerLabel'
import { ArrowLeftRight, Bot, Menu, MessageCircle } from 'lucide-react'
import { memo, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { RewindDialog } from './workbench/RewindDialog'
import { relativeWorkspaceFilePath, resolveWorkspaceFilePath } from '@/lib/workspace-file-path'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import type { WorkspaceFileOpenOptions, WorkspaceFileOpenRequest } from '@/types/workspace-files'
import { LazyFileWorkspacePanel } from './workspace-panels/workspacePanelChunks'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { ProjectWorkBar } from '@/components/chat/composer/ProjectWorkBar'
import {
  DeferredWorkbenchPage,
  DeferredMobileSettingsPage as MobileSettingsPage,
} from './DeferredWorkbenchPage'
import { stripAppBasePath } from '@/config/runtime'
import { useWorkbench, useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { isSettingsRoute, navigateTo } from '@/lib/navigation'
import { isGatewayRuntime } from '@/lib/runtime-environment'
import { usePaneSlashActions } from './workbench/usePaneSlashActions'
import { NativeSlashTerminalDialog } from './workbench/NativeSlashTerminalDialog'
import {
  findWorkbenchDevice,
  getActiveWorkbenchDeviceId,
  getWorkbenchDeviceUnavailableDisplayName,
  isWorkbenchDeviceOnline,
} from '@/lib/workbench-device'
import { findRuntimeTask } from '@/features/workbench/workbenchRuntimeHelpers'
import { taskAgentBinding } from '@/features/experts/taskAgentBinding'
import { isFailedRuntimeDraft } from '@/lib/failed-runtime-draft'
import {
  KCODER_STUDIO_MIN_EXECUTOR_VERSION,
  isDeviceBelowStudioVersion,
  isGoalCapableWorkbenchDevice,
  isStudioCompatibleDevice,
} from '@/lib/device-capabilities'
import {
  ScrollableMessageArea,
  type TranscriptNavigationControl,
} from '@/components/chat/ScrollableMessageArea'
import { ConversationDeviceOfflineBanner } from './ConversationDeviceOfflineBanner'
import { DeviceStatusPrompt } from './DeviceStatusPrompt'
import { InterruptedTurnRecoveryBanner } from './InterruptedTurnRecoveryBanner'
import { MobileDrawer } from './MobileDrawer'
import { ContinueInImDialog } from '@/components/chat/ContinueInImDialog'
import { TransientNotice } from '@/components/common/TransientNotice'
import {
  isImplementationPlanConfirmationResponse,
  isImplementationPlanRequestUserInput,
  requestUserInputPayloadKey,
} from '@/components/chat/requestUserInputMessages'
import { TaskForkDialog } from './TaskForkDialog'
import { getWorkbenchPaneKey, type WorkbenchPaneIdentity } from './workbenchPaneIdentity'
import { useWorkbenchPaneSession } from './useWorkbenchPaneSession'
import { useWorkbenchPaneEnvironment } from './useWorkbenchPaneEnvironment'
import { useWorkbenchProjectWorkControls } from './useWorkbenchProjectWorkControls'
import { useRuntimeTaskContinueInIm } from './useRuntimeTaskContinueInIm'
import { pendingRequestUserInputPayload } from './requestUserInputOverlay'
import { SubagentStatusIndicator } from './SubagentStatusIndicator'
import { WorkbenchVoiceHost } from '@/components/chat/composer/ComposerVoiceInput'
import { BufferedChatInput } from './BufferedChatInput'
import { EMPTY_RUNTIME_TASK_REMINDERS } from '@/features/workbench/runtimeTaskReminders'
import type { WorkbenchMessage } from '@/types/workbench'
import {
  defaultAppearance,
  getWorkbenchBackground,
  useOptionalAppearance,
  WorkbenchBackground,
} from '@/features/appearance'
import { cn } from '@/lib/utils'

export function MobileWorkbenchLayout() {
  const { state } = useWorkbench()
  const appearanceContext = useOptionalAppearance()
  const appearance = appearanceContext?.appearance ?? defaultAppearance
  const background = getWorkbenchBackground(appearance, appearanceContext?.resolvedMode ?? 'light')
  const activePane: WorkbenchPaneIdentity = {
    currentRuntimeTask: state.currentRuntimeTask,
    currentProject: state.currentProject,
    standaloneChatKey: state.standaloneChatKey,
  }
  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <WorkbenchBackground />
      <div
        className={cn(
          'relative flex min-h-0 min-w-0 flex-1 overflow-hidden',
          background.imagePath && background.inMain && 'bg-background/20'
        )}
      >
        <WorkbenchVoiceHost>
          <MobileWorkbenchPane key={getWorkbenchPaneKey(activePane)} pane={activePane} />
        </WorkbenchVoiceHost>
      </div>
    </div>
  )
}

const MobileWorkbenchPane = memo(function MobileWorkbenchPane({
  pane,
}: {
  pane: WorkbenchPaneIdentity
}) {
  const appearanceContext = useOptionalAppearance()
  const appearance = appearanceContext?.appearance ?? defaultAppearance
  const background = getWorkbenchBackground(appearance, appearanceContext?.resolvedMode ?? 'light')
  const {
    state,
    upgradingDevices,
    projectChat,
    upgradeDevice,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    forkCurrentRuntimeTask,
    startNewChat: onNewChat,
    runtimeTaskReminders,
    startStandaloneChat: onStartStandaloneChat,
    selectProject: onSelectProject,
    openRuntimeTask: onOpenRuntimeTask,
    recoverRuntimeTask: onRecoverRuntimeTask,
    createProject: onCreateProject,
    createGitWorkspaceProject: onCreateGitWorkspaceProject,
    prepareDeviceWorkspace: onPrepareDeviceWorkspace,
    deleteDeviceWorkspace: onDeleteDeviceWorkspace,
    listGitRepositories: onListGitRepositories,
    listGitBranches: onListGitBranches,
    updateProjectName: onUpdateProjectName,
    removeProject: onRemoveProject,
    getDeviceHomeDirectory: onGetDeviceHomeDirectory,
    getProjectWorkspaceRoot: onGetProjectWorkspaceRoot,
    listDeviceDirectories: onListDeviceDirectories,
    createDeviceDirectory: onCreateDeviceDirectory,
    refreshWorkLists: onRefreshWorkLists,
    services,
    workspaceFileApi,
  } = useWorkbenchPaneContext()
  const { t } = useTranslation('common')
  const activeItem = 'chat'
  const taskReminders = runtimeTaskReminders ?? EMPTY_RUNTIME_TASK_REMINDERS
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [modelSelectorOpenSignal, setModelSelectorOpenSignal] = useState(0)
  const pendingModelRetryRef = useRef<WorkbenchMessage | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(() =>
    isSettingsRoute(stripAppBasePath(window.location.pathname))
  )
  // Rendered back labels read the return route, so it is state, not a ref.
  const [settingsReturnRoute, setSettingsReturnRoute] = useState(() =>
    isSettingsRoute(stripAppBasePath(window.location.pathname))
      ? '/'
      : `${stripAppBasePath(window.location.pathname)}${window.location.search}`
  )
  const [forkDialogOpen, setForkDialogOpen] = useState(false)
  const [notice, setNotice] = useState<{
    message: string
    tone: 'success' | 'error'
  } | null>(null)
  const currentRuntimeTask = pane.currentRuntimeTask
  const studioMode = useStudioWorkMode(currentRuntimeTask)
  const paneSession = useWorkbenchPaneSession({ currentRuntimeTask })
  const retryFailedMessage = paneSession.retryFailedMessage
  const continueInIm = useRuntimeTaskContinueInIm(currentRuntimeTask)
  const activePaneProject = pane.currentProject
  const paneMessages = paneSession.messages
  const pendingRequestUserInput = pendingRequestUserInputPayload(
    paneMessages,
    paneSession.answeredRequestUserInputIds
  )
  const paneQueuedMessages = paneSession.queuedMessages
  const paneGuidanceMessages = paneSession.guidanceMessages
  const paneIsBusy = paneSession.status.isBusy
  const hasConversation = paneMessages.length > 0 || currentRuntimeTask
  const activeConversationProject = activePaneProject
  const effectiveProjectChat = projectChat ?? {
    models: [],
    selectedModel: null,
    selectedModelOptions: {},
    isModelSelectionReady: true,
    isOptionsLocked: false,
    setSelectedModel: () => {},
    setSelectedModelOption: () => {},
  }
  const retryFailedMessageAfterModelSelect = useCallback(() => {
    const message = pendingModelRetryRef.current
    if (!message) return
    pendingModelRetryRef.current = null
    if (contextPreflightRecovery(message) === 'select_model') return
    queueMicrotask(() => {
      void retryFailedMessage(message, 'current')
    })
  }, [retryFailedMessage])
  const projectChatWithModelSelectorSignal: ProjectChatControls = {
    ...effectiveProjectChat,
    modelSelectorOpenSignal,
    requestModelSelectorOpen: () => setModelSelectorOpenSignal(signal => signal + 1),
    setSelectedModel: model => {
      effectiveProjectChat.setSelectedModel(model)
      if (model) retryFailedMessageAfterModelSelect()
    },
    setSelectedModelAndOptions: effectiveProjectChat.setSelectedModelAndOptions
      ? (model, options) => {
          effectiveProjectChat.setSelectedModelAndOptions?.(model, options)
          retryFailedMessageAfterModelSelect()
        }
      : undefined,
    onModelSelectorOpenChange: open => {
      if (!open) pendingModelRetryRef.current = null
    },
  }
  const emptyTitle = activeConversationProject
    ? t('workbench.project_empty_title', {
        defaultValue: `我们应该在 ${activeConversationProject.name} 中构建什么？`,
        projectName: runtimeProjectLabel(activeConversationProject, t),
      })
    : t('workbench.empty_title', '我们该做什么？')
  const baseProjectWork = useWorkbenchProjectWorkControls({ pane })
  const { projectWork: effectiveProjectWork, workspaceTarget } = useWorkbenchPaneEnvironment({
    pane,
    projectWork: baseProjectWork,
  })
  const [preview, setPreview] = useState<WorkspaceFileOpenRequest | null>(null)
  const previewRoot = currentRuntimeTask?.workspacePath ?? workspaceTarget?.path
  const previewDevice = currentRuntimeTask?.deviceId
  const previewTask = currentRuntimeTask?.taskId
  const openMessageFile = useCallback((path: string, options?: WorkspaceFileOpenOptions) => {
    const owner = options?.generatedIn
    if (!previewRoot || !previewDevice || !previewTask || options?.isDirectory ||
      (owner && (owner.deviceId !== previewDevice || !sameWorkspacePath(owner.workspacePath, previewRoot)))) return
    const resolved = resolveWorkspaceFilePath(previewRoot, path)
    if (!resolved || !relativeWorkspaceFilePath(previewRoot, resolved)) {
      setNotice({ message: t('workbench.workspace_file_preview_failed'), tone: 'error' })
      return
    }
    setPreview({
      ...options, id: 1, path: resolved, isDirectory: false,
      target: { deviceId: previewDevice, path: previewRoot, taskId: previewTask, source: 'runtime' },
    })
  }, [previewRoot, previewDevice, previewTask, t])
  const transcriptNavigationRef = useRef<TranscriptNavigationControl | null>(null)
  // Mobile has no temporary chat, subagent workspace or terminal dialog; those
  // commands are omitted rather than opening a terminal on a phone layout.
  const slash = usePaneSlashActions(
    currentRuntimeTask,
    state.runtimeWork,
    activeConversationProject?.id,
    !paneSession.historyReadOnly,
    { session: paneSession, target: workspaceTarget, isGateway: isGatewayRuntime(), layout: 'mobile',
      contextUsage: projectChat.contextUsage,
      integrations: {
        permission: {
          value: projectChatWithModelSelectorSignal.selectedModelOptions.kcoderPermissionMode,
          set: mode =>
            projectChatWithModelSelectorSignal.setSelectedModelOption('kcoderPermissionMode', mode),
          disabled: paneIsBusy || projectChatWithModelSelectorSignal.isOptionsLocked,
        },
        transcript: transcriptNavigationRef,
      } }
  )
  const activeDeviceId =
    currentRuntimeTask?.deviceId ??
    getActiveWorkbenchDeviceId({
      currentProject: activeConversationProject,
      standaloneDeviceId: effectiveProjectWork.currentStandaloneDeviceId,
    })
  const activeDevice = findWorkbenchDevice(state.devices, activeDeviceId)
  const runtimeTask = findRuntimeTask(state.runtimeWork, currentRuntimeTask)
  const activeDeviceSupportsGoal = isGoalCapableWorkbenchDevice(activeDevice, activeDeviceId)
  const composerSupportsGoal = currentRuntimeTask
    ? activeDeviceSupportsGoal || runtimeTask?.runtime === 'kcoder'
    : activeDeviceSupportsGoal
  const composerStatusOwnerKey = JSON.stringify([
    currentRuntimeTask?.deviceId ?? workspaceTarget?.deviceId ?? activeDeviceId ?? '',
    currentRuntimeTask?.taskId ?? projectChatWithModelSelectorSignal.scopeKey ?? null,
    currentRuntimeTask?.threadId ?? null,
  ])
  const canEditLastUserMessage = Boolean(
    currentRuntimeTask &&
    (activeDevice?.device_type === 'local' || activeDeviceId === 'local-device') &&
    !paneSession.status.isBusy
  )
  const activeDeviceUnavailable = Boolean(activeDeviceId) && !isWorkbenchDeviceOnline(activeDevice)
  const showConversationDeviceBanner =
    Boolean(activeDeviceId) && (!activeDevice || activeDevice.status === 'offline')
  const activeDeviceVersionUnsupported = Boolean(
    activeDevice && isDeviceBelowStudioVersion(activeDevice)
  )
  const noStandaloneCompatibleDevice =
    !activeConversationProject &&
    !currentRuntimeTask &&
    !activeDeviceId &&
    !state.devices.some(device => device.status === 'online' && isStudioCompatibleDevice(device))
  const composerDisabled =
    paneSession.taskIndexConflict || activeDeviceUnavailable || activeDeviceVersionUnsupported || noStandaloneCompatibleDevice
  const channelReadOnly = taskAgentBinding(currentRuntimeTask)?.source === 'channel' ||
    Boolean(currentRuntimeTask?.runtimeHandle?.channelTaskSource)
  const composerDisabledReason = activeDeviceUnavailable
    ? t('workbench.device_status_active_unavailable', {
        device:
          getWorkbenchDeviceUnavailableDisplayName(activeDevice) ||
          t('workbench.current_device', '当前设备'),
      })
    : activeDeviceVersionUnsupported
      ? t('workbench.device_status_active_upgrade_required', {
          device: activeDevice?.name || activeDeviceId || t('workbench.project_device'),
          version: KCODER_STUDIO_MIN_EXECUTOR_VERSION,
        })
      : noStandaloneCompatibleDevice
        ? t('workbench.device_status_no_online_device')
        : undefined
  const inlineComposerDisabledReason = showConversationDeviceBanner
    ? undefined
    : composerDisabledReason

  useEffect(() => {
    const handlePopState = () => {
      const path = stripAppBasePath(window.location.pathname)
      if (!isSettingsRoute(path)) {
        setSettingsReturnRoute(`${path}${window.location.search}`)
      }
      setSettingsOpen(isSettingsRoute(path))
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  if (settingsOpen) {
    return (
      <DeferredWorkbenchPage>
        <MobileSettingsPage
          backLabel={new URL(settingsReturnRoute, window.location.origin).searchParams.has('taskId')
            ? t('workbench.settings_back_to_task')
            : settingsReturnRoute === '/' ? t('workbench.settings_back_to_home') : undefined}
          services={services}
          devices={state.devices}
          onOpenRuntimeTask={onOpenRuntimeTask}
          onRefreshWorkLists={onRefreshWorkLists}
          onLeaveToRuntimeTask={() => setSettingsOpen(false)}
          onBack={() => {
            setSettingsOpen(false)
            navigateTo(settingsReturnRoute)
          }}
          onOpenPlugins={() => navigateTo('/plugins')}
        />
      </DeferredWorkbenchPage>
    )
  }

  if (state.isBootstrapping) {
    return (
      <div className="flex h-full min-w-0 flex-1 overflow-hidden bg-background text-text-primary">
        <main
          className="flex h-full min-h-0 w-full flex-col overflow-hidden"
          data-testid="mobile-workbench-loading"
        />
      </div>
    )
  }

  return (
    <ApprovalActivityScope>
    <div
      className={cn(
        'flex h-full min-w-0 flex-1 overflow-hidden text-text-primary',
        background.imagePath && background.inMain ? 'bg-background/20' : 'bg-background'
      )}
    >
      <main className="flex h-full min-h-0 w-full flex-col overflow-hidden">
        {hasConversation ? (
          <div className="relative min-h-0 flex-1 overflow-hidden">
            <header
              data-testid="mobile-conversation-header"
              className={cn(
                'pointer-events-none absolute left-0 right-0 top-0 z-chrome flex min-h-[56px] items-center gap-2 border-b border-border/60 px-3 pb-2 pt-[max(6px,env(safe-area-inset-top))]',
                background.imagePath && background.inTopBar
                  ? 'bg-background/20'
                  : 'bg-background/95 backdrop-blur'
              )}
            >
              <button
                type="button"
                data-testid="open-mobile-drawer-button"
                onClick={() => setDrawerOpen(true)}
                className="pointer-events-auto flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                aria-label={t('workbench.open_menu', '打开菜单')}
              >
                <Menu className="h-5 w-5" />
              </button>
              <div className="pointer-events-auto flex min-w-0 flex-1 justify-start">
                {(effectiveProjectChat.isModelSelectionReady ?? true) ? (
                  <ModelSelector
                    models={effectiveProjectChat.models}
                    selectedModel={effectiveProjectChat.selectedModel}
                    selectedModelOptions={effectiveProjectChat.selectedModelOptions}
                    openSignal={modelSelectorOpenSignal}
                    disabled={false}
                    onSelectModel={projectChatWithModelSelectorSignal.setSelectedModel}
                    onSelectModelOption={effectiveProjectChat.setSelectedModelOption}
                    onOpenChange={projectChatWithModelSelectorSignal.onModelSelectorOpenChange}
                    onBlockedModelSelect={effectiveProjectChat.onBlockedModelSelect}
                    menuPlacement="below"
                    buttonClassName="max-w-[min(14rem,calc(100vw-6rem))] bg-surface px-3"
                    menuClassName="left-0 right-auto w-[min(34rem,calc(100vw-2rem))]"
                  />
                ) : (
                  <div className="h-10 w-32" data-testid="model-selector-loading" />
                )}
              </div>
              {currentRuntimeTask ? (
                <div className="pointer-events-auto flex items-center gap-1">
                  <SubagentStatusIndicator
                    statuses={paneSession.subagentStatuses}
                    onSteer={paneSession.steerSubagent}
                    availableWidth={0}
                    compact
                  />
                  <button
                    type="button"
                    data-testid="mobile-fork-runtime-task-button"
                    className="flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                    aria-label={t('workbench.task_fork_title', '复制任务')}
                    onClick={() => setForkDialogOpen(true)}
                  >
                    <ArrowLeftRight className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    data-testid="mobile-continue-in-im-button"
                    className="flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                    aria-label={t('workbench.continue_im_title')}
                    onClick={continueInIm.openDialog}
                  >
                    <MessageCircle className="h-5 w-5" />
                  </button>
                </div>
              ) : (
                <div className="h-11 min-w-[44px]" />
              )}
            </header>
            <EvolutionConversationProvider address={currentRuntimeTask} promotionNotice={false}>
            <ConversationWidgetsProvider
              address={currentRuntimeTask}
              messages={paneMessages}
              onSendPrompt={text =>
                paneSession.setInput(
                  paneSession.input.trim() ? `${paneSession.input}\n\n${text}` : text
                )
              }
            >
              <ScrollableMessageArea
                peerMessageAddress={currentRuntimeTask ?? undefined}
                onOpenWorkspaceFile={workspaceFileApi && previewRoot ? openMessageFile : undefined}
                importedHistoryTaskId={currentRuntimeTask?.taskId}
                historyWorkspacePath={currentRuntimeTask?.workspacePath || undefined}
                messages={paneMessages}
                loading={paneSession.transcriptLoading}
                isWaitingForAssistant={paneSession.status.isWaitingForAssistantIndicator}
                localTurnWait={paneSession.status.localTurnWait}
                hasMoreBefore={paneSession.transcriptHasMoreBefore}
                loadingMoreBefore={paneSession.transcriptLoadingMoreBefore}
                turnNavigation={paneSession.turnNavigation}
                transcriptNavigationRef={transcriptNavigationRef}
                loadedTranscriptRanges={paneSession.loadedTranscriptRanges}
                onLoadMoreBefore={paneSession.loadMoreTranscriptBefore}
                onLoadFullTranscript={paneSession.loadFullTranscript}
                loadingFullTranscript={paneSession.transcriptLoadingFullContent}
                onLoadTurnNavigationItem={paneSession.loadTranscriptTurnNavigationItem}
                onLoadTranscriptGap={paneSession.loadTranscriptGap}
                toolsCatalogTaskId={currentRuntimeTask?.taskId}
                toolsCatalogServerId={currentRuntimeTask?.deviceId}
                conversationKey={
                  currentRuntimeTask
                    ? `${currentRuntimeTask.deviceId}:${currentRuntimeTask.taskId}`
                    : null
                }
                className="h-full"
                scrollerClassName="px-4 pb-28 pt-16"
                devices={state.devices}
                onRetryFailedMessage={message => {
                  void paneSession.retryFailedMessage(message)
                }}
                onSwitchModelForFailedMessage={message => {
                  pendingModelRetryRef.current = message
                  setModelSelectorOpenSignal(signal => signal + 1)
                }}
                onLoadFileChangesDiff={(subtaskId, fileChanges) =>
                  loadTurnFileChangesDiff(subtaskId, paneMessages, fileChanges, currentRuntimeTask)
                }
                onRevertFileChanges={(subtaskId, fileChanges) =>
                  revertTurnFileChanges(subtaskId, paneMessages, fileChanges, currentRuntimeTask)
                }
                onEditLastUserMessage={paneSession.editLastUserMessage}
                canEditLastUserMessage={canEditLastUserMessage}
                onRequestUserInputSubmit={paneSession.sendRequestUserInputResponse}
                onRequestUserInputIgnore={paneSession.ignoreRequestUserInput}
                hideRequestUserInputBlocks={Boolean(pendingRequestUserInput)}
                hiddenRequestUserInputIds={paneSession.answeredRequestUserInputIds}
              />
            </ConversationWidgetsProvider>
            </EvolutionConversationProvider>
            {preview?.target && workspaceFileApi && preview.target.deviceId === previewDevice &&
              preview.target.taskId === previewTask && sameWorkspacePath(preview.target.path, previewRoot) && (
              <ModalDialog testId="message-file-preview" title={preview.path.split('/').at(-1) ?? preview.path}
                wide className="h-[90dvh] gap-3" closeLabel={t('workbench.close')} onClose={() => setPreview(null)}>
                <Suspense fallback={<div role="status">{t('workbench.workspace_file_loading')}</div>}>
                  <LazyFileWorkspacePanel key={preview.path} target={preview.target}
                    workspaceFileApi={workspaceFileApi} openFileRequest={preview} previewOnly />
                </Suspense>
              </ModalDialog>
            )}
            <div
              data-testid="mobile-chat-input-dock"
              className="pointer-events-none absolute bottom-0 left-0 right-0 z-chrome px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-3"
            >
              <div className="pointer-events-auto">
                {showConversationDeviceBanner ? (
                  <ConversationDeviceOfflineBanner
                    device={activeDevice}
                    deviceId={activeDeviceId}
                    className="mb-2"
                  />
                ) : (
                  <DeviceStatusPrompt
                    devices={state.devices}
                    upgradingDevices={upgradingDevices}
                    onUpgradeDevice={upgradeDevice}
                    onOpenCloudDeviceSettings={() => navigateTo('/settings/connections')}
                    activeDeviceId={activeDeviceId}
                    requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                    compact
                    className="mb-2"
                  />
                )}
                {currentRuntimeTask && <TaskConnectionNotice address={currentRuntimeTask} />}
                {!channelReadOnly && (
                  <InterruptedTurnRecoveryBanner session={paneSession} disabled={composerDisabled} />
                )}
                <ComposerStatusRegion ownerKey={composerStatusOwnerKey}>
                  {currentRuntimeTask && !(runtimeTask && isFailedRuntimeDraft(runtimeTask)) ? (
                    <AsyncQuestionPanel
                      key={JSON.stringify([
                        currentRuntimeTask.deviceId,
                        currentRuntimeTask.taskId,
                        currentRuntimeTask.threadId ?? null,
                      ])}
                      address={currentRuntimeTask}
                      pendingCreation={runtimeTask?.status === 'creating'}
                    />
                  ) : null}
                  {pendingRequestUserInput ? (
                    <RequestUserInputCard
                      key={
                        requestUserInputPayloadKey(pendingRequestUserInput) ?? 'implementation-plan'
                      }
                      payload={pendingRequestUserInput}
                      onSubmit={response => {
                        const isImplementationPlanRequest =
                          isImplementationPlanRequestUserInput(pendingRequestUserInput)
                        const shouldImplementPlan =
                          isImplementationPlanRequest &&
                          isImplementationPlanConfirmationResponse(response)
                        return paneSession.sendRequestUserInputResponse(response, {
                          appendUserMessage: isImplementationPlanRequest,
                          forceDefaultCollaborationMode: shouldImplementPlan,
                        })
                      }}
                      onIgnore={() => paneSession.ignoreRequestUserInput(pendingRequestUserInput)}
                    />
                  ) : null}
                  <div>
                    <BufferedChatInput
                      slashActions={slash.commands}
                      historyMessages={paneSession.messages}
                      inputHistoryScope={composerInputHistoryScope(
                        currentRuntimeTask,
                        projectChatWithModelSelectorSignal.scopeKey
                      )}
                      value={paneSession.input}
                      onChange={paneSession.setInput}
                      onSubmit={paneSession.send}
                      disabled={composerDisabled || channelReadOnly}
                      submitDisabled={paneSession.status.isSubmitting || paneSession.compactionActive}
                      error={paneSession.error}
                      errorRecovery={paneSession.errorRecovery}
                      onRetryError={paneSession.taskIndexConflict ? paneSession.onRetryError : undefined}
                      retryingError={paneSession.retryingError}
                      disabledReason={channelReadOnly ? t('experts:task.channelReadOnly') : inlineComposerDisabledReason}
                      placeholder={t('workbench.follow_up_placeholder', '要求后续变更')}
                      projectChat={projectChatWithModelSelectorSignal}
                      projectWork={effectiveProjectWork}
                      workspaceTarget={workspaceTarget}
                      workspaceFileApi={workspaceFileApi}
                      queuedMessages={paneQueuedMessages}
                      guidanceMessages={paneGuidanceMessages}
                      channelInbox={paneSession.channelInbox}
                      channelTurnOwned={paneSession.channelTurnOwned}
                      codeComments={paneSession.codeCommentContexts}
                      isStreaming={paneIsBusy || paneSession.compactionActive}
                      onPause={paneSession.pauseCurrentResponse}
                      onCompactContext={() => void paneSession.compactContext()}
                      goal={paneSession.goal}
                      goalContinuing={paneSession.goalContinuing}
                      taskPlan={paneSession.taskPlan}
                      taskPlanStale={paneSession.taskPlanStale}
                      goalDraftActive={paneSession.goalDraftActive}
                      goalDraftMode={paneSession.goalDraftMode}
                      onSetGoal={composerSupportsGoal ? paneSession.setCurrentGoal : undefined}
                      onCancelGoalDraft={paneSession.cancelGoalDraft}
                      onEditGoal={paneSession.editCurrentGoal}
                      onPauseGoal={paneSession.pauseCurrentGoal}
                      onResumeGoal={paneSession.resumeCurrentGoal}
                      onClearGoal={paneSession.clearCurrentGoal}
                      onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                      onCheckQueuedMessage={composerDisabled ? undefined : paneSession.checkQueuedMessage}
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
                    />
                  </div>
                </ComposerStatusRegion>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col pb-[max(16px,env(safe-area-inset-bottom))]">
            <header
              data-testid="mobile-empty-header"
              className={cn(
                'flex min-h-[56px] shrink-0 items-center gap-2 border-b border-transparent px-3 pb-2 pt-[max(6px,env(safe-area-inset-top))]',
                background.imagePath && background.inTopBar
                  ? 'bg-background/20'
                  : 'bg-background/95'
              )}
            >
              <button
                type="button"
                data-testid="open-mobile-drawer-button"
                onClick={() => setDrawerOpen(true)}
                className="flex h-11 min-w-[44px] items-center justify-center rounded-full text-text-primary hover:bg-surface"
                aria-label={t('workbench.open_menu', '打开菜单')}
              >
                <Menu className="h-5 w-5" />
              </button>
              <div className="flex min-w-0 flex-1 justify-start">
                {(effectiveProjectChat.isModelSelectionReady ?? true) ? (
                  <ModelSelector
                    models={effectiveProjectChat.models}
                    selectedModel={effectiveProjectChat.selectedModel}
                    selectedModelOptions={effectiveProjectChat.selectedModelOptions}
                    openSignal={modelSelectorOpenSignal}
                    disabled={false}
                    onSelectModel={projectChatWithModelSelectorSignal.setSelectedModel}
                    onSelectModelOption={effectiveProjectChat.setSelectedModelOption}
                    onOpenChange={projectChatWithModelSelectorSignal.onModelSelectorOpenChange}
                    onBlockedModelSelect={effectiveProjectChat.onBlockedModelSelect}
                    menuPlacement="below"
                    buttonClassName="max-w-[min(14rem,calc(100vw-6rem))] bg-surface px-3"
                    menuClassName="left-0 right-auto w-[min(34rem,calc(100vw-2rem))]"
                  />
                ) : (
                  <div className="h-10 w-32" data-testid="model-selector-loading" />
                )}
              </div>
              <div className="h-11 min-w-[44px]" />
            </header>

            <section className="flex min-h-0 flex-1 items-center justify-center px-5 pb-6">
              <div
                data-testid="mobile-empty-state-content"
                className="flex w-full max-w-[360px] flex-col items-center gap-6"
              >
                <Bot className="h-8 w-8 text-text-muted" />
                <h1 className="heading-lg text-center tracking-normal">
                  {studioMode === 'kworker' ? t('workbench.work_mode.office_title') : emptyTitle}
                </h1>
                <ProjectWorkBar
                  {...effectiveProjectWork}
                  className="min-h-0 flex-col justify-center gap-1 px-0"
                  buttonClassName="bg-surface px-4 text-text-primary"
                  menuClassName="left-1/2 w-[min(20rem,calc(100vw-2.5rem))] -translate-x-1/2"
                  emptyLabel={t('workbench.select_project', '选择项目')}
                />
              </div>
            </section>
            <div data-testid="mobile-empty-chat-input-dock" className="px-4 pb-0 pt-3">
              <DeviceStatusPrompt
                devices={state.devices}
                upgradingDevices={upgradingDevices}
                onUpgradeDevice={upgradeDevice}
                onOpenCloudDeviceSettings={() => navigateTo('/settings/connections')}
                activeDeviceId={activeDeviceId}
                requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
                compact
                className="mb-2"
              />
              <ComposerStatusRegion ownerKey={composerStatusOwnerKey}>
                <BufferedChatInput
                  slashActions={slash.commands}
                  historyMessages={paneSession.messages}
                  inputHistoryScope={composerInputHistoryScope(
                    currentRuntimeTask,
                    projectChatWithModelSelectorSignal.scopeKey
                  )}
                  value={paneSession.input}
                  onChange={paneSession.setInput}
                  onSubmit={paneSession.send}
                  disabled={composerDisabled}
                  submitDisabled={paneSession.status.isSubmitting}
                  error={paneSession.error}
                  errorRecovery={paneSession.errorRecovery}
                  disabledReason={inlineComposerDisabledReason}
                  placeholder={t('workbench.mobile_input_placeholder', '询问 KCoder Studio')}
                  projectChat={projectChatWithModelSelectorSignal}
                  projectWork={effectiveProjectWork}
                  workspaceTarget={workspaceTarget}
                  workspaceFileApi={workspaceFileApi}
                  queuedMessages={paneQueuedMessages}
                  guidanceMessages={paneGuidanceMessages}
                  codeComments={paneSession.codeCommentContexts}
                  isStreaming={paneIsBusy}
                  onPause={paneSession.pauseCurrentResponse}
                  onCompactContext={() => void paneSession.compactContext()}
                  goal={paneSession.goal}
                  goalContinuing={paneSession.goalContinuing}
                  taskPlan={paneSession.taskPlan}
                  taskPlanStale={paneSession.taskPlanStale}
                  goalDraftActive={paneSession.goalDraftActive}
                  goalDraftMode={paneSession.goalDraftMode}
                  onSetGoal={composerSupportsGoal ? paneSession.setCurrentGoal : undefined}
                  onCancelGoalDraft={paneSession.cancelGoalDraft}
                  onEditGoal={paneSession.editCurrentGoal}
                  onPauseGoal={paneSession.pauseCurrentGoal}
                  onResumeGoal={paneSession.resumeCurrentGoal}
                  onClearGoal={paneSession.clearCurrentGoal}
                  onCancelQueuedMessage={paneSession.cancelQueuedMessage}
                  onCheckQueuedMessage={composerDisabled ? undefined : paneSession.checkQueuedMessage}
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
                />
              </ComposerStatusRegion>
            </div>
          </div>
        )}
      </main>

      <MobileDrawer
        open={drawerOpen}
        user={state.user}
        devices={state.devices}
        projects={state.projects}
        runtimeWork={state.runtimeWork}
        currentProjectId={activeConversationProject?.id}
        currentRuntimeTask={currentRuntimeTask}
        unreadRuntimeTaskKeys={taskReminders.unreadTaskKeys}
        activeItem={activeItem}
        onClose={() => setDrawerOpen(false)}
        onNewChat={onNewChat}
        onStartStandaloneChat={onStartStandaloneChat}
        onOpenSettings={() => {
          setSettingsOpen(true)
          navigateTo('/settings')
        }}
        onCreateProject={onCreateProject}
        onCreateGitWorkspaceProject={onCreateGitWorkspaceProject}
        onPrepareDeviceWorkspace={onPrepareDeviceWorkspace}
        onDeleteDeviceWorkspace={onDeleteDeviceWorkspace}
        onListGitRepositories={onListGitRepositories}
        onListGitBranches={onListGitBranches}
        onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
        onGetProjectWorkspaceRoot={onGetProjectWorkspaceRoot}
        onListDeviceDirectories={onListDeviceDirectories}
        onCreateDeviceDirectory={onCreateDeviceDirectory}
        onUpdateProjectName={onUpdateProjectName}
        onRemoveProject={onRemoveProject}
        onSelectProject={onSelectProject}
        onOpenRuntimeTask={onOpenRuntimeTask}
        onRecoverRuntimeTask={onRecoverRuntimeTask}
        onRefreshWorkLists={onRefreshWorkLists}
      />
      <ContinueInImDialog
        key={continueInIm.dialog.open ? 'continue-im-open' : 'continue-im-closed'}
        {...continueInIm.dialog}
      />
      <TaskForkDialog
        key={forkDialogOpen ? `open-${currentRuntimeTask?.taskId ?? 'none'}` : 'closed'}
        open={forkDialogOpen}
        source={currentRuntimeTask}
        runtimeWork={state.runtimeWork}
        currentProject={activeConversationProject}
        devices={state.devices}
        requiresStop={paneIsBusy}
        onOpenChange={setForkDialogOpen}
        onStopCurrentResponse={() => paneSession.pauseCurrentResponse()}
        onPrepareDeviceWorkspace={onPrepareDeviceWorkspace}
        onDeleteDeviceWorkspace={onDeleteDeviceWorkspace}
        onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
        onGetProjectWorkspaceRoot={onGetProjectWorkspaceRoot}
        onListDeviceDirectories={onListDeviceDirectories}
        onCreateDeviceDirectory={onCreateDeviceDirectory}
        onFork={async target => {
          await forkCurrentRuntimeTask(target, { onError: paneSession.reportError })
        }}
      />
      <TransientNotice
        message={notice?.message ?? continueInIm.notice?.message ?? null}
        tone={notice?.tone ?? continueInIm.notice?.tone}
        onClear={() => {
          setNotice(null)
          continueInIm.clearNotice()
        }}
      />
      {slash.rewind && <RewindDialog {...slash.rewind} />}
      {slash.nativeTerminal && <NativeSlashTerminalDialog {...slash.nativeTerminal} />}
    </div>
    </ApprovalActivityScope>
  )
})
