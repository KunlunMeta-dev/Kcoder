import { isCurrentInteractionTaskBinding } from './interactions'
import { getTaskGoalObservation } from './goalObservation'
import { emitExperienceSignal } from '@/features/experience-improvement/experienceSignals'
import { studioPresentationParams } from '../../studioPresentation'
import { computerUseConsent } from '../../computerUseConsent'
import { computerUseStates } from '../../computerUseState'
import { computerUseTurnParams } from '../../gatewayComputerUse'
import i18n from '@/i18n'
import { RuntimeInputRejectedError } from '../../rpcOutcome'
import { createRandomUuid } from '@/lib/random-id'
import { checkContinuedAgentRun, invalidateAgentList, readAgentArtifact } from './agentRequests'
import { agentConnection, requestedAgentRun, sameAgentRun, exactAgentUnavailable } from './agentRunConstraint'
import { isAgentSteerResult } from '../../../../../shared/generated/contractGuards.mjs'
import type { CollaborationMode } from '../../../../../shared/generated/contracts'
import { sameWorkspacePath } from '@/lib/workspace-path-identity'
import { negotiateModelSelector } from '../../../../../shared/modelSelection'
import { isAutomaticPeerTurn } from '../../../../../shared/peerTurnFailure'
import {
  executionReasoningEffort,
  executionSelectedModel,
  executionServiceTier,
} from '../../executionParameters'
import { turnModeParams } from '../../gatewayExecutionModes'
import { messagePrompt } from '../../gatewayMessageInput'
import { buildRuntimeTaskTitle } from '@/features/workbench/workbenchRuntimeHelpers'
import { GatewayRpcError, type GatewayServer, safeGatewayFailureDiagnostic } from '../../gatewayRpc'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { emitRuntimeEvent as emit } from '../../gatewayServiceBridge'
import { turnPermissionParams } from '../../gatewayTurnPermissions'
import { turnCollaborationModeParams } from '../../gatewayTurnCollaborationMode'
import { startTurnWithReceipt, TurnAcceptanceUnknownError } from '../../gatewayTurnReceipt'
import { modelSelectionModeParams } from '../../modelSelectionMode'
import {
  type ActiveGatewayTurn,
  EXECUTOR_EVENT,
  type GatewayTask,
  record,
  text,
} from './contracts'
import type { GatewayRuntimeCore } from './core'
import { assertTaskIndexOwner, hydratePersistedTask, needsTaskIndexReview } from './coldTaskIndex'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import { captureAccountContextRevision } from '../../accountContextEvents'
import { observeAcceptedTurnReceipt } from './turnReceiptObservation'
import { deliverGuidanceFallback, trySteerRunningTurn } from './turnSteer'
import { notifyRuntimeWorkChanged } from '../../runtimeWorkEvents'
import { releaseUnviewedTaskClient } from './sessionLifetime'
import { isHistoryOnlyTask, NativeHistoryOnlyError } from './historyOnlyTask'
import { captureResidencyOwner, isThreadEvicted, isThreadMaintenanceBusy, isThreadNotResident, reactivateEvictedThread, requestResidentTask, requestResidentTaskRpc } from './threadResidency'
import { bindSessionAddressExpectation, rememberSessionAddressExpectation, captureRequestSessionAddressExpectation } from './sessionAddressExpectation'
import { interruptedTurnRecoveryClientMessageId, parseInterruptedTurnRecovery } from '../../../../../shared/interruptedTurnRecovery'
import { forgetInterruptedTurnRecovery, readInterruptedTurnRecovery } from './interruptedTurnRecovery'
import { transcriptSnapshotRunning } from '../../threadRunSummary'

export async function sendTask(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  server: GatewayServer,
  interruptFirst: boolean,
  expectedClient?: GatewayClient
) {
  const address = record(params.address)
  const taskId = this.resolveTaskId(text(params.taskId) ?? text(address.taskId))
  if (!taskId) return sendTaskInner.call(this, params, server, interruptFirst, expectedClient)
  const originalTask = this.tasks.get(taskId)
  if (originalTask) rememberSessionAddressExpectation(this, originalTask,
    Object.hasOwn(params, 'expectedSessionAddress') ? params.expectedSessionAddress : address.expectedSessionAddress)
  this.pendingTaskInputs ??= new Map()
  let pending = this.pendingTaskInputs.get(taskId)
  if (!pending) this.pendingTaskInputs.set(taskId, pending = new Set())
  const ticket = Symbol('task-input')
  pending.add(ticket)
  let unknown = false
  try {
    return await sendTaskInner.call(this, params, server, interruptFirst, expectedClient)
  } catch (error) {
    unknown = error instanceof TurnAcceptanceUnknownError
    throw error
  } finally {
    pending.delete(ticket)
    if (this.pendingTaskInputs.get(taskId) === pending && pending.size === 0) {
      this.pendingTaskInputs.delete(taskId)
      // An unknown receipt cannot prove that no turn was accepted.
      if (!unknown) releaseUnviewedTaskClient(this, taskId)
    }
  }
}

async function sendTaskInner(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>,
  server: GatewayServer,
  interruptFirst: boolean,
  expectedClient?: GatewayClient
) {
  const address = record(params.address)
  const taskId = this.resolveTaskId(text(params.taskId) ?? text(address.taskId))
  const threadId = (taskId && this.threadByTask.get(taskId)) ?? text(address.threadId)
  const questionResponse = record(
    params.requestUserInputResponse ?? params.request_user_input_response
  )
  if (Object.keys(questionResponse).length > 0) {
    return this.respondToTaskQuestion(taskId, questionResponse)
  }
  const execution = record(params.executionRequest)
  const clientMessageId = text(params.clientMessageId) ?? text(execution.clientMessageId)
  if (!taskId || !threadId) throw new Error('任务地址或消息不完整')
  const retryFromTurnId = text(params.retryFromTurnId)
  const collaborationMode = retryFromTurnId ? undefined : (params.collaborationMode ?? execution.collaborationMode)
  const retryFromAttemptId = text(params.retryFromAttemptId)
  if (isAutomaticPeerTurn({ turnId: retryFromTurnId, attemptId: retryFromAttemptId })) {
    throw new RuntimeInputRejectedError(i18n.t('chat:assistant_error.peer_turn_manual_continuation'))
  }
  const retryCurrentConfiguration = params.retryModelConfiguration === 'current'
  const rawPrompt = retryFromTurnId ? '' : messagePrompt(execution, params.message)
  const task = this.tasks.get(taskId)
  const reasoningEffort = executionReasoningEffort(execution)
  const proxyUrl = this.compatibility.executionProxyUrl(execution)
  const serviceTier = executionServiceTier(execution)
  const explicitModel =
    executionSelectedModel(execution, record(params.modelSelection)) ??
    text(record(params.modelSelection).providerId)
  if (!task) throw new Error('任务连接已失效，请重新打开或恢复任务')
  assertTaskIndexOwner(this, task)
  const requestedRecovery = parseInterruptedTurnRecovery(params.interruptedTurnRecoveryV1)
  const recoverySourceCurrent = Object.hasOwn(params, 'interruptedTurnRecoveryV1')
    ? this.captureReadSource(server.id) : undefined
  const assertRecoveryClient = (selectedClient: GatewayClient) => {
    if (!recoverySourceCurrent) return
    const current = this.tasks.get(taskId)
    const observed = current && readInterruptedTurnRecovery(selectedClient, current)
    if (!recoverySourceCurrent() || !current || !requestedRecovery || !observed ||
      requestedRecovery.turnId !== observed.turnId ||
      requestedRecovery.attemptId !== observed.attemptId ||
      requestedRecovery.reason !== observed.reason ||
      clientMessageId !== interruptedTurnRecoveryClientMessageId(requestedRecovery) ||
      text(address.threadId) !== threadId || current.threadId !== threadId ||
      text(address.deviceId) !== current.serverId ||
      !sameWorkspacePath(text(address.workspacePath), current.workspacePath) ||
      server.id !== current?.serverId || current.running ||
      this.clientByTask.get(taskId) !== selectedClient ||
      this.appServerDisconnectedClients.has(selectedClient) || this.disconnectRecoveryByTask.has(taskId) ||
      this.isRestartingServer(server.id) ||
      this.activeTurnByTask.has(taskId) || this.pendingTurnStartByTask.has(taskId) ||
      retryFromTurnId || interruptFirst || params.resubmit === true)
      throw new RuntimeInputRejectedError(i18n.t('chat:interrupted_turn.recovery_unavailable'))
  }
  const assertExpectedClient = (selectedClient: GatewayClient) => {
    if (!expectedClient) return
    const currentTask = this.tasks.get(taskId)
    if (
      selectedClient !== expectedClient ||
      this.clientByTask.get(taskId) !== expectedClient ||
      currentTask?.serverId !== task.serverId ||
      currentTask.threadId !== task.threadId ||
      server.id !== task.serverId
    ) throw new TurnAcceptanceUnknownError(new Error('Guidance fallback owner changed'))
  }
  let client = await this.readyTaskClient(task)
  assertExpectedClient(client)
  assertRecoveryClient(client)
  turnCollaborationModeParams(collaborationMode, client, params)
  studioPresentationParams(task.studioWorkMode, client)
  if (retryCurrentConfiguration && (!retryFromTurnId || !retryFromAttemptId || !explicitModel)) {
    throw new Error(i18n.t('workbench.failed_turn_current_identity_required'))
  }
  if (retryCurrentConfiguration && !client.supportsExperimental?.('retryModelConfigurationV1')) {
    throw new Error(i18n.t('workbench.failed_turn_current_unsupported'))
  }

  let modelSelectionMode =
    params.modelSelectionMode ??
    execution.modelSelectionMode ??
    (!explicitModel && !retryFromTurnId ? task.modelSelectionMode : undefined)
  let requestedModel =
    retryFromTurnId && !explicitModel
      ? undefined
      : modelSelectionMode === 'follow_target_default'
        ? explicitModel
        : (explicitModel ?? task.model)
  let selectedModel = requestedModel
  modelSelectionModeParams(modelSelectionMode, client, selectedModel, retryFromTurnId)
  selectedModel = await negotiateModelSelector(client, selectedModel)
  if (interruptFirst) {
    const active = this.activeTurnByTask.get(taskId)
    if (active) {
      if (active.interruptPending)
        return { accepted: false, deviceId: server.id, taskId, error: i18n.t('workbench.runtime_interrupt_pending') }
      const assertOwner = captureResidencyOwner(this, task, client)
      active.interruptPending = true
      try {
        const result = await client.request<{ interrupted?: boolean }>('turn/interrupt', {
          threadId,
          turnId: active.turnId,
        })
        if (result.interrupted !== true) throw new Error('KCoder app-server 未能中断当前任务')
        await this.waitForTurnCompletion(active)
        try { assertOwner() } catch {
          return { accepted: false, deviceId: server.id, taskId, error: i18n.t('workbench.runtime_interrupt_changed') }
        }
        if (this.activeTurnByTask.has(taskId)) throw new Error(i18n.t('workbench.runtime_interrupt_changed'))
      } catch (error) {
        // The old turn's stop may be uncertain, but this replacement has not
        // reached turn/start. Do not look for a receipt for an unsent input.
        return { accepted: false, deviceId: server.id, taskId,
          error: error instanceof Error ? error.message : String(error) }
      } finally {
        delete active.interruptPending
      }
    }
  }
  const updatedAt = Date.now()
  if (!client.collectionRestricted) emitExperienceSignal({ name: 'task.requested', deviceId: task.serverId, taskId,
    properties: { requestedModel: selectedModel, selectionSource: modelSelectionMode ?? 'unknown',
      transport: server.transport, workMode: task.studioWorkMode, action: retryFromTurnId ? 'retry' : 'submit' } })
  if (!retryFromTurnId && task && selectedModel && selectedModel !== task.model) {
    await this.updateTaskMetadata(
      task,
      { model: selectedModel },
      {
        ...this.taskMetadata.get(this.threadKey(task.serverId, task.threadId)),
        model: selectedModel,
        updatedAt,
      }
    )
  }
  // Metadata writes may span a connection replacement; reacquire the client from the latest recovery generation before sending.
  client = await this.readyTaskClient(task)
  assertExpectedClient(client)
  modelSelectionMode =
    params.modelSelectionMode ??
    execution.modelSelectionMode ??
    (!explicitModel && !retryFromTurnId ? task.modelSelectionMode : undefined)
  requestedModel =
    retryFromTurnId && !explicitModel
      ? undefined
      : modelSelectionMode === 'follow_target_default'
        ? explicitModel
        : (explicitModel ?? task.model)
  modelSelectionModeParams(modelSelectionMode, client, requestedModel, retryFromTurnId)
  selectedModel = await negotiateModelSelector(client, requestedModel)
  const sharedContext = retryFromTurnId ? null : await this.sharedRuntimeContext(client)
  if (
    retryFromTurnId &&
    (!client.supportsExperimental?.('failedTurnContinuationV1') ||
      !client.supportsExperimental?.('turnRetryOperationV1') ||
      (Boolean(retryFromAttemptId && retryFromAttemptId !== retryFromTurnId) &&
        !client.supportsExperimental?.('turnAttemptRetryV1')))
  ) {
    throw new Error(i18n.t('workbench.failed_turn_continuation_unsupported'))
  }
  const prompt = retryFromTurnId
    ? ''
    : await this.remoteSessions.promptWithAttachmentsForClient(
        rawPrompt,
        execution,
        server,
        client,
        sharedContext!,
        threadId
      )
  // A normal send in an approved session renews its turn-scoped lease. Do not
  // silently downgrade an approved desktop request to a plain model turn.
  const desktopClient = client
  const desktopConnectionId = client.diagnosticConnection?.connectionId
  const sessionDesktopApproved = collaborationMode !== 'plan' &&
    computerUseConsent.owns(server.id, taskId, this, client)
  const desktopParams = computerUseTurnParams(
    sessionDesktopApproved
      ? { ...params, computerUse: { approved: true, target: 'local_windows_desktop' } }
      : params,
    client,
    server,
    Boolean(retryFromTurnId),
    sessionDesktopApproved,
    !params.computerUse && sessionDesktopApproved
  )
  let turnId: string
  let receiptStatus: string | undefined
  assertRecoveryClient(client)
  if (requestedRecovery) {
    type RecoveryTranscript = { thread?: unknown; messages?: unknown[] }
    const connection = client.diagnosticConnection?.connectionId
    const fields = { threadId, limit: 8 }
    const observation = await (connection && client.requestOnConnection
      ? client.requestOnConnection<RecoveryTranscript>(connection, 'thread/read', fields)
      : client.request<RecoveryTranscript>('thread/read', fields)
    ).catch(error => { throw new RuntimeInputRejectedError(error) })
    assertRecoveryClient(client)
    const latest = Array.isArray(observation.messages)
      ? observation.messages.map(record).findLast(row => text(row.turnId) &&
          (row.role === 'user' || row.role === 'assistant') && row.origin !== 'runtime')
      : undefined
    if (text(record(observation.thread).id) !== threadId ||
      transcriptSnapshotRunning(observation.thread, undefined) !== false ||
      text(latest?.turnId) !== requestedRecovery.turnId ||
      (text(latest?.attemptId) && latest?.attemptId !== requestedRecovery.attemptId))
      throw new RuntimeInputRejectedError(i18n.t('chat:interrupted_turn.recovery_unavailable'))
  }
  const collaborationParams = turnCollaborationModeParams(collaborationMode, client, params)
  if (retryFromTurnId) this.completedTurnKeys.delete(`${taskId}:${retryFromTurnId}`)
  this.pendingTurnStartByTask.add(taskId)
  try {
    assertTaskIndexOwner(this, task)
    assertExpectedClient(client)
    const assertResidencyOwner = captureResidencyOwner(this, task, client)
    const submitted = await startTurnWithReceipt(
      client,
      {
        ...(retryFromTurnId
          ? {
              retryFromTurnId,
              // One recovery of one failed turn: any client that computes the
              // same name is answered with the attempt that already accepted it
              // instead of starting a second one (R054).
              ...(retryFromAttemptId && client.supportsExperimental?.('turnAttemptRetryV1')
                ? { retryFromAttemptId }
                : {}),
              retryOperationId: `retry:${threadId}:${retryFromAttemptId || retryFromTurnId}${retryCurrentConfiguration ? ':current' : ''}`,
              ...(retryCurrentConfiguration ? { retryModelConfiguration: 'current' } : {}),
            }
          : turnModeParams(params, client)),
        ...collaborationParams,
        ...studioPresentationParams(task.studioWorkMode, client),
        ...modelSelectionModeParams(modelSelectionMode, client, selectedModel, retryFromTurnId),
        threadId,
        input: retryFromTurnId ? [] : [{ type: 'text', text: prompt }],
        ...(!retryFromTurnId && clientMessageId ? { clientMessageId } : {}),
        ...(params.resubmit === true ? { resubmit: true } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(proxyUrl !== null ? { proxyUrl } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...turnPermissionParams(execution, client),
        ...desktopParams,
      },
      () => this.readyTaskClient(task),
      // An evicted thread is resumed on this same connection, so its attachments
      // stay valid; a guidance fallback must keep its exact original client.
      expectedClient || requestedRecovery ? undefined : {
        notResident: error => client.supportsExperimental?.('threadResidencyV1') === true &&
          isThreadNotResident(error, threadId, task.serverId),
        reactivate: current => {
          assertResidencyOwner()
          return reactivateEvictedThread(this, task, current)
        },
      }
    )
    client = submitted.client
    const turn = submitted.result
    if (submitted.recovered || turn.turn?.status !== 'running') receiptStatus = turn.turn?.status
    if (this.clientByTask.get(taskId) !== client || this.disconnectRecoveryByTask.has(taskId) ||
      (recoverySourceCurrent && !recoverySourceCurrent())) {
      if (expectedClient || requestedRecovery)
        throw new TurnAcceptanceUnknownError(new Error('Input owner changed after turn receipt'))
      throw new Error('消息发送期间任务连接再次中断，请重试')
    }
    const resolvedTurnId = text(turn.turn?.id)
    if (!resolvedTurnId) throw new Error('KCoder app-server 未返回 turn id')
    turnId = resolvedTurnId
    forgetInterruptedTurnRecovery(client, taskId)
    const desktop = computerUseStates.get(server.id, taskId)
    if (
      params.computerUse &&
      desktopParams.computerUse &&
      desktopClient === client &&
      client.diagnosticConnection?.connectionId === desktopConnectionId &&
      !(desktop?.turnId === turnId && desktop.diagnostic?.authorization === 'revoked') &&
      client.supportsExperimental?.('computerUseSessionAuthorizationV1') === true
    )
      computerUseConsent.grant(server.id, taskId, this, client)
    const acceptedMode = modelSelectionModeParams(
      modelSelectionMode,
      client,
      selectedModel,
      retryFromTurnId
    ).modelSelectionMode
    if (acceptedMode) {
      task.modelSelectionMode = acceptedMode
      const currentTask = this.tasks.get(taskId)
      if (currentTask) this.tasks.set(taskId, { ...currentTask, modelSelectionMode: acceptedMode })
    } else if (explicitModel) {
      task.modelSelectionMode = 'explicit'
      const currentTask = this.tasks.get(taskId)
      if (currentTask) this.tasks.set(taskId, { ...currentTask, modelSelectionMode: 'explicit' })
    }
  } catch (error) {
    this.pendingTurnStartByTask.delete(taskId)
    if (error instanceof TurnAcceptanceUnknownError) throw error
    if (error instanceof GatewayRpcError && error.code === -32003) {
      // The rejected input was not accepted; the existing turn still owns
      // this runtime. Do not invent a terminal event or replay the input.
      this.tasks.set(taskId, {
        ...(this.tasks.get(taskId) ?? task),
        running: true,
        updatedAt: Date.now(),
      })
      notifyRuntimeWorkChanged()
      throw new Error(i18n.t('workbench.runtime_turn_still_running'), { cause: error })
    }
    if (retryFromTurnId) {
      if (
        error instanceof GatewayRpcError &&
        error.code === -32602 &&
        error.message.includes('retry_model_incompatible:')
      ) {
        throw new Error(i18n.t('workbench.failed_turn_current_incompatible'), { cause: error })
      }
      if (error instanceof GatewayRpcError && error.code === -32046) {
        throw new Error(i18n.t('workbench.failed_turn_continuation_unavailable'), {
          cause: error,
        })
      }
      throw error
    }
    // A maintenance rejection admitted nothing; the same input may be resent later.
    const message = isThreadMaintenanceBusy(error)
      ? i18n.t('workbench.thread_maintenance_busy')
      : error instanceof Error ? error.message : String(error)
    this.tasks.set(taskId, { ...task, running: false, updatedAt: Date.now() })
    // After rejecting turn/start, the server emits neither turn/started nor
    // turn/completed. Project a terminal failure so the optimistically inserted
    // user message stops waiting and becomes retryable.
    const failedTurnId = `turn-start-failed-${createRandomUuid()}`
    await emit(EXECUTOR_EVENT, {
      event: 'response.created',
      payload: { taskId, subtaskId: failedTurnId, deviceId: task.serverId, data: {} },
    }).catch(emitError =>
      console.warn('[KCoder] 无法创建 turn/start 失败投影', safeGatewayFailureDiagnostic(emitError))
    )
    await emit(EXECUTOR_EVENT, {
      event: 'response.failed',
      payload: {
        taskId,
        subtaskId: failedTurnId,
        deviceId: task.serverId,
        ...(error instanceof GatewayRpcError &&
        record(error.data).error_type === 'local_runtime_error'
          ? { type: 'local_runtime_error' }
          : {}),
        data: { message, retryable: true },
      },
    }).catch(emitError =>
      console.warn('[KCoder] 无法报告 turn/start 失败', safeGatewayFailureDiagnostic(emitError))
    )
    throw error
  }
  this.pendingTurnStartByTask.delete(taskId)
  const completedBeforeAcknowledgement =
    this.completedTurnKeys.delete(`${taskId}:${turnId}`) ||
    (receiptStatus !== undefined && receiptStatus !== 'running')
  if (receiptStatus !== undefined) {
    const current = this.tasks.get(taskId)
    if (current)
      this.tasks.set(taskId, {
        ...current,
        running: receiptStatus === 'running',
        updatedAt: Date.now(),
      })
    window.dispatchEvent(
      new CustomEvent('kcoder:turn-receipt-reconciled', {
        detail: { taskId, deviceId: server.id },
      })
    )
  }
  if (!completedBeforeAcknowledgement) {
    this.trackActiveTurn(taskId, turnId, false, collaborationParams.collaborationMode)
    observeAcceptedTurnReceipt(this, taskId, turnId, client, {
      threadId,
      ...(retryFromTurnId
        ? { retryOperationId: `retry:${threadId}:${retryFromAttemptId || retryFromTurnId}${retryCurrentConfiguration ? ':current' : ''}` }
        : { clientMessageId: clientMessageId ?? undefined }),
    })
  }
  if (task && !completedBeforeAcknowledgement) {
    this.tasks.set(taskId, {
      ...task,
      ...(selectedModel ? { model: selectedModel } : {}),
      running: true,
      updatedAt,
    })
  }
  return { accepted: true, deviceId: server.id, taskId, turnId }
}

export async function resumeTask(
  this: GatewayRuntimeCore,
  task: GatewayTask
): Promise<GatewayClient> {
  if (isHistoryOnlyTask(this, task)) throw new NativeHistoryOnlyError()
  const existing = this.resumeClientByTask.get(task.taskId)
  if (existing) return existing
  const attempt = this.resumeTaskOnce(task)
  this.resumeClientByTask.set(task.taskId, attempt)
  void attempt
    .finally(() => {
      if (this.resumeClientByTask.get(task.taskId) === attempt) {
        this.resumeClientByTask.delete(task.taskId)
      }
    })
    .catch(() => undefined)
  return attempt
}

export async function readyTaskClient(
  this: GatewayRuntimeCore,
  task: GatewayTask
): Promise<GatewayClient> {
  assertTaskIndexOwner(this, task)
  if (needsTaskIndexReview(this, task) && this.compatibility.isRuntimeTaskId(task.taskId))
    await hydratePersistedTask.call(this, task.taskId, { deviceId: task.serverId, threadId: task.threadId })
  if (isHistoryOnlyTask(this, task)) throw new NativeHistoryOnlyError()
  for (let attempt = 0; attempt < 16; attempt += 1) {
    assertTaskIndexOwner(this, task)
    if (this.isRestartingServer(task.serverId))
      throw new Error('KCoder app-server restart is in progress')
    const recovery = this.disconnectRecoveryByTask.get(task.taskId)
    if (recovery) {
      await recovery
      continue
    }
    const client = this.clientByTask.get(task.taskId)
    if (client) {
      // Let the queued close handler install the next recovery generation before confirming that this connection can send.
      await Promise.resolve()
      if (
        this.clientByTask.get(task.taskId) === client &&
        !this.disconnectRecoveryByTask.has(task.taskId)
      ) {
        if (this.isRestartingServer(task.serverId))
          throw new Error('KCoder app-server restart is in progress')
        // The app-server announced an idle eviction of this thread; resume it
        // on the same connection before the next thread-scoped request.
        if (isThreadEvicted(client, task.threadId)) {
          await reactivateEvictedThread(this, task, client)
          continue
        }
        bindSessionAddressExpectation(this, task, client)
        return client
      }
      continue
    }
    await this.resumeTask(task)
  }
  throw new Error('任务连接持续变化，无法安全发送请求')
}

export async function taskDescriptor(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const accountCurrent = captureAccountContextRevision()
  captureRequestSessionAddressExpectation(this, params, accountCurrent)
  const address = record(params.address)
  const requestedTaskId = text(params.taskId) ?? text(address.taskId)
  let taskId = this.resolveTaskId(requestedTaskId)
  let task = taskId ? this.tasks.get(taskId) : undefined
  let indexedTargetScope: string | undefined
  if (needsTaskIndexReview(this, task) && this.compatibility.isRuntimeTaskId(requestedTaskId)) {
    const indexed = await hydratePersistedTask.call(this, requestedTaskId!, params)
    indexedTargetScope = indexed.targetScope
    taskId = this.resolveTaskId(requestedTaskId)
    task = taskId ? this.tasks.get(taskId) : undefined
  }
  if (!taskId || !task) throw new Error('任务地址不存在或尚未恢复')
  assertTaskIndexOwner(this, task)
  const server = (await this.servers()).find(item => item.id === task.serverId)
  if (!server) throw new Error(`任务服务器已不存在：${task.serverId}`)
  if (indexedTargetScope !== undefined && hookTargetScope(server) !== indexedTargetScope)
    throw new Error('ORIGINAL_TASK_TARGET_CHANGED')
  rememberSessionAddressExpectation(this, task, Object.hasOwn(params, 'expectedSessionAddress')
    ? params.expectedSessionAddress : address.expectedSessionAddress, accountCurrent)
  return { taskId, task, server }
}

export async function taskConnection(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const { taskId, task, server } = await this.taskDescriptor(params)
  const client = await this.readyTaskClient(task)
  return { taskId, task, server, client }
}

export async function compactTask(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const { taskId, task, client } = await this.taskConnection(params)
  if (this.activeTurnByTask.has(taskId)) throw new Error('任务运行中，暂时无法压缩上下文')
  // Rejections for an evicted thread precede admission; one resend is safe.
  try {
    await requestResidentTask(this, task, client,
      current => current.request('thread/compact', { threadId: task.threadId }), { retry: true })
  } catch (error) {
    if (error instanceof GatewayRpcError && error.code === -32030 &&
        record(error.data).kind === 'thread_compaction_cancelled')
      return { accepted: true, taskId }
    throw error
  }
  const current = this.tasks.get(taskId)
  if (current?.threadId === task.threadId && this.clientByTask.get(taskId) === client)
    this.tasks.set(taskId, { ...current, updatedAt: Date.now() })
  return { accepted: true, taskId }
}

export async function rollbackTask(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const { taskId, task, server, client } = await this.taskConnection(params)
  if (this.activeTurnByTask.has(taskId)) throw new Error('任务运行中，暂时无法编辑上一条消息')
  const collaborationMode = params.collaborationMode ?? record(params.executionRequest).collaborationMode
  const result = await requestResidentTask(this, task, client,
    current => {
      turnCollaborationModeParams(collaborationMode, current, params)
      return current.request<{ turn?: number; failedFiles?: number; removedMessages?: number }>('thread/rollback', {
        threadId: task.threadId,
      })
    }, { retry: true })
  if (Number(result.failedFiles ?? 0) > 0) {
    throw new Error(`回滚未完整恢复 ${result.failedFiles} 个文件，已停止提交替换消息`)
  }
  if (Number(result.removedMessages ?? 0) <= 0) {
    throw new Error('压缩后的上下文中已找不到上一条消息边界，无法安全提交替换消息')
  }
  const sent = await this.sendTask(params, server, false)
  if (sent.accepted && result.turn === 1 && !task.ephemeral && !task.parent) {
    const key = this.threadKey(task.serverId, task.threadId)
    const previous = this.taskMetadata.get(key)
    const current = this.tasks.get(taskId)
    const replacement = text(params.message)
    if (previous?.automaticTitle && previous.title === task.title && replacement &&
        current?.threadId === task.threadId && current.title === task.title) {
      const title = buildRuntimeTaskTitle(replacement)
      if (title !== task.title) {
        try {
          await this.updateTaskMetadata(current, { title }, { ...previous, title, updatedAt: Date.now() })
          const latest = this.tasks.get(taskId)
          if (latest?.threadId === task.threadId && latest.title === task.title) {
            this.tasks.set(taskId, { ...latest, title })
          }
        } catch (error) {
          // The replacement was already admitted. A metadata failure must never replay it.
          console.warn('[KCoder Studio] Automatic title refresh failed', safeGatewayFailureDiagnostic(error))
        }
      }
    }
  }
  return sent
}

export async function revertTaskFileChanges(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>
) {
  const { task, client } = await this.taskConnection(params)
  const fileChanges = record(params.fileChanges ?? params.file_changes)
  const artifactId = text(fileChanges.artifact_id)
  if (!artifactId) throw new Error('文件变更缺少服务器 artifact id')
  const workspacePath = text(fileChanges.workspace_path) ?? task.workspacePath
  if (!sameWorkspacePath(workspacePath, task.workspacePath)) {
    throw new Error('文件变更所属工作区与任务不一致')
  }
  const result = await client.request<{
    success?: boolean
    stdout?: unknown
    stderr?: string
  }>('device/execute', {
    deviceId: task.serverId,
    command_key: 'turn_file_changes_revert',
    threadId: task.threadId,
    path: task.workspacePath,
    args: [artifactId],
    timeout_seconds: 30,
    max_output_bytes: 64 * 1024,
  })
  const stdout = record(result.stdout)
  const authoritative = record(stdout.file_changes)
  if (!text(authoritative.artifact_id)) {
    throw new Error(result.stderr || 'Git 无法安全回滚这组文件变更')
  }
  const reverted = { ...authoritative, device_id: task.serverId }
  return { fileChanges: reverted, file_changes: reverted }
}

export async function guideTask(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const { taskId, task, server, client } = await this.taskConnection(params)
  const attachmentIds = Array.isArray(params.attachmentIds)
    ? params.attachmentIds
    : Array.isArray(params.attachment_ids)
      ? params.attachment_ids
      : []
  if (attachmentIds.length > 0 && !Array.isArray(params.attachments)) {
    throw new RuntimeInputRejectedError('KCoder 网关不支持仅使用云端 attachmentIds 的引导附件')
  }
  let rawMessage: string
  try {
    rawMessage = messagePrompt({ attachments: params.attachments }, params.message)
  } catch (error) {
    throw new RuntimeInputRejectedError(error)
  }
  const message = this.promptWithApplicationContext(
    rawMessage,
    params.additionalContext ?? params.additional_context
  )
  const guidanceId =
    text(params.clientGuidanceId) ?? text(params.client_guidance_id) ?? createRandomUuid()
  const running = this.activeTurnByTask.get(taskId)
  const threadId = task.threadId
  const runningClient = this.clientByTask.get(taskId)
  // Prefer steering the running turn: the guidance reaches the model after the
  // current tool batch instead of cancelling the work in progress.
  if (running && !running.internal && threadId && runningClient) {
    const steered = await trySteerRunningTurn(this, runningClient, {
      taskId,
      serverId: server.id,
      threadId,
      turnId: running.turnId,
      guidanceId,
      message: rawMessage,
      prompt: message,
      ...(running.collaborationMode ? { collaborationMode: running.collaborationMode } : {}),
      ...(Array.isArray(params.attachments) ? { attachments: params.attachments } : {}),
    })
    if (steered.kind === 'queued') {
      return { success: true, steered: true, guidanceId, turnId: steered.turnId }
    }
  }
  const response = await deliverGuidanceFallback(this, runningClient ?? client, {
    taskId,
    serverId: server.id,
    threadId,
    turnId: running?.turnId,
    guidanceId,
    message: rawMessage,
    prompt: message,
    ...(running?.collaborationMode ? { collaborationMode: running.collaborationMode } : {}),
    interruptFirst: this.activeTurnByTask.has(taskId),
    ...(Array.isArray(params.attachments) ? { attachments: params.attachments } : {}),
  })
  const turnId = this.activeTurnByTask.get(taskId)?.turnId
  return { ...response, success: response.accepted === true, guidanceId, turnId }
}

export async function steerSubagent(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  let prepared
  try {
    const expected = requestedAgentRun(params)
    const continuation = params.continueOriginalRun === true
    const immediate = params.interruptAndSend === true
    if ((continuation && immediate) || ((continuation || immediate) && !expected)) throw exactAgentUnavailable()
    const connection = await agentConnection(
      this, params, expected, continuation ? 'agentExactContinuationV1' : 'agentExactControlV1'
    )
    if (connection.client.supportsExperimental?.('agentSteering') !== true) {
      throw new Error('当前 KCoder app-server 不支持定向调整子智能体')
    }
    const agentId = text(params.agentId) ?? text(params.agent_id)
    const message = text(params.message)
    if (!agentId || !message) throw new Error('子智能体地址或调整消息不完整')
    if (new TextEncoder().encode(message).byteLength > 64 * 1024) {
      throw new Error('子智能体调整消息超过 64 KiB 限制')
    }
    if (immediate && connection.client.supportsExperimental?.('agentInterruptAndSendV1') !== true) {
      throw exactAgentUnavailable()
    }
    prepared = { ...connection, expected, continuation, immediate, agentId, message }
  } catch (error) {
    // The worker has not received a command at this point. After dispatch,
    // an ownership or receipt mismatch must still be treated as unconfirmed.
    throw Object.assign(
      new RuntimeInputRejectedError(error),
      error instanceof GatewayRpcError ? { code: error.code } : {}
    )
  }
  const { expected, continuation, immediate, taskId, task, server, client, assertCurrent, agentId, message } =
    prepared
  const clientMessageId =
    text(params.clientMessageId) ?? text(params.client_message_id) ?? createRandomUuid()
  invalidateAgentList(this, taskId)
  let result: Record<string, unknown>
  try {
    const method = immediate ? 'agent/interruptAndSend' : continuation ? 'agent/continue' : 'agent/steer'
    result = await requestResidentTaskRpc<Record<string, unknown>>(this, task, client, method, {
      agentId,
      message,
      clientMessageId,
      ...(expected ? { expectedBackgroundRun: expected } : {}),
    }, { assertCurrent })
  } finally { invalidateAgentList(this, taskId) }
  assertCurrent()
  if (expected && (!isAgentSteerResult(result) || !sameAgentRun(result.expectedBackgroundRun, expected)
    || result.agentId !== expected.agentId || result.clientMessageId !== clientMessageId)) throw exactAgentUnavailable()
  const status = text(result.status) ?? 'rejected'
  const messageId = text(result.messageId)
  const accepted = result.queued === true || status === 'applied'
  if (continuation && expected && accepted && messageId) {
    // An unavailable readback must not invalidate a confirmed command or repeat the input.
    this.trackAsyncJob(checkContinuedAgentRun(this, task, client, expected).catch(() => undefined))
  }
  if (!expected) await emit(EXECUTOR_EVENT, {
    event: 'response.subagent.activity',
    payload: {
      taskId,
      subtaskId: this.activeTurnByTask.get(taskId)?.turnId ?? task.threadId,
      deviceId: server.id,
      data: {
        agent_path: agentId,
        agent_id: agentId,
        kind: 'background',
        status: 'running',
        steer_status: status,
        message_id: messageId,
        client_message_id: clientMessageId,
        occurred_at_ms: Date.now(),
      },
    },
  })
  return {
    ...result,
    accepted,
    success: accepted,
    taskId,
    agentId,
    clientMessageId,
    ...(messageId ? { messageId } : {}),
  }
}

export async function readSubagentArtifact(
  this: GatewayRuntimeCore,
  params: Record<string, unknown>
) {
  return readAgentArtifact.call(this, params)
}

export function promptWithApplicationContext(
  this: GatewayRuntimeCore,
  message: string,
  rawContext: unknown
) {
  const entries = Object.entries(record(rawContext)).flatMap(([name, rawEntry]) => {
    const entry = record(rawEntry)
    return entry.kind === 'application' && typeof entry.value === 'string'
      ? [`[${name}]\n${entry.value}`]
      : []
  })
  return entries.length > 0
    ? `<application_context>\n${entries.join('\n\n')}\n</application_context>\n\n${message}`
    : message
}

export async function getTaskGoal(this: GatewayRuntimeCore, params: Record<string, unknown>, options?: { signal?: AbortSignal }) {
  return getTaskGoalObservation.call(this, params, options)
}

export async function setTaskGoal(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const { taskId, task, client } = await this.taskConnection(params)
  if (
    params.status === 'cancelled' &&
    client.supportsExperimental?.('goalCancellationV1') !== true
  ) {
    throw new Error(
      'Goal cancellation is unsupported by this server; update the remote KCoder server first.'
    )
  }
  const result = await requestResidentTaskRpc<{ goal?: Record<string, unknown> }>(this, task, client, 'thread/goal/set', {
    ...(typeof params.objective === 'string' ? { objective: params.objective } : {}),
    ...(typeof params.status === 'string' ? { status: params.status } : {}),
    ...(typeof params.mode === 'string' ? { mode: params.mode } : {}),
    ...(typeof params.verificationKind === 'string'
      ? { verificationKind: params.verificationKind }
      : {}),
    ...(typeof params.tokenBudget === 'number' ? { tokenBudget: params.tokenBudget } : {}),
    ...(params.tokenBudget === null ? { clearTokenBudget: true } : {}),
  })
  if (!result.goal) throw new Error('KCoder app-server 未返回 goal')
  return { accepted: true, taskId, goal: result.goal }
}

export async function clearTaskGoal(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const { taskId, task, client } = await this.taskConnection(params)
  const result = await requestResidentTaskRpc<{ cleared?: boolean }>(this, task, client, 'thread/goal/clear', {})
  return { accepted: true, taskId, cleared: result.cleared === true }
}

export async function cancelTask(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const address = record(params.address ?? params)
  const taskId = this.resolveTaskId(text(params.taskId) ?? text(address.taskId))
  const threadId = taskId ? this.threadByTask.get(taskId) : undefined
  const task = taskId ? this.tasks.get(taskId) : undefined
  const client = taskId ? this.clientByTask.get(taskId) : undefined
  const active = taskId ? this.activeTurnByTask.get(taskId) : undefined
  const turnId = active?.turnId ?? (address.expectedQuestion === undefined
    ? text(address.expectedTurnId)
    : undefined)
  // An exact turn from the transcript can outlive the local subscription.
  // The server still checks it against the original thread.
  // A retained question's Ignore action carries its original task address.
  // Never substitute a rebound task or disconnected client before interrupting.
  if (!taskId || !threadId || !task || !client || !turnId || this.disposed ||
      this.appServerDisconnectedClients.has(client) || task.threadId !== threadId ||
      (address.deviceId !== undefined && address.deviceId !== task.serverId) ||
      (address.threadId != null && address.threadId !== threadId) ||
      (address.expectedTurnId !== undefined && address.expectedTurnId !== turnId) ||
      (address.workspacePath != null && (typeof address.workspacePath !== 'string' ||
        !sameWorkspacePath(address.workspacePath, task.workspacePath)))) {
    return { accepted: false, interrupted: false, taskId }
  }
  if (address.expectedQuestion !== undefined) {
    // A retry can reuse the same turn ID after its old question has settled.
    // Only the original live waiter may authorize a card's Ignore action.
    const expected = record(address.expectedQuestion)
    const candidates = [...this.pendingQuestionByKey.values()].filter(pending =>
      pending.taskId === taskId &&
      (expected.requestId === undefined || pending.requestId === expected.requestId) &&
      (expected.itemId === undefined || (pending.approvalId ?? pending.questionId) === expected.itemId))
    const pending = candidates.length === 1 ? candidates[0] : undefined
    if ((expected.requestId === undefined && expected.itemId === undefined) ||
        !pending || pending.client !== client || pending.turnId !== turnId ||
        expected.appServerEpoch !== pending.appServerEpoch ||
        (pending.connectionId !== undefined && pending.connectionId !== client.diagnosticConnection?.connectionId) ||
        !isCurrentInteractionTaskBinding(this, pending)) {
      return { accepted: false, interrupted: false, taskId }
    }
  }
  const interrupt = { threadId, turnId }
  const connectionId = client.diagnosticConnection?.connectionId
  const result = await (address.expectedQuestion !== undefined && connectionId && client.requestOnConnection
    ? client.requestOnConnection<{ interrupted?: boolean }>(connectionId, 'turn/interrupt', interrupt)
    : client.request<{ interrupted?: boolean }>('turn/interrupt', interrupt))
  return {
    accepted: result.interrupted === true,
    interrupted: result.interrupted === true,
    taskId,
  }
}

export async function shortenWaitTask(this: GatewayRuntimeCore, params: Record<string, unknown>) {
  const address = record(params.address)
  const taskId = this.resolveTaskId(text(params.taskId) ?? text(address.taskId))
  const threadId = (taskId && this.threadByTask.get(taskId)) ?? text(address.threadId)
  const client = taskId ? this.clientByTask.get(taskId) : undefined
  const active = taskId ? this.activeTurnByTask.get(taskId) : undefined
  if (!taskId || !threadId || !client || !active) {
    return { accepted: false, shortened: false, taskId }
  }
  const result = await client.request<{ shortened?: boolean }>('turn/shorten_wait', {
    threadId,
    turnId: active.turnId,
  })
  return {
    accepted: true,
    shortened: result.shortened === true,
    taskId,
  }
}

export function trackActiveTurn(
  this: GatewayRuntimeCore,
  taskId: string,
  turnId: string,
  internal = false,
  collaborationMode?: CollaborationMode
) {
  forgetInterruptedTurnRecovery(this.clientByTask.get(taskId), taskId)
  const existing = this.activeTurnByTask.get(taskId)
  if (existing?.turnId === turnId) {
    if (collaborationMode !== undefined) existing.collaborationMode = collaborationMode
    return
  }
  let complete: () => void = () => {}
  const completion = new Promise<void>(resolve => {
    complete = resolve
  })
  this.activeTurnByTask.set(taskId, { turnId, internal, collaborationMode, completion, complete })
}

export async function waitForTurnCompletion(this: GatewayRuntimeCore, active: ActiveGatewayTurn) {
  // A successful interrupt RPC only accepts the stop request. The normal
  // 15-second idle receipt check would miss the replacement deadline.
  const checks = [750, 2500, 6000].map(delay =>
    setTimeout(() => active.requestReceiptCheck?.(), delay)
  )
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      active.completion,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(i18n.t('workbench.runtime_interrupt_pending'))), 10_000)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
    for (const check of checks) clearTimeout(check)
  }
}
