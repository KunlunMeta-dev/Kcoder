import {
  createRequestUserInputAliasTracker,
  isRequestUserInputBlock,
  observeRequestUserInputAliases,
} from '@/components/chat/requestUserInputMessages'
import {
  cacheRuntimeConversationMessages,
  getRuntimeAnsweredRequestUserInputIds,
  getRuntimeConversationMessages,
} from '@/features/workbench/runtimeConversationCache'
import { mergeResolvedRuntimeTaskAddress } from '@/features/workbench/runtimeTaskAddressResolution'
import { isAbortError } from '@/lib/async-errors'
import i18n from '@/i18n'
import { getCachedRuntimeTaskPlan } from '@/stream/responseApiStream'
import { useEffect } from 'react'
import { clearRuntimePaneGoalSeed, getRuntimePaneGoalSeed } from './goalSeeds'
import {
  debugRuntimePaneMessageFlow,
  runtimeAddressDebug,
  summarizeWorkbenchMessages,
} from './paneDiagnostics'
import {
  filterBufferedTranscriptActions,
  mergeBufferedTranscriptProcessing,
  reconcileRuntimeConversationMessages,
  RUNTIME_TRANSCRIPT_PAGE_SIZE,
  transcriptSettlesLatestSeededTurn,
} from './paneMessageReducer'
import {
  isPendingGoalVisibleForRuntimeTarget,
  requestUserInputAnswerScopeKey,
  runtimeTaskLoadTargetFromAddress,
} from './sessionIdentity'
import { transcriptRangeFromPage } from './transcriptRanges'
import type { usePaneState } from './usePaneState'
import { useRuntimeTaskReadAddress } from './useRuntimeTaskReadAddress'

export function usePaneRestore(context: ReturnType<typeof usePaneState>) {
  const {
    currentRuntimeTask,
    loadRuntimeTranscriptForPane,
    subscribeRuntimeTaskStream,
    getRuntimeGoal,
    refreshWorkLists,
    lifecycleStore,
    setAnsweredRequestUserInputIds,
    answeredRequestUserInputIdsRef,
    requestUserInputAliasTrackerRef,
    setTranscriptLoading,
    setHistoryReadOnly,
    setInterruptedTurnRecovery,
    setTranscriptError,
    transcriptPageGateRef,
    setTranscriptHasMoreBefore,
    setTranscriptBeforeCursor,
    setTranscriptLoadingMoreBefore,
    setTranscriptLoadingFullContent,
    setTranscriptFullContent,
    loadedTranscriptRanges,
    setLoadedTranscriptRanges,
    setTurnNavigation,
    setSubagentStatuses,
    setGoalContinuation,
    setTaskPlan,
    setTaskPlanStale,
    setPendingGoalState,
    loadedRuntimeTranscriptKeyRef,
    receiptTranscriptRevision,
    setReceiptTranscriptRevision,
    loadRuntimeTranscriptForPaneRef,
    subscribeRuntimeTaskStreamRef,
    getRuntimeGoalRef,
    goalRevisionRef,
    commitThreadGoal,
    refreshWorkListsRef,
    currentRuntimeTaskRef,
    runtimeTaskLoadTargetRef,
    displayedTranscriptIdentityRef,
    loadedTranscriptRangesRef,
    pendingMessageActionsRef,
    rebuildingTranscriptRef,
    showLiveDuringTranscriptLoadRef,
    transcriptGapGenerationRef,
    forceAuthoritativeTranscriptRef,
    rebuildingTranscriptIdentityRef,
    bufferedTranscriptActionsRef,
    messageActionFrameRef,
    lastSubmittedRetryMessageRef,
    retrySourceBySubtaskIdRef,
    currentRuntimeTaskLoadTarget,
    setRetainedRuntimeTaskLoadTarget,
    runtimeTaskLoadTarget,
    messages,
    accountScopeInvalidatedRef,
    messagesRef,
    dispatchMessages,
  } = context
  useEffect(() => {
    currentRuntimeTaskRef.current = currentRuntimeTask
  }, [currentRuntimeTask, currentRuntimeTaskRef])

  useEffect(() => {
    if (currentRuntimeTaskLoadTarget) {
      setRetainedRuntimeTaskLoadTarget(current => {
        if (current?.key !== currentRuntimeTaskLoadTarget.key) return currentRuntimeTaskLoadTarget
        const address = mergeResolvedRuntimeTaskAddress(current.address, currentRuntimeTaskLoadTarget.address)
        return address && address !== current.address ? runtimeTaskLoadTargetFromAddress(address) : current
      })
    }
  }, [currentRuntimeTaskLoadTarget, setRetainedRuntimeTaskLoadTarget])

  useEffect(() => {
    const syncCachedPlan = () => {
      const cachedPlan = currentRuntimeTaskLoadTarget
        ? getCachedRuntimeTaskPlan(currentRuntimeTaskLoadTarget.address)
        : null
      if (import.meta.env.DEV) {
        console.warn('[KCoder Studio] Runtime task plan cache sync', {
          currentRuntimeTaskId: currentRuntimeTaskLoadTarget?.address ?? null,
          found: Boolean(cachedPlan),
          stepCount: cachedPlan?.plan.length ?? 0,
        })
      }
      setTaskPlan(cachedPlan?.plan.length ? cachedPlan : null)
      setTaskPlanStale(Boolean(cachedPlan?.plan.length && cachedPlan.stale))
    }

    syncCachedPlan()
    globalThis.addEventListener('kcoder-runtime-plan-updated', syncCachedPlan)
    return () => globalThis.removeEventListener('kcoder-runtime-plan-updated', syncCachedPlan)
  }, [currentRuntimeTaskLoadTarget, setTaskPlan, setTaskPlanStale])

  useEffect(() => {
    return () => {
      if (messageActionFrameRef.current !== null) {
        cancelAnimationFrame(messageActionFrameRef.current)
        messageActionFrameRef.current = null
      }
      pendingMessageActionsRef.current = []
    }
  }, [messageActionFrameRef, pendingMessageActionsRef])

  useEffect(() => {
    runtimeTaskLoadTargetRef.current = runtimeTaskLoadTarget
  }, [runtimeTaskLoadTarget, runtimeTaskLoadTargetRef])

  useEffect(
    () => () => {
      const target = runtimeTaskLoadTargetRef.current
      const messages = messagesRef.current
      if (accountScopeInvalidatedRef.current || !target || messages.length === 0) return
      cacheRuntimeConversationMessages(target.address, messages)
    },
    [accountScopeInvalidatedRef, messagesRef, runtimeTaskLoadTargetRef]
  )

  useEffect(() => {
    messagesRef.current = messages
    const requestPayloads = messages.flatMap(message =>
      (message.blocks ?? []).filter(isRequestUserInputBlock).map(block => block.renderPayload)
    )
    observeRequestUserInputAliases(requestUserInputAliasTrackerRef.current, requestPayloads)
    const target = runtimeTaskLoadTargetRef.current
    if (!accountScopeInvalidatedRef.current && target && messages.length > 0) {
      cacheRuntimeConversationMessages(target.address, messages)
    }
  }, [
    accountScopeInvalidatedRef,
    messages,
    messagesRef,
    requestUserInputAliasTrackerRef,
    runtimeTaskLoadTargetRef,
  ])

  const requestUserInputAnswerScope = requestUserInputAnswerScopeKey(runtimeTaskLoadTarget)

  useEffect(() => {
    const target = runtimeTaskLoadTargetRef.current
    const cachedIds = target
      ? getRuntimeAnsweredRequestUserInputIds(target.address)
      : new Set<string>()
    answeredRequestUserInputIdsRef.current = cachedIds
    setAnsweredRequestUserInputIds(cachedIds)
    requestUserInputAliasTrackerRef.current = createRequestUserInputAliasTracker()
    lastSubmittedRetryMessageRef.current = null
    retrySourceBySubtaskIdRef.current.clear()
  }, [
    answeredRequestUserInputIdsRef,
    lastSubmittedRetryMessageRef,
    requestUserInputAliasTrackerRef,
    requestUserInputAnswerScope,
    retrySourceBySubtaskIdRef,
    runtimeTaskLoadTargetRef,
    setAnsweredRequestUserInputIds,
  ])

  useEffect(() => {
    loadedTranscriptRangesRef.current = loadedTranscriptRanges
  }, [loadedTranscriptRanges, loadedTranscriptRangesRef])

  useEffect(() => {
    loadRuntimeTranscriptForPaneRef.current = loadRuntimeTranscriptForPane
  }, [loadRuntimeTranscriptForPane, loadRuntimeTranscriptForPaneRef])

  useEffect(() => {
    subscribeRuntimeTaskStreamRef.current = subscribeRuntimeTaskStream
  }, [subscribeRuntimeTaskStream, subscribeRuntimeTaskStreamRef])

  useEffect(() => {
    getRuntimeGoalRef.current = getRuntimeGoal
  }, [getRuntimeGoal, getRuntimeGoalRef])

  useEffect(() => {
    refreshWorkListsRef.current = refreshWorkLists
  }, [refreshWorkLists, refreshWorkListsRef])

  const goalReadAddress = useRuntimeTaskReadAddress(runtimeTaskLoadTarget?.address)
  useEffect(() => {
    if (!goalReadAddress) {
      commitThreadGoal(null)
      setGoalContinuation(null)
      return
    }

    const seededGoal = getRuntimePaneGoalSeed(goalReadAddress)
    if (seededGoal) {
      lifecycleStore.goalStatusReceived(goalReadAddress, seededGoal.goal.status)
      setPendingGoalState(current =>
        current && isPendingGoalVisibleForRuntimeTarget(current, goalReadAddress)
          ? current
          : seededGoal
      )
    }

    let cancelled = false
    commitThreadGoal(null)
    setGoalContinuation(null)
    const requestedGoalRevision = goalRevisionRef.current
    void getRuntimeGoal(goalReadAddress)
      .then(response => {
        if (!cancelled && requestedGoalRevision === goalRevisionRef.current) {
          const loadedGoal = response.accepted ? response.goal : null
          commitThreadGoal(loadedGoal)
          lifecycleStore.goalStatusReceived(
            goalReadAddress,
            loadedGoal?.status ?? seededGoal?.goal.status ?? null
          )
          if (loadedGoal?.status === 'active') {
            void refreshWorkListsRef.current().catch(() => undefined)
          }
          // Keep a newly submitted goal visible until creation settles. Explicit
          // deletion and settled-turn refreshes clear the seed independently.
          if (loadedGoal) {
            clearRuntimePaneGoalSeed(goalReadAddress)
            setPendingGoalState(current =>
              current &&
              isPendingGoalVisibleForRuntimeTarget(current, goalReadAddress)
                ? null
                : current
            )
          }
        }
      })
      .catch(error => {
        if (!cancelled && !isAbortError(error)) {
          commitThreadGoal(null)
          console.error('[KCoder Studio] Runtime goal load failed', {
            address: runtimeAddressDebug(goalReadAddress),
            error,
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [
    commitThreadGoal,
    getRuntimeGoal,
    goalRevisionRef,
    lifecycleStore,
    refreshWorkListsRef,
    goalReadAddress,
    setGoalContinuation,
    setPendingGoalState,
  ])

  useEffect(() => {
    const refreshAcceptedTurn = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string; deviceId?: string }>).detail
      const target = runtimeTaskLoadTargetRef.current
      if (
        !target ||
        detail?.taskId !== target.address.taskId ||
        detail.deviceId !== target.address.deviceId
      )
        return
      transcriptGapGenerationRef.current += 1
      forceAuthoritativeTranscriptRef.current = true
      loadedRuntimeTranscriptKeyRef.current = null
      setReceiptTranscriptRevision(revision => revision + 1)
    }
    window.addEventListener('kcoder:turn-receipt-reconciled', refreshAcceptedTurn)
    return () => window.removeEventListener('kcoder:turn-receipt-reconciled', refreshAcceptedTurn)
  }, [loadedRuntimeTranscriptKeyRef, runtimeTaskLoadTargetRef, setReceiptTranscriptRevision, transcriptGapGenerationRef, forceAuthoritativeTranscriptRef])

  useEffect(() => {
    if (!runtimeTaskLoadTarget) {
      setTranscriptLoading(false)
      setTranscriptLoadingMoreBefore(false)
      return
    }

    const { key: loadKey, address } = runtimeTaskLoadTarget
    if (loadedRuntimeTranscriptKeyRef.current === loadKey) {
      return
    }

    let cancelled = false
    setInterruptedTurnRecovery()
    const gapGeneration = transcriptGapGenerationRef.current
    const authoritativeReset = forceAuthoritativeTranscriptRef.current
    if (rebuildingTranscriptIdentityRef.current !== runtimeTaskLoadTarget.identityKey) {
      bufferedTranscriptActionsRef.current = []
    }
    const pageGate = transcriptPageGateRef.current
    pageGate.invalidate()
    rebuildingTranscriptRef.current = true
    showLiveDuringTranscriptLoadRef.current = !authoritativeReset
    rebuildingTranscriptIdentityRef.current = runtimeTaskLoadTarget.identityKey
    // Reloading the conversation already on screen (stream gap, transport
    // replacement, receipt reconciliation) keeps its side panels; clearing
    // them made the plan, turn rail and subagent rows vanish and reappear.
    const reloadingDisplayedConversation =
      displayedTranscriptIdentityRef.current === runtimeTaskLoadTarget.identityKey
    const cachedSeededMessages = getRuntimeConversationMessages(address)
    const seededMessages =
      displayedTranscriptIdentityRef.current === runtimeTaskLoadTarget.identityKey
        ? messagesRef.current.length > 0
          ? messagesRef.current
          : cachedSeededMessages
        : cachedSeededMessages
    displayedTranscriptIdentityRef.current = runtimeTaskLoadTarget.identityKey
    debugRuntimePaneMessageFlow('transcript-load-start', () => ({
      address: runtimeAddressDebug(address),
      key: loadKey,
      seededCount: seededMessages.length,
      seededMessages: summarizeWorkbenchMessages(seededMessages),
    }))
    dispatchMessages({ type: 'reset', messages: seededMessages })
    setTranscriptLoading(true)
    setTranscriptLoadingMoreBefore(false)
    setTranscriptLoadingFullContent(false)
    if (!reloadingDisplayedConversation) {
      setTranscriptHasMoreBefore(false)
      setTranscriptBeforeCursor(null)
      setTranscriptFullContent(false)
      setLoadedTranscriptRanges([])
      setTurnNavigation([])
      setSubagentStatuses([])
      setTaskPlan(null)
    }
    void Promise.resolve()
      .then(() =>
        loadRuntimeTranscriptForPaneRef.current(address, {
          limit: RUNTIME_TRANSCRIPT_PAGE_SIZE,
          ...(authoritativeReset ? { refresh: true } : {}),
        })
      )
      .then(transcript => {
        if (!cancelled && gapGeneration === transcriptGapGenerationRef.current) {
          const currentMessages = messagesRef.current
          const settlesActiveTurn = transcriptSettlesLatestSeededTurn(
            transcript.messages,
            currentMessages,
            transcript.running
          )
          const preserveActiveTurn =
            (lifecycleStore.getTask(address)?.derived.isRunning ?? false) && !settlesActiveTurn
          lifecycleStore.syncTranscript(address, transcript, {
            preserveActiveTurn,
            settlesActiveTurn,
          })
          const lifecycle = lifecycleStore.getTask(address)
          const transcriptTaskRunning = lifecycle?.derived.isRunning ?? false
          const preserveTranscriptStream = transcript.running === true && lifecycle?.derived.isTurnActive === true
          const observedTranscript = mergeBufferedTranscriptProcessing(transcript.messages,
            bufferedTranscriptActionsRef.current, preserveTranscriptStream)
          const nextMessages = authoritativeReset
            ? observedTranscript
            : reconcileRuntimeConversationMessages(
                observedTranscript,
                currentMessages,
                transcriptTaskRunning
              )
          forceAuthoritativeTranscriptRef.current = false
          loadedRuntimeTranscriptKeyRef.current = loadKey
          setHistoryReadOnly(transcript.historyReadOnly === true)
          const newerInputObserved = bufferedTranscriptActionsRef.current.some(
            action => action.type === 'user_added'
          )
          setInterruptedTurnRecovery(transcriptTaskRunning || newerInputObserved ? undefined : transcript)
          setTranscriptError(null)
          setTranscriptFullContent(transcript.fullContent === true)
          setTranscriptHasMoreBefore(Boolean(transcript.hasMoreBefore))
          setTranscriptBeforeCursor(transcript.beforeCursor ?? null)
          setLoadedTranscriptRanges(transcriptRangeFromPage(transcript))
          setTurnNavigation(transcript.turnNavigation ?? [])
          debugRuntimePaneMessageFlow('transcript-load-resolved', () => ({
            address: runtimeAddressDebug(address),
            key: loadKey,
            transcriptCount: transcript.messages.length,
            snapshotRunning: transcript.running,
            replayRunning: preserveTranscriptStream,
            seededCount: seededMessages.length,
            resetSource: transcript.messages.length > 0 ? 'transcript' : 'seed',
            nextMessages: summarizeWorkbenchMessages(nextMessages),
          }))
          rebuildingTranscriptRef.current = false
          showLiveDuringTranscriptLoadRef.current = false
          rebuildingTranscriptIdentityRef.current = null
          const bufferedActions = filterBufferedTranscriptActions(
            observedTranscript,
            bufferedTranscriptActionsRef.current,
            preserveTranscriptStream
          )
          bufferedTranscriptActionsRef.current = []
          dispatchMessages([{ type: 'reset', messages: nextMessages }, ...bufferedActions])
        }
      })
      .catch(error => {
        if (
          !cancelled &&
          gapGeneration === transcriptGapGenerationRef.current &&
          !isAbortError(error)
        ) {
          rebuildingTranscriptRef.current = false
          showLiveDuringTranscriptLoadRef.current = false
          rebuildingTranscriptIdentityRef.current = null
          const bufferedActions = bufferedTranscriptActionsRef.current
          bufferedTranscriptActionsRef.current = []
          bufferedActions.forEach(dispatchMessages)
          loadedRuntimeTranscriptKeyRef.current = null
          setTranscriptFullContent(false)
          setTranscriptHasMoreBefore(false)
          setTranscriptBeforeCursor(null)
          setLoadedTranscriptRanges([])
          setTurnNavigation([])
          setTranscriptError(i18n.t('chat:peerMessages.historyUnavailable'))
          console.error('[KCoder Studio] Runtime pane transcript load failed', {
            key: loadKey,
            address,
            error,
          })
        }
      })
      .finally(() => {
        if (!cancelled && gapGeneration === transcriptGapGenerationRef.current) {
          setTranscriptLoading(false)
        }
      })

    return () => {
      cancelled = true
      pageGate.invalidate()
    }
  }, [
    dispatchMessages,
    lifecycleStore,
    runtimeTaskLoadTarget,
    receiptTranscriptRevision,
    loadRuntimeTranscriptForPane,
    loadedRuntimeTranscriptKeyRef,
    transcriptGapGenerationRef,
    forceAuthoritativeTranscriptRef,
    rebuildingTranscriptIdentityRef,
    transcriptPageGateRef,
    rebuildingTranscriptRef,
    showLiveDuringTranscriptLoadRef,
    displayedTranscriptIdentityRef,
    messagesRef,
    setTranscriptLoading,
    setHistoryReadOnly,
    setInterruptedTurnRecovery,
    setTranscriptError,
    setTranscriptHasMoreBefore,
    setTranscriptBeforeCursor,
    setTranscriptLoadingMoreBefore,
    setTranscriptLoadingFullContent,
    setTranscriptFullContent,
    setLoadedTranscriptRanges,
    setTurnNavigation,
    setSubagentStatuses,
    setTaskPlan,
    bufferedTranscriptActionsRef,
    loadRuntimeTranscriptForPaneRef,
  ])
  const retryRuntimeTranscript = () => {
    if (
      !runtimeTaskLoadTarget || accountScopeInvalidatedRef.current ||
      runtimeTaskLoadTargetRef.current?.key !== runtimeTaskLoadTarget.key
    ) return
    transcriptGapGenerationRef.current += 1
    forceAuthoritativeTranscriptRef.current = true
    loadedRuntimeTranscriptKeyRef.current = null
    setReceiptTranscriptRevision(revision => revision + 1)
  }
  return { ...context, requestUserInputAnswerScope, retryRuntimeTranscript }
}
