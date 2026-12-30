import type {
  RuntimeSubagentListResponse,
  RuntimeSubagentLiveResponse,
  RuntimeSubagentAddressRequest,
  RuntimeSubagentCommandReadResponse,
  RuntimeSubagentCommandsResponse,
  RuntimeSubagentStopResponse,
  RuntimeSubagentRun,
} from '@/types/subagents'
import type {
  ArchivedConversationsListRequest,
  ArchivedConversationsListResponse,
  BindRuntimeTaskIMSessionsRequest,
  BindRuntimeTaskIMSessionsResponse,
  DeleteDeviceWorkspaceRequest,
  DeleteDeviceWorkspaceResponse,
  DeviceWorkspaceResponse,
  DeviceWorkspacePrepareRequest,
  DeviceWorkspacePrepareResponse,
  DeviceWorkspaceUpsert,
  RuntimeGlobalIMNotificationUpdateRequest,
  RuntimeGuidanceRequest,
  RuntimeGuidanceResponse,
  RuntimeInterruptAndSendRequest,
  RuntimeRollbackRequest,
  RuntimeGoalClearRequest,
  RuntimeGoalClearResponse,
  RuntimeGoalGetRequest,
  RuntimeSessionModesRequest,
  RuntimeSessionModesResponse,
  RuntimeGoalGetResponse,
  RuntimeGoalSetRequest,
  RuntimeGoalSetResponse,
  RuntimeFileChangesRevertRequest,
  RuntimeFileChangesRevertResponse,
  RuntimeIMNotificationSettingsResponse,
  RuntimeArchiveProjectConversationsRequest,
  RuntimeArchivedConversationBulkRequest,
  RuntimeArchivedConversationBulkResponse,
  RuntimeArchivedConversationCleanupResponse,
  RuntimeCompactRequest,
  RuntimeRewindPreviewRequest,
  RuntimeRewindApplyRequest,
  RuntimeRewindPreview,
  RuntimeRewindResult,
  RuntimeSendRequest,
  RuntimeSendResponse,
  RuntimeSubagentSteerRequest,
  RuntimeSubagentSteerResponse,
  RuntimeSubagentArtifactRequest,
  RuntimeSubagentArtifactResponse,
  RuntimeTaskAddress,
  RuntimeTaskCancelRequest,
  RuntimeTaskArchiveResponse,
  RuntimeTaskCancelResponse,
  RuntimeTaskShortenWaitResponse,
  RuntimeTaskCreateRequest,
  RuntimeTaskCreateResponse,
  RuntimeTaskCreationReadRequest,
  RuntimeTaskCreationReadResponse,
  RuntimeTaskForkRequest,
  RuntimeTaskForkResponse,
  RuntimeTaskRenameRequest,
  RuntimeTaskIMNotificationSubscriptionRequest,
  RuntimeTaskIMNotificationSubscriptionResponse,
  RuntimeTranscriptRequest,
  RuntimeTranscriptResponse,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
  RuntimeWorkspaceSearchRequest,
  RuntimeWorkspaceSearchResponse,
  RuntimeWorkspaceOpenRequest,
  RuntimeWorkspaceOpenResponse,
  RuntimeLocalProjectUpsertRequest,
  RuntimeLocalProjectUpsertResponse,
  RuntimeWorkspaceRemoveRequest,
  RuntimeWorkspaceRenameRequest,
  RuntimeWorkListResponse,
  RuntimeProjectAppearanceRequest,
  RuntimeProjectActivateRequest,
  RuntimeProjectPinRequest,
  RuntimeProjectReorderRequest,
  RuntimeRemoteProjectsSyncRequest,
  RuntimeProjectTaskReorderRequest,
  RuntimeSidebarMutationResponse,
  RuntimeTaskPinRequest,
  RuntimeWorktreeArchivePreviewResponse,
  RuntimeWorktreeArchiveRequest,
  RuntimeWorktreeForgetRequest,
  RuntimeWorktreeListResponse,
  RuntimeWorktreeMutationResponse,
  RuntimeWorktreePathRequest,
  RuntimeWorktreePrepareRequest,
  RuntimeWorktreeRevisionRequest,
  RuntimeWorktreeSettings,
  RuntimeWorktreeSettingsPatch,
} from '@/types/api'
import type { HttpClient } from './http'
import type { KeybindingOverride } from '@/lib/keybindings'

// Backend-relay servers keep no creation record, so every request reads as
// unavailable; the typed request keeps the shared service signature.
const readUnavailableRuntimeTaskCreation: (
  request: RuntimeTaskCreationReadRequest
) => Promise<RuntimeTaskCreationReadResponse> = () => Promise.resolve({ status: 'unavailable' })

export function createRuntimeWorkApi(client: HttpClient) {
  return {
    readRuntimeTaskCreation: readUnavailableRuntimeTaskCreation,
    listRuntimeWork(
      onProgress?: (snapshot: RuntimeWorkListResponse) => void
    ): Promise<RuntimeWorkListResponse> {
      // Backend-relay servers return an ordinary complete snapshot.
      void onProgress
      return client.get('/runtime-work')
    },
    getKeybindings(): Promise<{ keybindings: KeybindingOverride[] }> {
      return client.get('/runtime-work/keybindings')
    },
    updateKeybindings(data: {
      keybindings: KeybindingOverride[]
    }): Promise<{ keybindings: KeybindingOverride[] }> {
      return client.put('/runtime-work/keybindings', data)
    },
    upsertDeviceWorkspace(data: DeviceWorkspaceUpsert): Promise<DeviceWorkspaceResponse> {
      return client.post('/runtime-work/device-workspaces', data)
    },
    prepareDeviceWorkspace(
      data: DeviceWorkspacePrepareRequest
    ): Promise<DeviceWorkspacePrepareResponse> {
      return client.post('/runtime-work/device-workspaces/prepare', data)
    },
    deleteDeviceWorkspace(
      data: DeleteDeviceWorkspaceRequest
    ): Promise<DeleteDeviceWorkspaceResponse> {
      const params = new URLSearchParams({
        project_id: String(data.projectId),
        device_id: data.deviceId,
        workspace_path: data.workspacePath,
      })
      return client.delete(`/runtime-work/device-workspaces?${params.toString()}`)
    },
    getRuntimeTranscript(request: RuntimeTranscriptRequest): Promise<RuntimeTranscriptResponse> {
      return client.post('/runtime-work/transcript', request)
    },
    searchRuntimeWork(data: RuntimeWorkSearchRequest): Promise<RuntimeWorkSearchResponse> {
      return client.post('/runtime-work/search', data)
    },
    searchRuntimeWorkspace(
      data: RuntimeWorkspaceSearchRequest
    ): Promise<RuntimeWorkspaceSearchResponse> {
      return client.post('/runtime-work/workspace/search', data)
    },
    revertRuntimeFileChanges(
      request: RuntimeFileChangesRevertRequest
    ): Promise<RuntimeFileChangesRevertResponse> {
      return client.post('/runtime-work/file-changes/revert', request)
    },
    sendRuntimeMessage(data: RuntimeSendRequest): Promise<RuntimeSendResponse> {
      return client.post('/runtime-work/send', data)
    },
    interruptAndSendRuntimeMessage(
      data: RuntimeInterruptAndSendRequest
    ): Promise<RuntimeSendResponse> {
      return client.post('/runtime-work/interrupt-and-send', data)
    },
    rollbackRuntimeTask(data: RuntimeRollbackRequest): Promise<RuntimeSendResponse> {
      return client.post('/runtime-work/rollback', data)
    },
    previewRuntimeRewind(_data: RuntimeRewindPreviewRequest): Promise<RuntimeRewindPreview> {
      return Promise.reject(new Error('REWIND_UNAVAILABLE'))
    },
    applyRuntimeRewind(_data: RuntimeRewindApplyRequest): Promise<RuntimeRewindResult> {
      return Promise.reject(new Error('REWIND_UNAVAILABLE'))
    },
    compactRuntimeTask(data: RuntimeCompactRequest): Promise<RuntimeSendResponse> {
      void data
      return Promise.reject(new Error('上下文压缩只支持本机 KCoder App'))
    },
    guideRuntimeTask(data: RuntimeGuidanceRequest): Promise<RuntimeGuidanceResponse> {
      return client.post('/runtime-work/guidance', data)
    },
    readSubagentArtifact(
      _data: RuntimeSubagentArtifactRequest
    ): Promise<RuntimeSubagentArtifactResponse> {
      void _data
      return Promise.reject(new Error('subagent 报告读取只支持本机 KCoder App'))
    },
    listRuntimeSubagents(data: {
      address: RuntimeTaskAddress
      agentId?: string
      expectedBackgroundRun?: RuntimeSubagentRun
    }): Promise<RuntimeSubagentListResponse> {
      void data
      return Promise.reject(
        new Error('KCoder addressed subagent API is unavailable on this transport')
      )
    },
    subscribeRuntimeSubagentConversation(
      data: import('@/types/subagents').RuntimeSubagentAddressRequest,
      handler: (event: import('@/types/subagents').RuntimeSubagentConversationEvent) => void
    ): Promise<import('@/types/subagents').RuntimeSubagentConversationSubscription> {
      void data
      void handler
      return Promise.reject(
        new Error('Real-time subagent conversations require the KCoder Gateway transport')
      )
    },
    readRuntimeSubagentLive(
      data: RuntimeSubagentAddressRequest & { previousRevision?: number }
    ): Promise<RuntimeSubagentLiveResponse> {
      void data
      return Promise.reject(
        new Error('KCoder addressed subagent API is unavailable on this transport')
      )
    },
    readRuntimeSubagentCommand(
      data: RuntimeSubagentAddressRequest & { clientMessageId: string }
    ): Promise<RuntimeSubagentCommandReadResponse> {
      void data
      return Promise.reject(
        new Error('KCoder addressed subagent API is unavailable on this transport')
      )
    },
    listRuntimeSubagentCommands(
      data: RuntimeSubagentAddressRequest & {
        offset?: number
        limit?: number
        receiptEpoch?: number
      }
    ): Promise<RuntimeSubagentCommandsResponse> {
      void data
      return Promise.reject(
        new Error('KCoder addressed subagent API is unavailable on this transport')
      )
    },
    archiveRuntimeSubagentCommands(
      data: RuntimeSubagentAddressRequest & { expectedEpoch: number; confirmedMessageIds: string[] }
    ): Promise<{ receiptEpoch: number }> {
      void data
      return Promise.reject(
        new Error('KCoder addressed subagent API is unavailable on this transport')
      )
    },
    stopRuntimeSubagent(
      data: RuntimeSubagentAddressRequest & { expectedBackgroundRun: RuntimeSubagentRun }
    ): Promise<RuntimeSubagentStopResponse> {
      void data
      return Promise.reject(
        new Error('KCoder addressed subagent API is unavailable on this transport')
      )
    },
    steerRuntimeSubagent(data: RuntimeSubagentSteerRequest): Promise<RuntimeSubagentSteerResponse> {
      return client.post('/runtime-work/subagents/steer', data)
    },
    getRuntimeGoal(data: RuntimeGoalGetRequest): Promise<RuntimeGoalGetResponse> {
      return client.post('/runtime-work/goal/get', data)
    },
    getRuntimeSessionModes(
      _data: RuntimeSessionModesRequest
    ): Promise<RuntimeSessionModesResponse> {
      void _data
      return Promise.reject(new Error('此运行时不支持 KCoder 执行模式查询'))
    },
    setRuntimeGoal(data: RuntimeGoalSetRequest): Promise<RuntimeGoalSetResponse> {
      return client.post('/runtime-work/goal/set', data)
    },
    clearRuntimeGoal(data: RuntimeGoalClearRequest): Promise<RuntimeGoalClearResponse> {
      return client.post('/runtime-work/goal/clear', data)
    },
    openRuntimeWorkspace(data: RuntimeWorkspaceOpenRequest): Promise<RuntimeWorkspaceOpenResponse> {
      return client.post('/runtime-work/workspaces/open', data)
    },
    upsertLocalRuntimeProject(
      data: RuntimeLocalProjectUpsertRequest
    ): Promise<RuntimeLocalProjectUpsertResponse> {
      return client.post('/runtime-work/projects/local', data)
    },
    renameRuntimeWorkspace(
      data: RuntimeWorkspaceRenameRequest
    ): Promise<RuntimeWorkspaceOpenResponse> {
      return client.post('/runtime-work/workspaces/rename', data)
    },
    removeRuntimeWorkspace(
      data: RuntimeWorkspaceRemoveRequest
    ): Promise<RuntimeWorkspaceOpenResponse> {
      return client.post('/runtime-work/workspaces/remove', data)
    },
    reorderRuntimeProjects(
      data: RuntimeProjectReorderRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/reorder', data)
    },
    setRuntimeProjectPinned(
      data: RuntimeProjectPinRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/pin', data)
    },
    setRuntimeProjectAppearance(
      data: RuntimeProjectAppearanceRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/appearance', data)
    },
    syncRuntimeRemoteProjects(
      data: RuntimeRemoteProjectsSyncRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/sync-remote', data)
    },
    activateRuntimeProject(
      data: RuntimeProjectActivateRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/projects/activate', data)
    },
    reorderRuntimeProjectTasks(
      data: RuntimeProjectTaskReorderRequest
    ): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/tasks/reorder', data)
    },
    setRuntimeTaskPinned(data: RuntimeTaskPinRequest): Promise<RuntimeSidebarMutationResponse> {
      return client.post('/runtime-work/sidebar/tasks/pin', data)
    },
    getWorktreeSettings(data: { deviceId: string }): Promise<RuntimeWorktreeSettings> {
      return client.post('/runtime-work/worktrees/settings', data)
    },
    updateWorktreeSettings(data: RuntimeWorktreeSettingsPatch): Promise<RuntimeWorktreeSettings> {
      return client.put('/runtime-work/worktrees/settings', data)
    },
    listWorktrees(data: { deviceId: string }): Promise<RuntimeWorktreeListResponse> {
      return client.post('/runtime-work/worktrees/list', data)
    },
    prepareWorktree(data: RuntimeWorktreePrepareRequest): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/prepare', data)
    },
    previewWorktreeArchive(
      data: RuntimeWorktreePathRequest
    ): Promise<RuntimeWorktreeArchivePreviewResponse> {
      return client.post('/runtime-work/worktrees/archive/preview', data)
    },
    archiveWorktree(data: RuntimeWorktreeArchiveRequest): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/archive', data)
    },
    restoreWorktree(
      data: RuntimeWorktreeRevisionRequest
    ): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/restore', data)
    },
    forgetWorktree(data: RuntimeWorktreeForgetRequest): Promise<RuntimeWorktreeMutationResponse> {
      return client.post('/runtime-work/worktrees/forget', data)
    },
    bindRuntimeTaskImSessions(
      data: BindRuntimeTaskIMSessionsRequest
    ): Promise<BindRuntimeTaskIMSessionsResponse> {
      return client.post('/runtime-work/im-sessions', data)
    },
    getImNotificationSettings(): Promise<RuntimeIMNotificationSettingsResponse> {
      return client.get('/runtime-work/im-notifications')
    },
    updateGlobalImNotification(
      data: RuntimeGlobalIMNotificationUpdateRequest
    ): Promise<RuntimeIMNotificationSettingsResponse> {
      return client.put('/runtime-work/im-notifications/global', data)
    },
    subscribeRuntimeTaskNotifications(
      data: RuntimeTaskIMNotificationSubscriptionRequest
    ): Promise<RuntimeTaskIMNotificationSubscriptionResponse> {
      return client.put('/runtime-work/im-notifications/runtime-task', data)
    },
    unsubscribeRuntimeTaskNotifications(
      address: RuntimeTaskAddress
    ): Promise<RuntimeTaskIMNotificationSubscriptionResponse> {
      return client.post('/runtime-work/im-notifications/runtime-task/unsubscribe', address)
    },
    archiveRuntimeTask(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archive', address)
    },
    renameRuntimeTask(data: RuntimeTaskRenameRequest): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/rename', data)
    },
    listArchivedConversations(
      data: ArchivedConversationsListRequest = {}
    ): Promise<ArchivedConversationsListResponse> {
      return client.post('/runtime-work/archived-conversations/list', data)
    },
    archiveConversation(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archived-conversations/archive', address)
    },
    archiveProjectConversations(
      data: RuntimeArchiveProjectConversationsRequest
    ): Promise<RuntimeArchivedConversationBulkResponse> {
      return client.post('/runtime-work/archived-conversations/archive-project', data)
    },
    archiveAllConversations(): Promise<RuntimeArchivedConversationBulkResponse> {
      return client.post('/runtime-work/archived-conversations/archive-all', {})
    },
    unarchiveConversation(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archived-conversations/unarchive', address)
    },
    deleteArchivedConversation(address: RuntimeTaskAddress): Promise<RuntimeTaskArchiveResponse> {
      return client.post('/runtime-work/archived-conversations/delete', address)
    },
    deleteArchivedConversationsBulk(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationBulkResponse> {
      return client.post('/runtime-work/archived-conversations/delete-bulk', data)
    },
    previewArchivedConversationCleanup(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationCleanupResponse> {
      return client.post('/runtime-work/archived-conversations/cleanup-preview', data)
    },
    cleanupArchivedConversations(
      data: RuntimeArchivedConversationBulkRequest
    ): Promise<RuntimeArchivedConversationCleanupResponse> {
      return client.post('/runtime-work/archived-conversations/cleanup', data)
    },
    cancelRuntimeTask(address: RuntimeTaskCancelRequest): Promise<RuntimeTaskCancelResponse> {
      return client.post('/runtime-work/cancel', address)
    },
    shortenWaitRuntimeTask(address: RuntimeTaskAddress): Promise<RuntimeTaskShortenWaitResponse> {
    // Cloud targets have no KCoder wait-shortening channel; reject gracefully.
      void address
      return Promise.resolve({ accepted: false, shortened: false })
    },
    createRuntimeTask(data: RuntimeTaskCreateRequest): Promise<RuntimeTaskCreateResponse> {
      return client.post('/runtime-work/create', data)
    },
    forkRuntimeTask(data: RuntimeTaskForkRequest): Promise<RuntimeTaskForkResponse> {
      return client.post('/runtime-work/fork', data)
    },
  }
}
