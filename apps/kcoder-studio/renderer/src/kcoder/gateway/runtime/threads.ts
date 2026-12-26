import { startThreadWithReceipt } from '../../gatewayThreadReceipt'
import { isContract } from '../../../../../shared/generated/validator.mjs'
import i18n from '@/i18n'
import { studioWorkMode } from '@/features/workbench/studioWorkMode'
import { studioCreationParams, studioPresentationParams } from '../../studioPresentation'
import { computerUseConsent } from '../../computerUseConsent'
import { computerUseStates } from '../../computerUseState'
import { computerUseTurnParams } from '../../gatewayComputerUse'
import { createRandomUuid } from '@/lib/random-id'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { negotiateModelSelector } from '../../../../../shared/modelSelection'
import {
  executionReasoningEffort,
  executionSelectedModel,
  executionServiceTier,
} from '../../executionParameters'
import { executionModeParams, turnModeParams } from '../../gatewayExecutionModes'
import { messagePrompt, messageTitle } from '../../gatewayMessageInput'
import { normalizeKnowledgeHubSelection, writeKnowledgeHubSelection } from '../../gatewayKnowledgeHub'
import { KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY } from '../../../../../shared/knowledgeHubMethods.mjs'
import { GatewayRpcError, safeGatewayFailureDiagnostic, type GatewayServer } from '../../gatewayRpc'
import { ModelConfigurationRequiredError, TaskCreationRejectedError, PROVIDER_CONFIGURATION_REQUIRED, THREAD_MCP_SETUP_FAILED, taskDefinitionRejectionMessage } from '../../runtimeTaskCreationError'
import { emitRuntimeEvent as emit } from '../../gatewayServiceBridge'
import { isTemporaryTaskCreate, startTaskThread } from '../../gatewayTemporaryThread'
import { turnPermissionParams } from '../../gatewayTurnPermissions'
import { turnCollaborationModeParams } from '../../gatewayTurnCollaborationMode'
import { startTurnWithReceipt, TurnAcceptanceUnknownError } from '../../gatewayTurnReceipt'
import { modelSelectionModeParams } from '../../modelSelectionMode'
import { EXECUTOR_EVENT, record, runtimeTaskId, text, type GatewayTask } from './contracts'
import type { GatewayRuntimeCore } from './core'
import { observeAcceptedTurnReceipt } from './turnReceiptObservation'
import { clearPendingSteersForTask } from './turnSteer'
import { buildRuntimeTaskTitle } from '@/features/workbench/workbenchRuntimeHelpers'

export async function disposeTemporaryTask(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>
) {
  const address = record(params.address)
  const taskId = this.resolveTaskId(text(params.taskId) ?? text(address.taskId))
  const task = taskId ? this.tasks.get(taskId) : undefined
  if (!task || !taskId) return { disposed: false }
  if (!task.ephemeral) throw new Error('只能关闭临时会话，不能删除普通会话')
  const client = this.clientByTask.get(taskId)
  if (!client) throw new Error('临时会话的连接已丢失，请重新连接运行目标')
  // Preserve ownership and turn mappings until disposal is acknowledged.
  const result = await client.request('thread/dispose', { threadId: task.threadId })
  this.toolPathPreviews.clearTask(taskId)
  clearPendingSteersForTask(this, taskId, task.threadId)
  this.activeTurnByTask.get(taskId)?.complete()
  this.clientByTask.delete(taskId)
  this.tasks.delete(taskId)
  this.threadByTask.delete(taskId)
  this.taskByThread.delete(this.threadKey(task.serverId, task.threadId))
  this.activeTurnByTask.delete(taskId)
  for (const [alias, canonical] of this.canonicalTaskByRequested) {
    if (canonical === taskId) this.canonicalTaskByRequested.delete(alias)
  }
  client.close()
  return result
}

export async function createTask(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  server: GatewayServer,
  assertScope: () => Promise<void> = async () => {}
) {
  const ephemeral = isTemporaryTaskCreate(params)
  const initialKnowledge = record(params.initialKnowledgeHubSelection)
  const initialKnowledgeSelection = initialKnowledge.selection
  const expectedKnowledgeSelection = normalizeKnowledgeHubSelection(initialKnowledgeSelection)
  const rejectKnowledgeHub = (message: string, cause?: unknown) =>
    new TaskCreationRejectedError(message, cause, { kind: 'creation-rejected', deviceId: server.id })
  if (params.initialKnowledgeHubSelection !== undefined &&
      (ephemeral || params.sideSource || initialKnowledge.deviceId !== server.id ||
        expectedKnowledgeSelection.length === 0)) {
    throw rejectKnowledgeHub(i18n.t('knowledgeHub:errors.scopeChanged'))
  }
  const execution = record(params.executionRequest)
  const collaborationMode = params.collaborationMode ?? execution.collaborationMode
  const clientMessageId = text(params.clientMessageId) ?? text(execution.clientMessageId)
  const reasoningEffort = executionReasoningEffort(execution)
  const proxyUrl = this.compatibility.executionProxyUrl(execution)
  const serviceTier = executionServiceTier(execution)
  const modelSelection = record(params.modelSelection)
  let selectionMode = params.modelSelectionMode ?? execution.modelSelectionMode
  let selectedModel =
    executionSelectedModel(execution, modelSelection) ?? text(modelSelection.providerId)
  const requestedTaskId = text(params.taskId) ?? text(execution.task_id) ?? createRandomUuid()
  if (this.compatibility.isRuntimeTaskId(requestedTaskId)) {
    throw new Error('任务 ID 使用了运行目标保留命名空间')
  }
  const rawPrompt = messagePrompt(execution, params.message)
  if (this.canonicalTaskByRequested.has(requestedTaskId)) {
    throw new Error(`任务已存在：${requestedTaskId}`)
  }
  // The gateway reuses one resident-thread app-server connection per workspace while
  // each task retains independent client ownership for precise notification,
  // approval/question, and terminal-resource routing.
  const workspacePath = text(params.workspacePath) ?? server.workspacePath ?? '/'
  let client = await this.connectClient(server, 'runtime', workspacePath)
  const readCollaborationParams = () => {
    try {
      return turnCollaborationModeParams(collaborationMode, client, params)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new TaskCreationRejectedError(message, error, {
        kind: 'creation-rejected', deviceId: server.id,
      })
    }
  }
  let prompt: string
  let collaborationParams: ReturnType<typeof turnCollaborationModeParams>
  let started: Awaited<ReturnType<typeof startTaskThread>> | undefined
  try {
    await assertScope()
    readCollaborationParams()
    if (initialKnowledgeSelection &&
        client.supportsExperimental?.(KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY) !== true) {
      throw rejectKnowledgeHub(i18n.t('knowledgeHub:session.unsupported'))
    }
    studioCreationParams(
      { ...params, sessionMode: executionModeParams(params, client).sessionMode },
      client
    )
    modelSelectionModeParams(selectionMode, client, selectedModel ?? undefined)
    selectedModel = (await negotiateModelSelector(client, selectedModel)) ?? null
    const sharedContext = await this.sharedRuntimeContext(client)
    prompt = await this.remoteSessions.promptWithAttachmentsForClient(
      rawPrompt,
      execution,
      server,
      client,
      sharedContext
    )
    await assertScope()
    started = await startTaskThread(client, {
      serverId: server.id,
      workspacePath,
      params,
      model: selectedModel,
      creationRequestId: requestedTaskId,
      recoverClient: async () => {
        await assertScope()
        const recovered = await this.connectClient(server, 'runtime', workspacePath)
        try {
          await assertScope()
          return recovered
        } catch (error) {
          recovered.close()
          throw error
        }
      },
      onRecoveredClient: recovered => {
        if (client !== recovered) client.close()
        client = recovered
      },
    })
    if (params.agentDefinition) {
      const actualModel = text(started?.thread?.selectedModel)
      if (actualModel) {
        selectedModel = actualModel
        selectionMode = 'explicit'
      }
    }
    if (
      params.studioWorkMode === 'kworker' &&
      (!params.sessionMode || params.sessionMode === 'default') &&
      started?.thread?.studioWorkMode !== 'kworker'
    ) {
      throw new Error(i18n.t('workbench.work_mode.unconfirmed'))
    }
    await assertScope()
    collaborationParams = readCollaborationParams()
  } catch (error) {
    if (started?.thread?.id) {
      try {
        await client.request(ephemeral ? 'thread/dispose' : 'thread/delete', {
          threadId: started.thread.id,
        })
      } catch {
        /* No turn was submitted; do not recover into another account. */
      }
    }
    client.close()
    if (!started?.thread?.id && error instanceof GatewayRpcError &&
        error.reason === 'remote' && error.code === PROVIDER_CONFIGURATION_REQUIRED) {
      throw new ModelConfigurationRequiredError(server.id, error)
    }
    if (!started?.thread?.id && error instanceof GatewayRpcError &&
        error.reason === 'remote' && error.code === THREAD_MCP_SETUP_FAILED) {
      throw new TaskCreationRejectedError(i18n.t('workbench.thread_mcp_setup_failed', { error: error.message }), error,
        { kind: 'creation-rejected', deviceId: server.id })
    }
    if (!started?.thread?.id && error instanceof GatewayRpcError && error.reason === 'remote') {
      const message = taskDefinitionRejectionMessage(error)
      if (message) {
        throw new TaskCreationRejectedError(message, error, {
          kind: 'creation-rejected',
          deviceId: server.id,
        })
      }
    }
    throw error
  }
  const threadId = text(started?.thread?.id)
  if (!threadId) {
    client.close()
    throw new Error('KCoder app-server 未返回 thread id')
  }
  const deleteEmptyThread = async () => {
    try {
      await client.request(ephemeral ? 'thread/dispose' : 'thread/delete', { threadId })
    } catch {
      // Preserve the original creation error; deletion only reclaims a resident thread whose turn never started successfully.
    }
  }
  // The app-server thread id is the only task identity that survives a renderer reload. Return
  // and route this deterministic id from the first response so a deep link does not change after
  // hydration reconstructs the task from persisted history.
  const taskId = runtimeTaskId(server, threadId)
  if (this.tasks.has(taskId)) {
    await deleteEmptyThread()
    client.close()
    throw new Error(`任务已存在：${taskId}`)
  }
  this.canonicalTaskByRequested.set(requestedTaskId, taskId)
  this.threadByTask.set(taskId, threadId)
  this.taskByThread.set(this.threadKey(server.id, threadId), taskId)
  this.bindTaskClient(taskId, client)
  const now = Date.now()
  const createdTask: GatewayTask = {
    ...(ephemeral ? { ephemeral: true } : {}),
    serverId: server.id,
    taskId,
    threadId,
    workspacePath,
    ...(text(params.runtimeProjectKey) ? { projectKey: text(params.runtimeProjectKey)! } : {}),
    ...(text(params.runtimeProjectName) ? { projectName: text(params.runtimeProjectName)! } : {}),
    title: text(params.title) ?? messageTitle(execution, rawPrompt),
    runtime: 'kcoder',
    ...modelSelectionModeParams(selectionMode, client, selectedModel ?? undefined),
    ...(selectedModel ? { model: selectedModel } : {}),
    persisted: false,
    running: true,
    createdAt: now,
    updatedAt: now,
    ...(started?.thread?.agentDefinition
      ? { agentDefinition: started.thread.agentDefinition }
      : {}),
    studioWorkMode: studioWorkMode(started?.thread?.studioWorkMode),
    runtimeHandle: {
      threadId,
      studioWorkMode: studioWorkMode(started?.thread?.studioWorkMode),
      ...(started?.thread?.agentDefinition
        ? { agentDefinition: started.thread.agentDefinition }
        : {}),
    },
  }
  this.tasks.set(taskId, createdTask)
  try {
    await assertScope()
    if (Array.isArray(initialKnowledgeSelection)) {
      try {
        const result = record(await writeKnowledgeHubSelection(client, threadId, initialKnowledgeSelection))
        const savedThread = record(result.thread)
        if (savedThread.id !== threadId ||
            JSON.stringify(normalizeKnowledgeHubSelection(savedThread.knowledgeHubSelection)) !==
              JSON.stringify(expectedKnowledgeSelection)) {
          throw new Error('Unconfirmed initial knowledge base selection')
        }
        await assertScope()
      } catch (error) {
        throw rejectKnowledgeHub(i18n.t('knowledgeHub:session.firstSendSaveFailed'), error)
      }
    }
    await this.updateTaskMetadata(
      createdTask,
      {
        title: createdTask.title,
        ...(selectedModel ? { model: selectedModel } : {}),
      },
      {
        title: createdTask.title,
        automaticTitle: !text(params.title) ||
          createdTask.title === buildRuntimeTaskTitle(text(params.message) ?? rawPrompt),
        ...(selectedModel ? { model: selectedModel } : {}),
        createdAt: now,
        updatedAt: now,
      }
    )
    // An initial goal must exist in the engine before it builds the first model
    // request. A renderer-only goal seed is not an active persistent goal.
    if (params.initialGoal != null) {
      await this.setTaskGoal({ ...record(params.initialGoal), taskId })
    }
    if (!ephemeral) await this.linkManagedWorktreeConversation(server, createdTask)
  } catch (error) {
    this.tasks.delete(taskId)
    this.canonicalTaskByRequested.delete(requestedTaskId)
    this.threadByTask.delete(taskId)
    this.taskByThread.delete(this.threadKey(server.id, threadId))
    this.clientByTask.delete(taskId)
    await deleteEmptyThread()
    client.close()
    throw error
  }
  this.pendingTurnStartByTask.add(taskId)
  let turnStartAttempted = false
  let initialTurnAccepted = false
  let initialTurnId: string | undefined
  try {
    await assertScope()
    turnStartAttempted = true
    const desktopConnectionId = client.diagnosticConnection?.connectionId
    const submitted = await startTurnWithReceipt(
      client,
      {
        ...turnModeParams(params, client),
        ...collaborationParams,
        ...studioPresentationParams(createdTask.studioWorkMode, client),
        ...computerUseTurnParams(params, client, server),
        ...modelSelectionModeParams(selectionMode, client, selectedModel ?? undefined),
        threadId,
        input: [{ type: 'text', text: prompt }],
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(proxyUrl !== null ? { proxyUrl } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...turnPermissionParams(execution, client),
      },
      async () => {
        await assertScope()
        const recovered = await this.readyTaskClient(createdTask)
        await assertScope()
        return recovered
      }
    )
    await assertScope()
    const turn = submitted.result
    const turnId = text(turn.turn?.id)
    if (!turnId) throw new Error('KCoder app-server 未返回 turn id')
    initialTurnAccepted = true
    initialTurnId = turnId
    const desktop = computerUseStates.get(server.id, taskId)
    if (
      params.computerUse &&
      submitted.client === client &&
      this.clientByTask.get(taskId) === client &&
      client.diagnosticConnection?.connectionId === desktopConnectionId &&
      !(desktop?.turnId === turnId && desktop.diagnostic?.authorization === 'revoked') &&
      client.supportsExperimental?.('computerUseSessionAuthorizationV1') === true
    )
      computerUseConsent.grant(server.id, taskId, this, client)
    this.pendingTurnStartByTask.delete(taskId)
    const terminalReceipt = ['completed', 'failed', 'interrupted'].includes(turn.turn?.status ?? '')
    if (terminalReceipt) {
      const current = this.tasks.get(taskId) ?? createdTask
      this.tasks.set(taskId, { ...current, persisted: true, running: false, updatedAt: Date.now() })
    }
    if (!this.completedTurnKeys.delete(`${taskId}:${turnId}`) && !terminalReceipt) {
      this.trackActiveTurn(taskId, turnId, false, collaborationParams.collaborationMode)
      observeAcceptedTurnReceipt(this, taskId, turnId, submitted.client, { threadId, clientMessageId: clientMessageId ?? undefined })
    }
  } catch (error) {
    this.pendingTurnStartByTask.delete(taskId)
    try {
      await assertScope()
    } catch (scopeError) {
      if (!turnStartAttempted) await deleteEmptyThread()
      // A submitted/uncertain old-account turn is not a new-account failure.
      // Do not reconnect, replay its prompt, or emit its data into the new scope.
      throw scopeError
    }
    if (error instanceof TurnAcceptanceUnknownError) {
      // Preserve the discoverable thread and the caller's draft. Unknown acceptance
      // is not a model failure and cannot safely trigger automatic re-submission.
      const current = this.tasks.get(taskId) ?? createdTask
      this.tasks.set(taskId, { ...current, persisted: true, updatedAt: Date.now() })
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    this.tasks.set(taskId, {
      ...createdTask,
      persisted: true,
      running: false,
      updatedAt: Date.now(),
    })
    const failedTurnId = `turn-start-failed-${createRandomUuid()}`
    await emit(EXECUTOR_EVENT, {
      event: 'response.created',
      payload: { taskId, subtaskId: failedTurnId, deviceId: server.id, data: {} },
    }).catch(emitError =>
      console.warn('[KCoder] 无法创建首轮失败投影', safeGatewayFailureDiagnostic(emitError))
    )
    await emit(EXECUTOR_EVENT, {
      event: 'response.failed',
      payload: {
        taskId,
        subtaskId: failedTurnId,
        deviceId: server.id,
        ...(error instanceof GatewayRpcError &&
        record(error.data).error_type === 'local_runtime_error'
          ? { type: 'local_runtime_error' }
          : {}),
        data: { message, retryable: true },
      },
    }).catch(emitError =>
      console.warn('[KCoder] 无法报告首轮发送失败', safeGatewayFailureDiagnostic(emitError))
    )
  }
  return {
    accepted: true,
    ...(initialTurnId ? { initialTurnId } : {}),
    ...(expectedKnowledgeSelection.length > 0 ? { initialTurnAccepted } : {}),
    deviceId: server.id,
    taskId,
    workspacePath,
    runtime: 'kcoder',
    runtimeHandle: { threadId, studioWorkMode: createdTask.studioWorkMode },
  }
}

export async function forkTaskAtTurn(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const source = record(params.source)
  const sourceTaskId = this.resolveTaskId(text(params.taskId) ?? text(source.taskId))
  const lastTurnId = text(params.lastTurnId) ?? text(params.last_turn_id)
  if (!sourceTaskId || !lastTurnId) {
    return {
      accepted: false,
      success: false,
      runtime: 'kcoder',
      source,
      target: record(params.target),
      error: '分叉任务缺少源任务或 lastTurnId',
      code: 'bad_request',
    }
  }
  let task = this.tasks.get(sourceTaskId)
  if (!task) {
    await this.hydrateAllPersistedTasks()
    task = this.tasks.get(sourceTaskId)
  }
  if (!task) {
    return {
      accepted: false,
      success: false,
      runtime: 'kcoder',
      source,
      target: record(params.target),
      error: '源任务不存在或尚未恢复',
      code: 'task_not_found',
    }
  }
  const requestedTask = text(source.taskId)
  const requestedDevice = text(source.deviceId)
  const requestedPath = text(source.workspacePath)
  const handle = record(source.runtimeHandle)
  const requestedThreads = [source.threadId, handle.sessionId, handle.session_id, handle.threadId, handle.thread_id].map(text)
  if ((requestedTask && this.resolveTaskId(requestedTask) !== sourceTaskId) ||
      (requestedDevice && requestedDevice !== task.serverId) ||
      (requestedPath && !sameWorkspacePath(requestedPath, task.workspacePath)) ||
      requestedThreads.some(id => id && id !== task.threadId)) {
    return {
      accepted: false, success: false, runtime: 'kcoder', source, target: record(params.target),
      code: 'fork_source_mismatch', error: i18n.t('workbench.fork_source_mismatch'),
    }
  }
  const target = record(params.target)
  const targetDeviceId = text(target.deviceId) ?? task.serverId
  const targetWorkspacePath = text(target.workspacePath) ?? task.workspacePath
  if (
    targetDeviceId !== task.serverId ||
    !sameWorkspacePath(targetWorkspacePath, task.workspacePath)
  ) {
    return {
      accepted: false,
      success: false,
      runtime: 'kcoder',
      source: { deviceId: task.serverId, taskId: task.taskId },
      target,
      error: '按回合分叉必须保留在源 KCoder 服务器和工作区；跨服务器请新建任务',
      code: 'cross_device_fork_unsupported',
    }
  }
  const server = (await this.servers()).find(item => item.id === task.serverId)
  if (!server) throw new Error(`任务服务器已不存在：${task.serverId}`)
  const sourceClient = this.clientByTask.get(task.taskId) ?? (await this.resumeTask(task))
  if (sourceClient.supportsExperimental?.('threadForkReceiptsV1') !== true)
    throw new Error(i18n.t('workbench.fork_receipts_upgrade_required'))
  let acceptedTarget: Record<string, unknown> | undefined
  try {
    const started = await startThreadWithReceipt(sourceClient, {
      threadId: task.threadId, lastTurnId, cwd: task.workspacePath, excludeTurns: true,
      clientRequestId: text(params.clientRequestId) ?? createRandomUuid(),
    }, () => this.connectClient(server, 'runtime', task.workspacePath), 'thread/fork')
    const forked = started.result as { thread?: {
      id?: string; studioWorkMode?: 'kcoder' | 'kworker'
      agentDefinition?: import('../../../../../shared/generated/contracts').AgentTaskBinding
      channelTaskSource?: import('../../../../../shared/generated/contracts').ChannelTaskSource
    } }
    const threadId = text(forked.thread?.id)
    if (!threadId) throw new Error('KCoder app-server 未返回分叉 thread id')
    const taskId = runtimeTaskId(server, threadId)
    acceptedTarget = { deviceId: server.id, taskId, threadId, workspacePath: task.workspacePath,
      runtimeHandle: { threadId, studioWorkMode: studioWorkMode(forked.thread?.studioWorkMode) } }
    const client = started.client === sourceClient
      ? await this.connectClient(server, 'runtime', task.workspacePath) : started.client
    if (started.client === sourceClient) {
      try { await client.request('thread/resume', { threadId }) }
      catch (error) { client.close(); throw error }
    }
    const now = Date.now()
    const parent = { taskId: task.taskId, threadId: task.threadId, lastTurnId }
    const forkTask: GatewayTask = {
      serverId: server.id,
      taskId,
      threadId,
      workspacePath: task.workspacePath,
      ...(task.projectKey ? { projectKey: task.projectKey } : {}),
      ...(task.projectName ? { projectName: task.projectName } : {}),
      title: text(params.title) ?? i18n.t('workbench.fork_title', { title: task.title }),
      runtime: 'kcoder',
      ...(task.model ? { model: task.model } : {}),
      persisted: true,
      running: false,
      createdAt: now,
      updatedAt: now,
      studioWorkMode: studioWorkMode(forked.thread?.studioWorkMode),
      ...(isContract('AgentTaskBinding', forked.thread?.agentDefinition)
        ? { agentDefinition: forked.thread!.agentDefinition }
        : {}),
      ...(isContract('ChannelTaskSource', forked.thread?.channelTaskSource)
        ? { channelTaskSource: forked.thread!.channelTaskSource }
        : {}),
      runtimeHandle: {
        threadId,
        studioWorkMode: studioWorkMode(forked.thread?.studioWorkMode),
        ...(isContract('AgentTaskBinding', forked.thread?.agentDefinition)
          ? { agentDefinition: forked.thread!.agentDefinition }
          : {}),
        ...(isContract('ChannelTaskSource', forked.thread?.channelTaskSource)
          ? { channelTaskSource: forked.thread!.channelTaskSource }
          : {}),
      },
      parent,
    }
    this.tasks.set(taskId, forkTask)
    this.threadByTask.set(taskId, threadId)
    this.taskByThread.set(this.threadKey(server.id, threadId), taskId)
    this.bindTaskClient(taskId, client)
    try {
      await this.updateTaskMetadata(
        forkTask,
        {
          title: forkTask.title,
          ...(forkTask.model ? { model: forkTask.model } : {}),
          parent,
        },
        {
          title: forkTask.title,
          ...(forkTask.model ? { model: forkTask.model } : {}),
          parent,
          updatedAt: now,
        }
      )
    } catch (error) {
      this.tasks.delete(taskId)
      this.threadByTask.delete(taskId)
      this.taskByThread.delete(this.threadKey(server.id, threadId))
      this.clientByTask.delete(taskId)
      client.close()
      throw error
    }
    return {
      success: true,
      accepted: true,
      source: { deviceId: task.serverId, taskId: task.taskId },
      target: {
        deviceId: server.id,
        taskId,
        threadId,
        workspacePath: task.workspacePath,
        runtimeHandle: {
          threadId,
          ...(forkTask.studioWorkMode === 'kworker'
            ? { studioWorkMode: forkTask.studioWorkMode }
            : {}),
        },
      },
      runtime: 'kcoder',
    }
  } catch (error) {
    if (acceptedTarget) return {
      success: true, accepted: true,
      source: { deviceId: task.serverId, taskId: task.taskId },
      target: acceptedTarget, runtime: 'kcoder', warning: i18n.t('workbench.fork_created_open_failed'),
    }
    throw error
  }
}
