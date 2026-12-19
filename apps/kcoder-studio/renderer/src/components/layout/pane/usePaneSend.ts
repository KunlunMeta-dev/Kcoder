import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import { taskIndexConflict } from '@/features/workbench/runtimeTaskConflict'
import { interruptedTurnRecoveryClientMessageId } from '../../../../../shared/interruptedTurnRecovery'
import { isAutomaticPeerTurn } from '../../../../../shared/peerTurnFailure'
import { requestLocalExecutor } from '@/host/localExecutor'
import { getRuntimeConversationQueuedMessagesByKey, runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { applyInputDelivery, blocksNextInput, canSubmitInput, isPendingInput, isTerminalInput } from '@/features/workbench/inputDelivery'
import type { RuntimeInputDelivery } from '@/types/api'
import { textMetrics } from '@/components/chat/composer/composerDebug'
import {
  applyRequestUserInputResponseToMessages,
  requestUserInputResponseKey,
} from '@/components/chat/requestUserInputMessages'
import {
  resolveAutomaticModel,
  selectedModelExecutionFields,
} from '@/features/workbench/runtimeModelSelection'
import i18n from '@/i18n'
import { localRuntimeAttachments, remoteAttachmentIds } from '@/lib/runtime-attachments'
import {
  markRuntimeTerminalAdditionalContextDelivered,
  readRuntimeTerminalAdditionalContext,
} from '@/lib/runtime-terminal-context'
import type { Attachment, ModelOptions, RequestUserInputResponse, RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage, WorkbenchMessage } from '@/types/workbench'
import { useCallback, useRef } from 'react'
import {
  debugRuntimePaneMessageFlow,
  runtimeAddressDebug,
  summarizeWorkbenchMessages,
} from './paneDiagnostics'
import { createLocalUserMessage, type CreateLocalUserMessageOptions } from './paneMessageReducer'
import { type SendRuntimeMessageOptions } from './sessionTypes'
import type { usePaneTranscript } from './usePaneTranscript'
import { sameInterruptedTurnOwner } from './sessionIdentity'
import { useRuntimeTaskReadAddress } from './useRuntimeTaskReadAddress'

function blocksInterruptedTurnRecovery(row: RuntimePaneQueuedMessage) {
  // A missing receipt can block ordinary queue dispatch without proving an active turn.
  return row.status !== 'unknown' && blocksNextInput(row)
}

export function usePaneSend(context: ReturnType<typeof usePaneTranscript>) {
  const {
    currentRuntimeTask,
    lifecycleStore,
    currentRuntimeTaskRef,
    interruptedTurnRecovery,
    transcriptLoading,
    historyReadOnly,
    paneStatus,
    queuedMessages,
    runtimeTaskLoadTarget,
    accountScopeInvalidatedRef,
    queuedMessageSendInFlightIdsRef,
    projectChat,
    sendRuntimePaneMessage,
    interruptAndSendRuntimePaneMessage,
    retryRuntimeFailedMessage,
    setQueuedMessages,
    setError,
    pendingAppliedGuidancesRef,
    interruptedGuidanceIdsRef,
    interruptAndSendInFlightRef,
    retryInFlightRef,
    lastSubmittedRetryMessageRef,
    retrySourceBySubtaskIdRef,
    setMessages,
    messagesRef,
    dispatchMessages,
  } = context
  const canSendWithSelectedModel = useCallback(() => {
    if (!projectChat.isSelectedModelUnavailable?.()) return true
    setError(i18n.t('workbench.model_disabled_unavailable'))
    return false
  }, [projectChat, setError])

  const getRuntimeModelFields = useCallback(
    (modelOptionsOverride?: ModelOptions) => {
      const selectedModel =
        projectChat.getSelectedModel?.() ??
        projectChat.selectedModel ??
        resolveAutomaticModel(projectChat.models)
      const selectedModelOptions =
        projectChat.getSelectedModelOptions?.() ?? projectChat.selectedModelOptions
      return selectedModelExecutionFields(
        selectedModel,
        {
          ...selectedModelOptions,
          ...modelOptionsOverride,
        },
        projectChat.getModelSelectionMode?.()
      )
    },
    [projectChat]
  )

  const appendLocalUserMessage = useCallback(
    (content: string, attachments?: Attachment[], options?: CreateLocalUserMessageOptions) => {
      dispatchMessages({
        type: 'user_added',
        message: createLocalUserMessage(content, attachments, options),
      })
    },
    [dispatchMessages]
  )

  const applyLocalRequestUserInputResponse = useCallback(
    (response: RequestUserInputResponse) => {
      setMessages(currentMessages => {
        const nextMessages = applyRequestUserInputResponseToMessages(currentMessages, response)
        if (currentRuntimeTask) {
          debugRuntimePaneMessageFlow('request-user-input-response-applied', () => ({
            address: runtimeAddressDebug(currentRuntimeTask),
            requestUserInputKey: requestUserInputResponseKey(response),
            previousCount: currentMessages.length,
            nextCount: nextMessages.length,
            nextMessages: summarizeWorkbenchMessages(nextMessages),
          }))
        }
        return nextMessages
      })
    },
    [currentRuntimeTask, setMessages]
  )

  const receiptAddress = useRuntimeTaskReadAddress(currentRuntimeTask, runtimeTaskLoadTarget?.address)
  const pendingDeliveryReads = useRef(new Map<string, {
    address: RuntimeTaskAddress
    account: ReturnType<typeof captureAccountContextRevision>
    promise: Promise<RuntimeInputDelivery | undefined>
  }>())
  const refreshQueuedDelivery = useCallback(async function refreshDelivery(id: string, mode: 'observe' | 'pending' | 'reconcile' | 'check' = 'observe'): Promise<RuntimeInputDelivery | undefined> {
    if (!receiptAddress || accountScopeInvalidatedRef.current) return
    const row = getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(receiptAddress)).find(item => item.id === id)
    if (!row || isTerminalInput(row.status) || row.status === 'queued' || row.status === 'failed' ||
        (mode === 'pending' && !isPendingInput(row))) return
    const account = captureAccountContextRevision()
    const cancel = row.cancelRequested && mode !== 'check'
    const key = JSON.stringify([id, row.turnId, row.deliveryMode])
    const reads = pendingDeliveryReads.current
    const pending = reads.get(key)
    if (!cancel && pending?.address === receiptAddress && pending.account(receiptAddress.deviceId)) {
      const delivery = await pending.promise
      if (mode === 'reconcile' && !accountScopeInvalidatedRef.current && account(receiptAddress.deviceId) &&
          currentRuntimeTaskRef.current?.deviceId === receiptAddress.deviceId &&
          currentRuntimeTaskRef.current.taskId === receiptAddress.taskId) return refreshDelivery(id)
      return delivery
    }
    // A cancellation must not join a read or leave it eligible for later reuse.
    reads.delete(key)
    const promise = (async () => {
      try {
        const delivery = await requestLocalExecutor<RuntimeInputDelivery>('runtime.input.delivery', {
          address: receiptAddress, clientMessageId: id, expectedTurnId: row.turnId, action: cancel ? 'cancel' : 'read',
          ...(row.deliveryMode ? { deliveryMode: row.deliveryMode } : {}),
        })
        if (!account(receiptAddress.deviceId) || accountScopeInvalidatedRef.current) return
        const guidanceRejected = row.deliveryMode === 'guidance' && delivery.status === 'rejected'
        const guidanceReceived = row.deliveryMode === 'guidance' && delivery.status !== 'rejected' &&
          (delivery.status === 'running' || isTerminalInput(delivery.status))
        if (guidanceReceived || guidanceRejected) pendingAppliedGuidancesRef.current.delete(id)
        setQueuedMessages(rows => applyInputDelivery(rows, id, delivery))
        if (guidanceReceived) window.dispatchEvent(new CustomEvent('kcoder:turn-receipt-reconciled', {
          detail: { taskId: receiptAddress.taskId, deviceId: receiptAddress.deviceId },
        }))
        return delivery
      } catch {
        // A transport failure is not proof of rejection, absence, or cancellation.
      }
    })()
    if (cancel) return promise
    const read = { address: receiptAddress, account, promise }
    reads.set(key, read)
    try {
      return await promise
    } finally {
      if (reads.get(key) === read) reads.delete(key)
    }
  }, [receiptAddress, currentRuntimeTaskRef, accountScopeInvalidatedRef, pendingAppliedGuidancesRef, setQueuedMessages])

  const restoreConflictedDraft = useCallback((message: RuntimePaneQueuedMessage) => {
    if (!currentRuntimeTask) return
    const row = getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(currentRuntimeTask))
      .find(entry => entry.id === message.id)
    if (!row || row.turnId || row.status !== 'sending') return
    setQueuedMessages(rows => rows.filter(entry => entry.id !== message.id))
    const restore = projectChat.restoreInput ?? projectChat.setInput
    restore?.(message.displayContent ?? message.content)
    message.attachments?.forEach(attachment => projectChat.addExistingAttachment(attachment))
  }, [currentRuntimeTask, projectChat, setQueuedMessages])

  const sendRuntimeMessage = useCallback(
    async (
      message: RuntimePaneQueuedMessage,
      options: SendRuntimeMessageOptions = {}
    ): Promise<boolean> => {
      if (!currentRuntimeTask || taskIndexConflict(lifecycleStore, currentRuntimeTask)) return false
      if (message.interruptedTurnRecoveryV1 &&
        !sameInterruptedTurnOwner(currentRuntimeTaskRef.current, currentRuntimeTask)) return false

      if (!canSendWithSelectedModel()) {
        setQueuedMessages(rows => rows.map(row => row.id === message.id ? { ...row, status: 'failed' } : row))
        return false
      }
      const existing = getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(currentRuntimeTask)).find(row => row.id === message.id)
      if (existing && !canSubmitInput(existing)) return false
      const account = captureAccountContextRevision()
      if (accountScopeInvalidatedRef.current || !account(currentRuntimeTask.deviceId)) return false
      queuedMessageSendInFlightIdsRef.current.add(message.id)
      const sending: RuntimePaneQueuedMessage = {
        ...message,
        deliveryMode: undefined,
        directSubmission: existing ? existing.directSubmission : true,
        ownerKey: runtimeConversationKey(currentRuntimeTask), status: 'sending',
      }
      setQueuedMessages(rows => existing
        ? rows.map(row => row.id === message.id ? sending : row)
        : [...rows, sending])
      let rejected = false
      let conflicted = false
      let channelBusy = false
      let sendError: string | undefined
      const previousRetryMessage = lastSubmittedRetryMessageRef.current
      lastSubmittedRetryMessageRef.current = createLocalUserMessage(
        message.content,
        message.attachments,
        {
          id: message.id,
          createdAt: message.createdAt,
          runtimeGoalRequest: message.runtimeGoalRequest,
          codeComments: message.codeComments,
        }
      )
      if (options.appendLocalMessage !== false) {
        appendLocalUserMessage(message.displayContent ?? message.content, message.attachments, {
          id: message.id,
          createdAt: message.createdAt,
          runtimeGoalRequest: message.runtimeGoalRequest,
          codeComments: message.codeComments,
        })
      }
      const messageAttachments = message.attachments ?? []
      const attachmentIds = remoteAttachmentIds(messageAttachments)
      const attachments = localRuntimeAttachments(messageAttachments)
      const terminalContext = message.interruptedTurnRecoveryV1
        ? undefined
        : readRuntimeTerminalAdditionalContext(currentRuntimeTask)
      const additionalContext = { ...message.additionalContext, ...terminalContext }
      const captureSendError = (error: string) => {
        sendError = error
      }
      const sent = await sendRuntimePaneMessage({
        ...(options.computerUse ? { computerUse: options.computerUse } : {}),
        ...(message.turnMode ? { turnMode: message.turnMode } : {}),
        address: currentRuntimeTask,
        message: message.content,
        clientMessageId: message.id,
        ...(message.interruptedTurnRecoveryV1
          ? { interruptedTurnRecoveryV1: message.interruptedTurnRecoveryV1 }
          : {}),
        ...(message.modelId
          ? {
              modelId: message.modelId,
              modelType: message.modelType,
            }
          : {}),
        ...(message.modelSelectionMode ? { modelSelectionMode: message.modelSelectionMode } : {}),
        ...(message.modelOptions ? { modelOptions: message.modelOptions } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(Object.keys(additionalContext).length > 0 ? { additionalContext } : {}),
      }, {
        onError: captureSendError,
        onRejected: () => { rejected = true },
        onTaskIndexConflict: () => { conflicted = true },
        ...(!message.interruptedTurnRecoveryV1 && !options.computerUse ? {
          onChannelBusy: () => { channelBusy = true; rejected = true },
        } : {}),
      }).catch(error => {
        captureSendError(error instanceof Error ? error.message : String(error))
        return false
      })
      queuedMessageSendInFlightIdsRef.current.delete(message.id)
      if (accountScopeInvalidatedRef.current || !account(currentRuntimeTask.deviceId)) return false
      if (channelBusy && sameInterruptedTurnOwner(currentRuntimeTaskRef.current, currentRuntimeTask)) {
        const pending = getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(currentRuntimeTask))
          .find(row => row.id === message.id)
        if (!pending || pending.turnId || (pending.status !== 'sending' && pending.status !== 'unknown')) return false
        // This exact submission was rejected before admission. Keep the original
        // input identity and return its optimistic transcript row to the queue.
        setMessages(rows => rows.filter(row => row.id !== message.id || row.role !== 'user' ||
          row.turnId || row.runtimeMessageIndex != null))
        if (lastSubmittedRetryMessageRef.current?.id === message.id)
          lastSubmittedRetryMessageRef.current = null
        setQueuedMessages(rows => rows.map(row => row.id !== message.id ? row :
          row.cancelRequested
            ? { ...row, status: 'failed' }
            : { ...row, status: 'queued', directSubmission: false, channelBusyRetryAt: Date.now() + 1000 }))
        return !pending.cancelRequested
      }
      if (rejected) {
        if (options.appendLocalMessage !== false) {
          setMessages(rows => rows.filter(row => row.id !== message.id || row.role !== 'user' ||
            row.turnId || row.runtimeMessageIndex != null))
        }
        if (lastSubmittedRetryMessageRef.current?.id === message.id)
          lastSubmittedRetryMessageRef.current = previousRetryMessage
        if (conflicted && !existing && !message.interruptedTurnRecoveryV1) {
          restoreConflictedDraft(message)
          return false
        }
        if (sendError && (!message.interruptedTurnRecoveryV1 ||
            sameInterruptedTurnOwner(currentRuntimeTaskRef.current, currentRuntimeTask))) setError(sendError)
      }
      // An ambiguous result stays with this submission's queue row. A late
      // RPC error cannot restore a warning after the host confirmed delivery.
      setQueuedMessages(rows => rows.map(row => row.id === message.id && !row.turnId && !isTerminalInput(row.status)
        ? { ...row, status: rejected ? 'failed' : sent ? 'accepted' : 'unknown' } : row))
      if (!rejected) await refreshQueuedDelivery(message.id)
      if (sent) {
        markRuntimeTerminalAdditionalContextDelivered(terminalContext)
      }
      return sent
    },
    [
      appendLocalUserMessage,
      accountScopeInvalidatedRef,
      queuedMessageSendInFlightIdsRef,
      refreshQueuedDelivery,
      setMessages,
      setQueuedMessages,
      canSendWithSelectedModel,
      lifecycleStore,
      restoreConflictedDraft,
      currentRuntimeTask,
      currentRuntimeTaskRef,
      lastSubmittedRetryMessageRef,
      sendRuntimePaneMessage,
      setError,
    ]
  )

  const interruptedTurnRecoveryId = interruptedTurnRecovery &&
    interruptedTurnRecoveryClientMessageId(interruptedTurnRecovery.recovery)
  const interruptedTurnRecoveryNeedsReceipt = Boolean(interruptedTurnRecoveryId &&
    queuedMessages.some(row => row.id === interruptedTurnRecoveryId && row.status === 'unknown'))
  const canContinueInterruptedTurn = Boolean(interruptedTurnRecoveryId && !historyReadOnly &&
    !transcriptLoading && !paneStatus.isBusy &&
    !queuedMessages.some(blocksInterruptedTurnRecovery))
  const continueInterruptedTurn = useCallback(async () => {
    if (!canContinueInterruptedTurn || !interruptedTurnRecovery || !interruptedTurnRecoveryId ||
      accountScopeInvalidatedRef.current || queuedMessageSendInFlightIdsRef.current.size > 0 ||
      interruptAndSendInFlightRef.current)
      return
    const { address, recovery } = interruptedTurnRecovery
    if (!sameInterruptedTurnOwner(currentRuntimeTaskRef.current, address)) return
    const ownerKey = runtimeConversationKey(address)
    const queue = getRuntimeConversationQueuedMessagesByKey(ownerKey)
    if (queue.some(blocksInterruptedTurnRecovery)) return
    if (queue.some(row => row.id === interruptedTurnRecoveryId && row.status === 'unknown')) {
      await refreshQueuedDelivery(interruptedTurnRecoveryId, 'check')
      return
    }
    // Gateway rechecks the latest original attempt against the idle Native thread.
    await sendRuntimeMessage({
      id: interruptedTurnRecoveryId,
      ownerKey,
      content: i18n.t('chat:interrupted_turn.recovery_prompt'),
      status: 'queued',
      createdAt: new Date().toISOString(),
      interruptedTurnRecoveryV1: recovery,
    })
  }, [
    accountScopeInvalidatedRef,
    canContinueInterruptedTurn,
    currentRuntimeTaskRef,
    interruptedTurnRecovery,
    interruptedTurnRecoveryId,
    interruptAndSendInFlightRef,
    queuedMessageSendInFlightIdsRef,
    refreshQueuedDelivery,
    sendRuntimeMessage,
  ])

  const interruptAndSendQueuedMessage = useCallback(
    async (message: RuntimePaneQueuedMessage): Promise<boolean> => {
      if (!currentRuntimeTask || taskIndexConflict(lifecycleStore, currentRuntimeTask)) return false
      if (interruptAndSendInFlightRef.current) return false
      const existing = getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(currentRuntimeTask))
        .some(row => row.id === message.id)
      const account = captureAccountContextRevision()
      setError(null)
      interruptAndSendInFlightRef.current = true
      const interruptedGuidanceIds = new Set<string>()
      pendingAppliedGuidancesRef.current.forEach((_, id) => {
        interruptedGuidanceIdsRef.current.add(id)
        interruptedGuidanceIds.add(id)
      })
      setQueuedMessages(messages => [
        ...messages.filter(item => item.id !== message.id),
        { ...message, ownerKey: runtimeConversationKey(currentRuntimeTask), status: 'sending', notice: '正在打断并发送' },
      ])
      const messageAttachments = message.attachments ?? []
      const attachmentIds = remoteAttachmentIds(messageAttachments)
      const attachments = localRuntimeAttachments(messageAttachments)
      const terminalContext = readRuntimeTerminalAdditionalContext(currentRuntimeTask)
      const additionalContext = { ...message.additionalContext, ...terminalContext }
      appendLocalUserMessage(message.displayContent ?? message.content, message.attachments, {
        id: message.id,
        createdAt: message.createdAt,
        runtimeGoalRequest: message.runtimeGoalRequest,
        codeComments: message.codeComments,
      })
      let rejected = false
      let conflicted = false
      let sendError: string | undefined
      const sent = await interruptAndSendRuntimePaneMessage(
        {
          ...(message.turnMode ? { turnMode: message.turnMode } : {}),
          address: currentRuntimeTask,
          message: message.content,
          clientMessageId: message.id,
          ...(message.modelId ? { modelId: message.modelId, modelType: message.modelType } : {}),
          ...(message.modelOptions ? { modelOptions: message.modelOptions } : {}),
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(Object.keys(additionalContext).length > 0 ? { additionalContext } : {}),
        },
        { onError: error => { sendError = error }, onRejected: () => { rejected = true },
          onTaskIndexConflict: () => { conflicted = true } }
      ).catch(() => false)
      interruptAndSendInFlightRef.current = false
      if (accountScopeInvalidatedRef.current || !account(currentRuntimeTask.deviceId)) return false
      if (!sent) {
        if (conflicted && !existing) restoreConflictedDraft(message)
        if (rejected && sendError) setError(sendError)
        interruptedGuidanceIds.forEach(id => {
          if (id !== message.id) interruptedGuidanceIdsRef.current.delete(id)
        })
        setQueuedMessages(messages =>
          messages
            .map(item => item.id === message.id && !item.turnId && !isTerminalInput(item.status) ? { ...item, status: rejected ? 'failed' as const : 'unknown' as const, notice: undefined } : item)
            .map(item =>
              interruptedGuidanceIds.has(item.id) &&
              item.id !== message.id &&
              !pendingAppliedGuidancesRef.current.has(item.id)
                ? { ...item, status: 'queued', notice: undefined }
                : item
            )
        )
        if (rejected) setMessages(messages => messages.filter(item => item.id !== message.id))
        else await refreshQueuedDelivery(message.id)
        return false
      }

      markRuntimeTerminalAdditionalContextDelivered(terminalContext)
      setQueuedMessages(messages =>
        messages.filter(item => item.id === message.id || !interruptedGuidanceIds.has(item.id)).map(item => item.id === message.id && !item.turnId && !isTerminalInput(item.status) ? { ...item, status: 'accepted', notice: undefined } : item)
      )
      await refreshQueuedDelivery(message.id)
      return true
    },
    [
      accountScopeInvalidatedRef,
      appendLocalUserMessage,
      currentRuntimeTask,
      lifecycleStore,
      restoreConflictedDraft,
      interruptAndSendInFlightRef,
      interruptAndSendRuntimePaneMessage,
      refreshQueuedDelivery,
      interruptedGuidanceIdsRef,
      pendingAppliedGuidancesRef,
      setError,
      setMessages,
      setQueuedMessages,
    ]
  )

  const retryFailedMessageInPane = useCallback(
    async (
      message: WorkbenchMessage,
      retryModelConfiguration: 'snapshot' | 'current' = 'snapshot'
    ): Promise<boolean> => {
      if (isAutomaticPeerTurn(message)) {
        setError(i18n.t('chat:assistant_error.peer_turn_manual_continuation'))
        return false
      }
      if (taskIndexConflict(lifecycleStore, currentRuntimeTask) || !canSendWithSelectedModel()) return false
      if (retryInFlightRef.current) return false

      retryInFlightRef.current = true
      setError(null)
      try {
        const currentMessages = messagesRef.current
        const failedMessageIndex = currentMessages.findIndex(
          currentMessage => currentMessage.id === message.id
        )
        const retrySource = message.subtaskId
          ? retrySourceBySubtaskIdRef.current.get(message.subtaskId)
          : undefined
        const input = currentMessages[failedMessageIndex - 1]
        const retryUserMessageOverride = input?.role === 'user' && input.id === retrySource?.id
          ? retrySource : undefined
        debugRuntimePaneMessageFlow('retry-failed-message', () => ({
          address: currentRuntimeTask ? runtimeAddressDebug(currentRuntimeTask) : null,
          failedMessageId: message.id,
          failedMessageIndex,
          retrySource: textMetrics(retryUserMessageOverride?.content),
          usingRetrySourceOverride: Boolean(retryUserMessageOverride),
        }))
        const sent = await retryRuntimeFailedMessage(
          message.id,
          currentMessages,
          retryUserMessageOverride,
          retryModelConfiguration,
          { onError: setError }
        )
        if (sent) {
          // Retain the original failure and partial output. Accepting a continuation
          // does not mean the user cancelled the failed attempt.
          const continued = /^(turn-\d+)(?:-retry-[0-9a-f-]+)?$/.test(
            message.turnId ?? message.attemptId ?? message.subtaskId ?? ''
          )
          setMessages(messages =>
            continued
              ? messages.map(currentMessage =>
                  currentMessage.id === message.id
                    ? {
                        ...currentMessage,
                        continuationAccepted: true,
                        stoppedNotice: false,
                      }
                    : currentMessage
                )
              : messages.filter(currentMessage => currentMessage.id !== message.id)
          )
        }
        return sent
      } catch (error) {
        console.error('[KCoder Studio] Runtime failed message retry failed', {
          address: currentRuntimeTask ? runtimeAddressDebug(currentRuntimeTask) : null,
          messageId: message.id,
          error,
        })
        setError(error instanceof Error ? error.message : '重试失败')
        return false
      } finally {
        retryInFlightRef.current = false
      }
    },
    [
      canSendWithSelectedModel,
      currentRuntimeTask,
      lifecycleStore,
      messagesRef,
      retryInFlightRef,
      retryRuntimeFailedMessage,
      retrySourceBySubtaskIdRef,
      setError,
      setMessages,
    ]
  )
  return {
    ...context,
    canSendWithSelectedModel,
    getRuntimeModelFields,
    appendLocalUserMessage,
    applyLocalRequestUserInputResponse,
    sendRuntimeMessage,
    canContinueInterruptedTurn,
    interruptedTurnRecoveryNeedsReceipt,
    continueInterruptedTurn,
    refreshQueuedDelivery,
    interruptAndSendQueuedMessage,
    retryFailedMessageInPane,
  }
}
