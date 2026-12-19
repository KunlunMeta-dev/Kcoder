import '@/i18n'
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  cacheRuntimeConversationQueuedMessages,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationQueuedMessages,
} from '@/features/workbench/runtimeConversationCache'
import { usePaneSend } from './usePaneSend'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/host/localExecutor', () => ({ requestLocalExecutor: request }))
afterEach(() => {
  clearRuntimeConversationCacheForTests()
  request.mockReset()
})

function setup(queuedMessages: RuntimePaneQueuedMessage[] = []) {
  const address = {
    deviceId: 'recovery-target', taskId: 'recovery-task', threadId: 'recovery-thread',
    workspacePath: '/workspace/recovery',
  }
  const recovery = { turnId: 'turn-3', attemptId: 'turn-3', reason: 'hostExit' as const }
  const context = {
    currentRuntimeTask: address,
    currentRuntimeTaskRef: { current: address },
    interruptedTurnRecovery: { address, recovery },
    transcriptLoading: false,
    historyReadOnly: false,
    paneStatus: { isBusy: false },
    queuedMessages,
    input: 'Draft stays here.',
    setInput: vi.fn(),
    projectChat: { resetAttachments: vi.fn() },
    accountScopeInvalidatedRef: { current: false },
    queuedMessageSendInFlightIdsRef: { current: new Set<string>() },
    pendingAppliedGuidancesRef: { current: new Map() },
    interruptAndSendInFlightRef: { current: false },
    lastSubmittedRetryMessageRef: { current: null },
    setQueuedMessages: vi.fn(),
    setError: vi.fn(),
    dispatchMessages: vi.fn(),
    sendRuntimePaneMessage: vi.fn(async () => true),
  }
  cacheRuntimeConversationQueuedMessages(address, queuedMessages)
  type Context = Parameters<typeof usePaneSend>[0]
  const view = renderHook((props: Context) => usePaneSend(props), {
    initialProps: context as unknown as Context,
  })
  return { address, recovery, context, view }
}

test('submits one new check to the original task without consuming the composer draft', async () => {
  const { address, recovery, context, view } = setup()
  expect(view.result.current.canContinueInterruptedTurn).toBe(true)
  expect(context.sendRuntimePaneMessage).not.toHaveBeenCalled()
  await act(async () => {
    await Promise.all([
      view.result.current.continueInterruptedTurn(),
      view.result.current.continueInterruptedTurn(),
    ])
  })
  expect(context.sendRuntimePaneMessage).toHaveBeenCalledExactlyOnceWith({
    address,
    clientMessageId: 'interrupted-recovery:turn-3',
    interruptedTurnRecoveryV1: recovery,
    message: expect.any(String),
  }, expect.any(Object))
  expect(context.setInput).not.toHaveBeenCalled()
  expect(context.projectChat.resetAttachments).not.toHaveBeenCalled()
  expect(view.result.current.input).toBe('Draft stays here.')
})

test('allows reconciliation on the original idle thread with a paused or unconfirmed follow-up', async () => {
  const followups: RuntimePaneQueuedMessage[] = [
    { id: 'unsent-followup', content: 'Already queued', createdAt: 'now', status: 'queued' },
    { id: 'unknown-followup', content: 'Previously submitted follow-up', createdAt: 'now', status: 'unknown' },
  ]
  const { address, recovery, context, view } = setup(followups)
  expect(view.result.current.canContinueInterruptedTurn).toBe(true)
  await act(async () => { await view.result.current.continueInterruptedTurn() })
  expect(context.sendRuntimePaneMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ address, interruptedTurnRecoveryV1: recovery, clientMessageId: 'interrupted-recovery:turn-3' }),
    expect.any(Object)
  )
  expect(getRuntimeConversationQueuedMessages(address)).toEqual(followups)
  expect(context.setInput).not.toHaveBeenCalled()
})

test('checks a lost recovery receipt using only its original message identity', async () => {
  const id = 'interrupted-recovery:turn-3'
  const { address, context, view } = setup([
    { id, content: 'Recovery request', createdAt: 'now', status: 'unknown', cancelRequested: true },
  ])
  request.mockResolvedValue({ status: 'unknown' })
  expect(view.result.current.canContinueInterruptedTurn).toBe(true)
  expect(view.result.current.interruptedTurnRecoveryNeedsReceipt).toBe(true)
  await act(async () => { await view.result.current.continueInterruptedTurn() })
  expect(request).toHaveBeenCalledExactlyOnceWith('runtime.input.delivery', expect.objectContaining({
    address, clientMessageId: id, action: 'read',
  }))
  expect(context.sendRuntimePaneMessage).not.toHaveBeenCalled()
  expect(getRuntimeConversationQueuedMessages(address)[0].status).toBe('unknown')
})

test.each(['sending', 'accepted', 'running'] as const)('blocks reconciliation while an input is %s', async status => {
  const { context, view } = setup([
    { id: 'unsettled-input', content: 'Pending message', createdAt: 'now', status },
  ])
  expect(view.result.current.canContinueInterruptedTurn).toBe(false)
  await act(async () => { await view.result.current.continueInterruptedTurn() })
  expect(context.sendRuntimePaneMessage).not.toHaveBeenCalled()
})

test('blocks an old recovery click after the pane moved to another original thread', async () => {
  const { address, context, view } = setup()
  context.currentRuntimeTaskRef.current = { ...address, threadId: 'different-thread' }
  await act(async () => { await view.result.current.continueInterruptedTurn() })
  expect(context.sendRuntimePaneMessage).not.toHaveBeenCalled()
})

test.each(['historyReadOnly', 'transcriptLoading'] as const)('does not continue while %s', async flag => {
  const { context, view } = setup()
  context[flag] = true
  view.rerender(context as unknown as Parameters<typeof usePaneSend>[0])
  expect(view.result.current.canContinueInterruptedTurn).toBe(false)
  await act(async () => { await view.result.current.continueInterruptedTurn() })
  expect(context.sendRuntimePaneMessage).not.toHaveBeenCalled()
})
