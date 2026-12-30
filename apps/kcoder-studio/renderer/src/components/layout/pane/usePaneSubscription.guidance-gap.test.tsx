import { act, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import { isVisibleQueueInput } from '@/features/workbench/inputDelivery'
import { runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { createRuntimeTaskStreamHandlers, type RuntimeTaskStreamHandlers } from '@/features/workbench/runtimePaneMessages'
import { emitResponseApiEvent } from '@/stream/responseApiStream'
import type { RuntimeGuidanceAppliedPayload, RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { usePaneQueueDispatch } from './usePaneQueueDispatch'
import { usePaneSubscription } from './usePaneSubscription'
import type { usePaneInteractions } from './usePaneInteractions'
import type { usePaneRestore } from './usePaneRestore'

const address: RuntimeTaskAddress = {
  deviceId: 'guidance-gap-device',
  taskId: 'guidance-gap-task',
  runtimeHandle: { threadId: 'guidance-gap-thread' },
}

const guidance: RuntimePaneQueuedMessage = {
  id: 'guidance-gap-id',
  content: 'Please verify the patch',
  status: 'sending',
  notice: '正在引导当前对话',
  createdAt: '2026-11-13T00:00:00.000Z',
}

function fixture(initialRows: RuntimePaneQueuedMessage[] = [
  guidance,
  { ...guidance, id: 'unrelated-queued', status: 'queued', notice: undefined },
]) {
  const target = {
    identityKey: `${address.deviceId}:${address.taskId}`,
    key: `${address.deviceId}:${address.taskId}`,
    address,
  }
  const runtimeTaskLoadTargetRef = { current: target }
  const pendingAppliedGuidancesRef = { current: new Map([[guidance.id, guidance]]) }
  const interruptedGuidanceIdsRef = { current: new Set<string>() }
  const queuedMessageSendInFlightIdsRef = { current: new Set<string>() }
  const sendRuntimeMessage = vi.fn(async () => true)
  const sendRuntimePaneGuidance = vi.fn(async () => ({ sent: true }))
  const refreshQueuedDelivery = vi.fn(async () => undefined)
  const appendGuidanceLocalUserMessage = vi.fn()
  const getRuntimeGoalRef = { current: vi.fn(async () => ({ accepted: true, goal: null })) }
  let handlers!: RuntimeTaskStreamHandlers

  const subscriptionContext = {
    runtimeTaskLoadTargetRef,
    subscribeRuntimeTaskStreamRef: {
      current: vi.fn((_address: RuntimeTaskAddress, value: RuntimeTaskStreamHandlers) => {
        handlers = value
        return vi.fn()
      }),
    },
    getRuntimeGoalRef,
    goalRevisionRef: { current: 0 },
    commitThreadGoal: vi.fn(),
    lifecycleStore: { goalStatusReceived: vi.fn() },
    refreshWorkListsRef: { current: vi.fn(async () => undefined) },
    pendingAppliedGuidancesRef,
    interruptedGuidanceIdsRef,
    transcriptGapGenerationRef: { current: 0 },
    forceAuthoritativeTranscriptRef: { current: false },
    rebuildingTranscriptRef: { current: false },
    showLiveDuringTranscriptLoadRef: { current: false },
    rebuildingTranscriptIdentityRef: { current: null },
    bufferedTranscriptActionsRef: { current: [] },
    loadedRuntimeTranscriptKeyRef: { current: null },
    setReceiptTranscriptRevision: vi.fn(),
    setError: vi.fn(),
    setInterruptedTurnRecovery: vi.fn(),
    transcriptPageGateRef: { current: { invalidate: vi.fn() } },
    setTranscriptHasMoreBefore: vi.fn(),
    setTranscriptBeforeCursor: vi.fn(),
    setTranscriptLoadingMoreBefore: vi.fn(),
    setTranscriptLoadingFullContent: vi.fn(),
    setTranscriptFullContent: vi.fn(),
    setLoadedTranscriptRanges: vi.fn(),
    setTurnNavigation: vi.fn(),
    setSubagentStatuses: vi.fn(),
    setGoalContinuation: vi.fn(),
    setTaskPlan: vi.fn(),
    setTaskPlanStale: vi.fn(),
    setPendingGoalState: vi.fn(),
    loadRuntimeTranscriptForPaneRef: { current: vi.fn() },
    messagesRef: { current: [] },
    dispatchMessages: vi.fn(),
    lastSubmittedRetryMessageRef: { current: null },
    retrySourceBySubtaskIdRef: { current: new Map() },
    runtimeTaskStreamTargetKey: target.key,
    appendGuidanceLocalUserMessage,
  } as unknown as ReturnType<typeof usePaneRestore> & { setQueuedMessages?: unknown }

  const dispatchContext = {
    currentRuntimeTask: address,
    refreshQueuedDelivery,
    sendRuntimePaneGuidance,
    queuedMessagesPaused: false,
    setError: vi.fn(),
    loadRuntimeTranscriptForPaneRef: { current: vi.fn() },
    pendingAppliedGuidancesRef,
    interruptedGuidanceIdsRef,
    queuedMessageSendInFlightIdsRef,
    runtimeTaskLoadTarget: { key: target.key, address },
    messagesRef: { current: [] },
    paneStatus: { isBusy: true, canSendQueuedMessage: false },
    sendRuntimeMessage,
  } as unknown as ReturnType<typeof usePaneInteractions> & {
    queuedMessages?: RuntimePaneQueuedMessage[]
    setQueuedMessages?: unknown
  }

  const view = renderHook(() => {
    const [queuedMessages, setQueuedMessages] = useState(initialRows)
    Object.assign(subscriptionContext, { setQueuedMessages })
    Object.assign(dispatchContext, { queuedMessages, setQueuedMessages })
    usePaneSubscription(subscriptionContext)
    usePaneQueueDispatch(dispatchContext)
    return { queuedMessages }
  })

  return {
    ...view,
    handlers: () => handlers,
    targetRef: runtimeTaskLoadTargetRef,
    pendingAppliedGuidancesRef,
    sendRuntimeMessage,
    sendRuntimePaneGuidance,
    refreshQueuedDelivery,
    appendGuidanceLocalUserMessage,
    dispatchMessages: subscriptionContext.dispatchMessages,
    getRuntimeGoalRef,
  }
}

test('a stream gap exposes pending guidance as unknown without replay and late applied settles it', () => {
  const f = fixture()

  act(() => f.handlers().onStreamGap?.())

  expect(f.result.current.queuedMessages).toEqual([
    { ...guidance, status: 'unknown', notice: undefined },
    { ...guidance, id: 'unrelated-queued', status: 'queued', notice: undefined },
  ])
  expect(f.pendingAppliedGuidancesRef.current.has(guidance.id)).toBe(true)
  expect(f.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.sendRuntimePaneGuidance).not.toHaveBeenCalled()
  expect(f.refreshQueuedDelivery).toHaveBeenCalledExactlyOnceWith(guidance.id, 'pending')

  act(() => f.handlers().onGuidanceApplied?.({
    guidanceId: guidance.id,
    message: guidance.content,
    appliedAtMs: 1,
  } satisfies RuntimeGuidanceAppliedPayload))

  expect(f.pendingAppliedGuidancesRef.current.has(guidance.id)).toBe(false)
  expect(f.result.current.queuedMessages).toEqual([
    { ...guidance, id: 'unrelated-queued', status: 'queued', notice: undefined },
  ])
  expect(f.appendGuidanceLocalUserMessage).toHaveBeenCalledExactlyOnceWith(
    guidance.content,
    undefined,
    expect.objectContaining({ id: guidance.id, runtimeGuidance: true })
  )
  f.unmount()
})

test('a late stream-gap callback from another pane owner leaves guidance untouched', () => {
  const f = fixture()
  f.targetRef.current = {
    ...f.targetRef.current,
    identityKey: 'replacement-device:replacement-task',
  }

  act(() => f.handlers().onStreamGap?.())

  expect(f.result.current.queuedMessages).toEqual([
    guidance,
    { ...guidance, id: 'unrelated-queued', status: 'queued', notice: undefined },
  ])
  expect(f.pendingAppliedGuidancesRef.current.has(guidance.id)).toBe(true)
  expect(f.getRuntimeGoalRef.current).not.toHaveBeenCalled()
  expect(f.sendRuntimeMessage).not.toHaveBeenCalled()
  f.unmount()
})

test('an applied receipt identifies the exact input rather than matching its text', () => {
  const f = fixture()
  const second = { ...guidance, id: 'same-text-second' }
  f.pendingAppliedGuidancesRef.current.set(second.id, second)
  act(() => f.handlers().onGuidanceApplied?.({ guidanceId: second.id, message: guidance.content, appliedAtMs: 1 }))
  expect(f.pendingAppliedGuidancesRef.current.has(guidance.id)).toBe(true)
  expect(f.pendingAppliedGuidancesRef.current.has(second.id)).toBe(false)
  expect(f.appendGuidanceLocalUserMessage).toHaveBeenCalledWith(second.content, undefined, expect.objectContaining({ id: second.id }))
  f.unmount()
})

test('a committed user message clears the visible queue for its exact submitted input', () => {
  const submitted: RuntimePaneQueuedMessage = {
    id: 'submitted-input',
    content: guidance.content,
    createdAt: guidance.createdAt,
    ownerKey: runtimeConversationKey(address),
    status: 'unknown',
  }
  const sameText = { ...submitted, id: 'same-text-input' }
  const draft = { ...submitted, id: 'unsent-draft', status: 'queued' as const }
  const initialRows = [submitted, sameText, draft]
  const f = fixture(initialRows)
  const stream = createRuntimeTaskStreamHandlers(address, f.handlers())
  const turnId = 'accepted-turn'
  const receive = (messageId: string, clientMessageId?: string, deviceId = address.deviceId) =>
    stream.onUserMessage?.({
      taskId: address.taskId,
      deviceId,
      message: {
        id: messageId, clientMessageId, turnId,
        role: 'user', content: submitted.content, status: 'completed',
      },
    })

  act(() => receive(submitted.id))
  act(() => receive('native-message', submitted.id, 'other-device'))
  act(() => receive('native-draft', draft.id))
  expect(f.result.current.queuedMessages).toEqual(initialRows)

  act(() => receive('native-message', submitted.id))
  expect(f.result.current.queuedMessages[0]).toMatchObject({
    id: submitted.id, status: 'running', turnId,
  })
  expect(f.result.current.queuedMessages.filter(isVisibleQueueInput)).toEqual([sameText, draft])

  act(() => f.handlers().onMessageAction({ type: 'assistant_done', turnId: 'other-turn' }))
  expect(f.result.current.queuedMessages[0]).toMatchObject({ status: 'running', turnId })

  act(() => f.handlers().onMessageAction({ type: 'assistant_done', turnId }))
  act(() => receive('native-message', submitted.id))
  expect(f.result.current.queuedMessages).toEqual([sameText, draft])
  expect(f.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.sendRuntimePaneGuidance).not.toHaveBeenCalled()
  f.unmount()
})

test('only an authoritative terminal event settles a running input on interruption', () => {
  const turnId = 'admitted-turn'
  const running: RuntimePaneQueuedMessage = {
    id: 'admitted-input', content: guidance.content, createdAt: guidance.createdAt,
    ownerKey: runtimeConversationKey(address), status: 'running', turnId,
  }
  const draft = { ...running, id: 'unsent-input', status: 'queued' as const, turnId: undefined }
  const f = fixture([running, draft])
  const stream = createRuntimeTaskStreamHandlers(address, f.handlers())
  const state = { toolContexts: new Map() }
  const emit = (event: string, eventTurnId: string, data: Record<string, string>) =>
    emitResponseApiEvent(stream, event, {
      taskId: address.taskId,
      deviceId: address.deviceId,
      subtaskId: eventTurnId,
      turnId: eventTurnId,
      data,
    }, state)

  act(() => emit('error', turnId, { message: 'Connection timeout' }))
  act(() => emit('response.failed', turnId, { message: 'Transport disconnected' }))
  act(() => emit('response.failed', 'other-turn', { turnId: 'other-turn', terminalStatus: 'interrupted' }))
  expect(f.result.current.queuedMessages).toEqual([running, draft])

  act(() => emit('response.failed', turnId, { turnId, terminalStatus: 'interrupted' }))
  expect(f.result.current.queuedMessages).toEqual([draft])
  expect(f.sendRuntimeMessage).not.toHaveBeenCalled()
  f.unmount()
})

test('a committed fallback settles guidance without duplicating the user message', () => {
  const fallback: RuntimePaneQueuedMessage = {
    ...guidance,
    id: 'fallback-input',
    ownerKey: runtimeConversationKey(address),
    status: 'unknown',
    deliveryMode: 'guidance',
  }
  const f = fixture([fallback])
  f.pendingAppliedGuidancesRef.current.set(fallback.id, fallback)
  const stream = createRuntimeTaskStreamHandlers(address, f.handlers())
  const turnId = 'fallback-turn'
  const scope = { taskId: address.taskId, deviceId: address.deviceId }

  act(() => stream.onUserMessage?.({
    ...scope,
    message: {
      id: 'native-fallback-message',
      clientMessageId: fallback.id,
      role: 'user',
      content: fallback.content,
      status: 'completed',
      turnId,
    },
  }))
  expect(f.pendingAppliedGuidancesRef.current.has(fallback.id)).toBe(false)
  expect(f.pendingAppliedGuidancesRef.current.has(guidance.id)).toBe(true)
  expect(f.dispatchMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: 'user_added', message: expect.objectContaining({ id: fallback.id, turnId }),
  }))

  act(() => stream.onGuidanceApplied?.({
    ...scope, subtaskId: turnId, guidanceId: fallback.id, message: fallback.content, appliedAtMs: 1,
  }))
  expect(f.appendGuidanceLocalUserMessage).not.toHaveBeenCalled()
  expect(f.result.current.queuedMessages).toMatchObject([{
    id: fallback.id, status: 'running', turnId, deliveryMode: undefined,
  }])
  expect(f.result.current.queuedMessages.filter(isVisibleQueueInput)).toEqual([])
  f.unmount()
})
