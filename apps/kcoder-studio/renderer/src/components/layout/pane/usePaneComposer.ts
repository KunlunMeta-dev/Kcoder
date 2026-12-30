import { getRuntimeConversationQueuedMessagesByKey, runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { createRandomUuid } from '@/lib/random-id'
import { rememberQueuedInput } from '@/features/workbench/backgroundQueue'
import { blocksNextInput, isTerminalInput } from '@/features/workbench/inputDelivery'
import { debugComposerEvent, textMetrics } from '@/components/chat/composer/composerDebug'
import { cacheRuntimeConversationMessages } from '@/features/workbench/runtimeConversationCache'
import { taskIndexConflict } from '@/features/workbench/runtimeTaskConflict'
import { rememberConversationImagePreviews } from '@/features/workbench/conversationImagePreviews'
import i18n from '@/i18n'
import { persistAttachmentReferences } from '@/lib/attachments'
import { appendCodeCommentContexts } from '@/lib/code-comment-context'
import { appendConversationMentionContext } from '@/lib/conversation-mentions'
import { captureAccountContextRevision } from '@/kcoder/accountContextEvents'
import type { RuntimeAdditionalContext, RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  clearRuntimePaneGoalSeed,
  confirmRuntimePaneGoalSeed,
  createPendingRuntimeGoal,
  runtimeGoalCreateInput,
  seedRuntimePaneGoal,
} from './goalSeeds'
import {
  debugRuntimePaneMessageFlow,
  runtimeAddressDebug,
  summarizeWorkbenchMessages,
} from './paneDiagnostics'
import { createLocalUserMessage } from './paneMessageReducer'
import {
  isUnboundPendingGoalState,
  runtimeTranscriptPaneIdentityKey,
  runtimeTranscriptPaneKey,
} from './sessionIdentity'
import { type RuntimePaneSendOptions } from './sessionTypes'
import { isRuntimeTaskAddress } from './subagentState'
import type { usePaneQueueDispatch } from './usePaneQueueDispatch'
import { restoreSubmittedComments, retireSubmittedComments } from './usePaneCommentContexts'

export function usePaneComposer(context: ReturnType<typeof usePaneQueueDispatch>) {
  const {
    currentRuntimeTask,
    composerDeviceId,
    composerOwnerScope,
    projectChat,
    loadRuntimeTranscriptForPane,
    setRuntimeGoal,
    compactRuntimePaneTask,
    sendCurrentInput,
    lifecycleStore,
    queuedMessages,
    setQueuedMessages,
    codeCommentContexts,
    setCodeCommentContexts,
    input,
    scopedSetInput,
    setError,
    setDraftValidationError,
    setInput,
    pendingGoalState,
    setPendingGoalState,
    goalDraftActive,
    setGoalDraftActive,
    goalDraftMode,
    commitThreadGoal,
    dispatchMessages,
    paneStatus,
    channelTurnOwned,
    canSendWithSelectedModel,
    getRuntimeModelFields,
    appendLocalUserMessage,
    sendRuntimeMessage,
    interruptAndSendQueuedMessage,
    sendQueuedMessageAsGuidance,
    runtimeTaskLoadTargetRef,
  } = context
  const restoreInput = projectChat.restoreInput ?? scopedSetInput
  // Switching back to the same task must not revive a previous mention lookup.
  const ownerRevision = useRef(0)
  useLayoutEffect(() => () => {
    ownerRevision.current += 1
  }, [
    composerDeviceId, composerOwnerScope, projectChat.scopeKey, currentRuntimeTask?.deviceId,
    currentRuntimeTask?.taskId, currentRuntimeTask?.threadId, currentRuntimeTask?.workspacePath,
  ])
  const draftRevision = useRef(0)
  useLayoutEffect(() => { draftRevision.current += 1 }, [input])
  const pendingReference = useRef<{ owner: number; draft: number; input: string } | null>(null)
  const send: (inputOverride?: string, options?: RuntimePaneSendOptions) => Promise<void> =
    useCallback(
      async (inputOverride, options = {}) => {
        if (taskIndexConflict(lifecycleStore, currentRuntimeTask)) return
        if (channelTurnOwned && (options.interruptWhenBusy || options.guideWhenBusy)) return
        if (!canSendWithSelectedModel()) return
        if (
          options.computerUse &&
          (paneStatus.isBusy || queuedMessages.some(message => !isTerminalInput(message.status)) || goalDraftActive)
        ) {
          setError(i18n.t('common:computerUse.immediateOnly'))
          return
        }
        const submittedInput = (inputOverride ?? input).trim()
        const currentAttachments = projectChat.attachments
        const accountCurrent = captureAccountContextRevision()
        const knowledgeSelection = options.initialKnowledgeHubSelection
        const initialKnowledgeHubSelection = knowledgeSelection && {
          deviceId: knowledgeSelection.deviceId,
          selection: knowledgeSelection.selection.map(scope => ({ ...scope, kbIds: [...scope.kbIds] })),
        }
        if (currentRuntimeTask && initialKnowledgeHubSelection) {
          restoreInput(submittedInput)
          setError(i18n.t('knowledgeHub:errors.scopeChanged'))
          return
        }
        const rememberPreviews = (address: RuntimeTaskAddress, clientMessageId: string) => {
          if (accountCurrent(address.deviceId))
            rememberConversationImagePreviews(runtimeConversationKey(address), clientMessageId, currentAttachments)
        }
        const shouldQueueInput = (address: RuntimeTaskAddress) =>
          channelTurnOwned ||
          (lifecycleStore.getTask(address)?.derived.isBusy ?? paneStatus.isBusy) ||
          getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(address)).some(blocksNextInput)
        const hasCodeComments = codeCommentContexts.length > 0
        debugComposerEvent('pane-send-called', {
          hasSubmittedValue: inputOverride !== undefined,
          submittedValue: textMetrics(inputOverride),
          stateInput: textMetrics(input),
          submittedInput: textMetrics(submittedInput),
          attachmentsCount: currentAttachments.length,
          codeCommentsCount: codeCommentContexts.length,
          hasCodeComments,
          goalDraftActive,
          guideWhenBusy: options.guideWhenBusy === true,
          interruptWhenBusy: options.interruptWhenBusy === true,
          hasCurrentRuntimeTask: Boolean(currentRuntimeTask),
          paneBusy: paneStatus.isBusy,
        })

        if (goalDraftActive) {
          if (!submittedInput) {
            setDraftValidationError(i18n.t('workbench.goal_objective_required'))
            return
          }
          if (hasCodeComments) {
            setDraftValidationError(i18n.t('workbench.runtime_task_code_comments_not_supported'))
            return
          }

          // Errors belong to the previous action; a new goal submission starts fresh.
          setError(null)
          setInput('')
          if (currentRuntimeTask) {
            const targetIdentity = runtimeTaskLoadTargetRef.current?.identityKey
            let response
            try {
              response = await setRuntimeGoal({
                address: currentRuntimeTask,
                objective: submittedInput,
                mode: goalDraftMode,
                status: 'active',
              })
            } catch (error) {
              restoreInput(submittedInput)
              if (runtimeTaskLoadTargetRef.current?.identityKey === targetIdentity)
                setError(error instanceof Error ? error.message : i18n.t('workbench.goal_set_failed'))
              return
            }
            if (runtimeTaskLoadTargetRef.current?.identityKey !== targetIdentity ||
                taskIndexConflict(lifecycleStore, currentRuntimeTask)) {
              restoreInput(submittedInput)
              return
            }
            if (!response.accepted) {
              restoreInput(submittedInput)
              setError(response.error || i18n.t('workbench.goal_set_failed'))
              return
            }
            commitThreadGoal(response.goal)
            lifecycleStore.goalStatusReceived(currentRuntimeTask, response.goal.status)
            setGoalDraftActive(false)
            const queuedMessage: RuntimePaneQueuedMessage = {
              ownerKey: runtimeConversationKey(currentRuntimeTask),
              turnMode: options.turnMode,
              id: `queued-runtime-pane-${createRandomUuid()}`,
              content: submittedInput,
              status: 'queued',
              createdAt: new Date().toISOString(),
              attachments: persistAttachmentReferences(currentAttachments),
              runtimeGoalRequest: true,
              additionalContext: options.additionalContext,
              ...getRuntimeModelFields(),
            }

            rememberPreviews(currentRuntimeTask, queuedMessage.id)
            projectChat.resetAttachments(currentAttachments.map(attachment => attachment.id))
            if (shouldQueueInput(currentRuntimeTask)) {
              setQueuedMessages(messages => [...messages, queuedMessage])
              options.onExecutionModeAccepted?.()
              if (options.guideWhenBusy) {
                await sendQueuedMessageAsGuidance(queuedMessage)
              }
              return
            }

            const sent = await sendRuntimeMessage(queuedMessage, {
              computerUse: options.computerUse,
            })
            if (sent) {
              options.onExecutionModeAccepted?.()
              setCodeCommentContexts(current => retireSubmittedComments(current, codeCommentContexts))
            } else {
              restoreInput(submittedInput)
              setError(i18n.t('workbench.goal_saved_send_failed'))
            }
            return
          }

          const draftGoal = createPendingRuntimeGoal(submittedInput, goalDraftMode)
          const initialGoal = runtimeGoalCreateInput(draftGoal)
          setPendingGoalState({ goal: draftGoal, targetKey: null, targetIdentityKey: null })
          setGoalDraftActive(false)
          const optimisticMessage = createLocalUserMessage(submittedInput, currentAttachments, {
            runtimeGoalRequest: true,
          })
          let seededGoalAddress: RuntimeTaskAddress | null = null
          const sent = await sendCurrentInput(submittedInput, {
            onError: setError,
            computerUse: options.computerUse,
            sessionMode: options.sessionMode,
            workflowDefinitionId: options.workflowDefinitionId,
            turnMode: options.turnMode,
            clientMessageId: optimisticMessage.id,
            initialGoal,
            initialKnowledgeHubSelection,
            onInitialKnowledgeSelectionAccepted: options.onInitialKnowledgeSelectionAccepted,
            additionalContext: options.additionalContext,
            onRuntimeTaskOptimisticOpen: (address, context) => {
              rememberPreviews(address, optimisticMessage.id)
              options.onRuntimeTaskCreated?.(address)
              setPendingGoalState(current =>
                current
                  ? {
                      ...current,
                      targetKey: runtimeTranscriptPaneKey(address),
                      targetIdentityKey: runtimeTranscriptPaneIdentityKey(address),
                    }
                  : current
              )
              seedRuntimePaneGoal(address, draftGoal)
              seededGoalAddress = address
              const seededMessages = [optimisticMessage]
              debugRuntimePaneMessageFlow('seed-goal-first-open', () => ({
                address: runtimeAddressDebug(address),
                previousAddress: context?.previousAddress
                  ? runtimeAddressDebug(context.previousAddress)
                  : null,
                previousCount: 0,
                seededCount: seededMessages.length,
                seededMessages: summarizeWorkbenchMessages(seededMessages),
              }))
              cacheRuntimeConversationMessages(address, seededMessages)
            },
          })
          if (sent) {
            if (isRuntimeTaskAddress(sent)) confirmRuntimePaneGoalSeed(sent)
            options.onExecutionModeAccepted?.()
            if (!isRuntimeTaskAddress(sent)) {
              appendLocalUserMessage(submittedInput, currentAttachments, {
                runtimeGoalRequest: true,
              })
            } else {
              setPendingGoalState(current =>
                current
                  ? {
                      ...current,
                      targetKey: runtimeTranscriptPaneKey(sent),
                      targetIdentityKey: runtimeTranscriptPaneIdentityKey(sent),
                    }
                  : current
              )
            }
          } else {
            if (seededGoalAddress) {
              clearRuntimePaneGoalSeed(seededGoalAddress)
            }
            setGoalDraftActive(true)
            setPendingGoalState(null)
            if (initialKnowledgeHubSelection) restoreInput(submittedInput)
          }
          return
        }

        if (submittedInput === '/compact') {
          if (!currentRuntimeTask) {
            setError('当前对话还没有可压缩的运行时线程')
            return
          }
          if (shouldQueueInput(currentRuntimeTask)) {
            setError('当前回复进行中，完成后再压缩上下文')
            return
          }
          if (currentAttachments.length > 0 || hasCodeComments) {
            setDraftValidationError('/compact cannot be sent with attachments or code comments')
            return
          }
          setInput('')
          await compactRuntimePaneTask(currentRuntimeTask, { onError: setError })
          return
        }

        const pendingInitialGoal =
          !currentRuntimeTask && pendingGoalState && isUnboundPendingGoalState(pendingGoalState)
            ? runtimeGoalCreateInput(pendingGoalState.goal)
            : null
        const effectiveSubmittedInput = submittedInput || pendingInitialGoal?.objective.trim() || ''
        if (!effectiveSubmittedInput && currentAttachments.length === 0 && !hasCodeComments) {
          void sendCurrentInput('', {
            onError: setError,
            codeCommentContexts,
            additionalContext: options.additionalContext,
          })
          return
        }

        const owner = ownerRevision.current
        const draft = draftRevision.current
        const destination = currentRuntimeTask?.deviceId ?? composerDeviceId
        const stillCurrent = () => owner === ownerRevision.current &&
          (!destination || accountCurrent(destination))
        const pending = pendingReference.current
        if (pending?.owner === owner && pending.draft === draft && pending.input === effectiveSubmittedInput) return
        const reference = { owner, draft, input: effectiveSubmittedInput }
        const referencedDevices: string[] = []
        let resolvedAdditionalContext: RuntimeAdditionalContext | undefined
        try {
          resolvedAdditionalContext = await appendConversationMentionContext(
            effectiveSubmittedInput,
            options.additionalContext,
            (address, loadOptions) => {
              pendingReference.current = reference
              referencedDevices.push(address.deviceId)
              return loadRuntimeTranscriptForPane(address, loadOptions)
            }
          )
        } catch (cause) {
          if (!stillCurrent()) return
          console.warn('[KCoder Studio composer] failed to load referenced conversation', cause)
          if (initialKnowledgeHubSelection) restoreInput(submittedInput)
          setError(i18n.t('workbench.mention_conversation_load_failed'))
          return
        } finally {
          if (pendingReference.current === reference) pendingReference.current = null
        }
        if (!stillCurrent()) return
        if (!referencedDevices.every(accountCurrent)) {
          setError(i18n.t('workbench.mention_conversation_load_failed'))
          return
        }
        if (initialKnowledgeHubSelection && !accountCurrent(initialKnowledgeHubSelection.deviceId)) {
          restoreInput(submittedInput)
          setError(i18n.t('knowledgeHub:errors.scopeChanged'))
          return
        }

        // Do not keep an earlier action error visible once the user sends a new message.
        if (taskIndexConflict(lifecycleStore, currentRuntimeTask)) return
        const beginSend = (id: string) => {
          if (options.bindVoiceInput) {
            // Bind the exact message that seeds the first turn or the next input.
            // Voice can send immediately or return to the draft, never enqueue.
            const busy = currentRuntimeTask ? shouldQueueInput(currentRuntimeTask) : paneStatus.isBusy
            const blocked = busy ? 'busy' : draft !== draftRevision.current ? 'draft-changed' : undefined
            if (!options.bindVoiceInput(id, blocked) || blocked) return false
          }
          setError(null)
          if (draft === draftRevision.current) setInput('')
          return true
        }
        const visibleSubmittedInput =
          effectiveSubmittedInput ||
          (hasCodeComments ? i18n.t('workbench.code_comment_fallback') : '')
        if (!currentRuntimeTask) {
          const optimisticMessage = createLocalUserMessage(
            visibleSubmittedInput,
            currentAttachments,
            {
              runtimeGoalRequest: Boolean(pendingInitialGoal),
              codeComments: codeCommentContexts,
            }
          )
          if (!beginSend(optimisticMessage.id)) return
          const sent = await sendCurrentInput(visibleSubmittedInput, {
            computerUse: options.computerUse,
            sessionMode: options.sessionMode,
            workflowDefinitionId: options.workflowDefinitionId,
            turnMode: options.turnMode,
            clientMessageId: optimisticMessage.id,
            codeCommentContexts,
            initialGoal: pendingInitialGoal,
            initialKnowledgeHubSelection,
            onInitialKnowledgeSelectionAccepted: options.onInitialKnowledgeSelectionAccepted,
            additionalContext: resolvedAdditionalContext,
            onError: setError,
            onRuntimeTaskOptimisticOpen: (address, context) => {
              rememberPreviews(address, optimisticMessage.id)
              options.onRuntimeTaskCreated?.(address)
              if (pendingInitialGoal) {
                setPendingGoalState(current =>
                  current
                    ? {
                        ...current,
                        targetKey: runtimeTranscriptPaneKey(address),
                        targetIdentityKey: runtimeTranscriptPaneIdentityKey(address),
                      }
                    : current
                )
              }
              if (pendingInitialGoal && pendingGoalState) {
                seedRuntimePaneGoal(address, pendingGoalState.goal)
              }
              const seededMessages = [optimisticMessage]
              debugRuntimePaneMessageFlow('seed-optimistic-open', () => ({
                address: runtimeAddressDebug(address),
                previousAddress: context?.previousAddress
                  ? runtimeAddressDebug(context.previousAddress)
                  : null,
                previousCount: 0,
                seededCount: seededMessages.length,
                seededMessages: summarizeWorkbenchMessages(seededMessages),
              }))
              cacheRuntimeConversationMessages(address, seededMessages)
            },
          })
          if (sent) {
            if (isRuntimeTaskAddress(sent)) confirmRuntimePaneGoalSeed(sent)
            options.onExecutionModeAccepted?.()
            if (!isRuntimeTaskAddress(sent)) {
              appendLocalUserMessage(visibleSubmittedInput, currentAttachments, {
                runtimeGoalRequest: Boolean(pendingInitialGoal),
                codeComments: codeCommentContexts,
              })
            } else {
              if (pendingInitialGoal) {
                setPendingGoalState(current =>
                  current
                    ? {
                        ...current,
                        targetKey: runtimeTranscriptPaneKey(sent),
                        targetIdentityKey: runtimeTranscriptPaneIdentityKey(sent),
                      }
                    : current
                )
              }
            }
            if (isRuntimeTaskAddress(sent)) {
              dispatchMessages({ type: 'reset', messages: [] })
            }
            projectChat.resetAttachments(currentAttachments.map(attachment => attachment.id))
            setCodeCommentContexts(current => retireSubmittedComments(current, codeCommentContexts))
          } else {
            // Restore the draft when send is blocked so the user can retry.
            // Use scoped setter so we do not clear the pane error reported via onError.
            restoreInput(visibleSubmittedInput)
          }
          return
        }

        const clientMessageId = `queued-runtime-pane-${createRandomUuid()}`
        if (!beginSend(clientMessageId)) return
        if (hasCodeComments) {
          const queuedMessage: RuntimePaneQueuedMessage = {
            ownerKey: runtimeConversationKey(currentRuntimeTask),
            turnMode: options.turnMode,
            id: clientMessageId,
            content: appendCodeCommentContexts(visibleSubmittedInput, codeCommentContexts),
            displayContent: visibleSubmittedInput,
            codeComments: codeCommentContexts,
            status: 'queued',
            createdAt: new Date().toISOString(),
            attachments: persistAttachmentReferences(currentAttachments),
            additionalContext: resolvedAdditionalContext,
            ...getRuntimeModelFields(),
          }

          rememberPreviews(currentRuntimeTask, queuedMessage.id)
          if (shouldQueueInput(currentRuntimeTask)) {
            projectChat.resetAttachments(currentAttachments.map(attachment => attachment.id))
            setCodeCommentContexts(current => retireSubmittedComments(current, codeCommentContexts))
            if (options.interruptWhenBusy) {
              const sent = await interruptAndSendQueuedMessage(queuedMessage)
              if (sent) options.onExecutionModeAccepted?.()
              if (!sent && getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(currentRuntimeTask)).some(row => row.id === queuedMessage.id && row.status === 'failed')) {
                scopedSetInput(visibleSubmittedInput)
                currentAttachments.forEach(projectChat.addExistingAttachment)
                setCodeCommentContexts(current => restoreSubmittedComments(current, codeCommentContexts))
              }
              return
            }
            if (!options.guideWhenBusy && !options.computerUse) rememberQueuedInput(currentRuntimeTask, queuedMessage)
            setQueuedMessages(messages => [...messages, queuedMessage])
            options.onExecutionModeAccepted?.()
            return
          }

          const sent = await sendRuntimeMessage(queuedMessage, { computerUse: options.computerUse })
          if (sent) {
            options.onExecutionModeAccepted?.()
            projectChat.resetAttachments(currentAttachments.map(attachment => attachment.id))
            setCodeCommentContexts(current => retireSubmittedComments(current, codeCommentContexts))
          }
          return
        }

        const queuedMessage: RuntimePaneQueuedMessage = {
          ownerKey: runtimeConversationKey(currentRuntimeTask),
          turnMode: options.turnMode,
          id: clientMessageId,
          content: submittedInput,
          status: 'queued',
          createdAt: new Date().toISOString(),
          attachments: persistAttachmentReferences(currentAttachments),
          additionalContext: resolvedAdditionalContext,
          ...getRuntimeModelFields(),
        }

        rememberPreviews(currentRuntimeTask, queuedMessage.id)
        projectChat.resetAttachments(currentAttachments.map(attachment => attachment.id))
        if (shouldQueueInput(currentRuntimeTask)) {
          if (options.interruptWhenBusy) {
            const sent = await interruptAndSendQueuedMessage(queuedMessage)
            if (sent) options.onExecutionModeAccepted?.()
            if (!sent && getRuntimeConversationQueuedMessagesByKey(runtimeConversationKey(currentRuntimeTask)).some(row => row.id === queuedMessage.id && row.status === 'failed')) {
              scopedSetInput(submittedInput)
              currentAttachments.forEach(projectChat.addExistingAttachment)
            }
            return
          }
          if (!options.guideWhenBusy && !options.computerUse) rememberQueuedInput(currentRuntimeTask, queuedMessage)
          setQueuedMessages(messages => [...messages, queuedMessage])
          options.onExecutionModeAccepted?.()
          if (options.guideWhenBusy) {
            await sendQueuedMessageAsGuidance(queuedMessage)
          }
          return
        }

        const sent = await sendRuntimeMessage(queuedMessage, { computerUse: options.computerUse })
        if (sent) {
          options.onExecutionModeAccepted?.()
          setCodeCommentContexts(current => retireSubmittedComments(current, codeCommentContexts))
        }
      },
      [
        composerDeviceId,
        canSendWithSelectedModel,
        input,
        projectChat,
        codeCommentContexts,
        goalDraftActive,
        currentRuntimeTask,
        paneStatus.isBusy,
        channelTurnOwned,
        pendingGoalState,
        setError,
        setDraftValidationError,
        setInput,
        queuedMessages,
        getRuntimeModelFields,
        sendRuntimeMessage,
        goalDraftMode,
        setPendingGoalState,
        setGoalDraftActive,
        sendCurrentInput,
        setRuntimeGoal,
        commitThreadGoal,
        lifecycleStore,
        setQueuedMessages,
        sendQueuedMessageAsGuidance,
        setCodeCommentContexts,
        appendLocalUserMessage,
        compactRuntimePaneTask,
        loadRuntimeTranscriptForPane,
        dispatchMessages,
        scopedSetInput,
        restoreInput,
        interruptAndSendQueuedMessage,
        runtimeTaskLoadTargetRef,
      ]
    )
  return { ...context, send }
}
