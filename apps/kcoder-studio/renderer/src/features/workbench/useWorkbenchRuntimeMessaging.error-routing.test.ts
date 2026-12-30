import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { RuntimeInputRejectedError } from '@/kcoder/rpcOutcome'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type { WorkbenchMessage } from '@/types/workbench'
import { usePaneSend } from '@/components/layout/pane/usePaneSend'
import { usePaneInteractions } from '@/components/layout/pane/usePaneInteractions'
import { usePaneGoal } from '@/components/layout/pane/usePaneGoal'
import { useWorkbenchRuntimeMessaging } from './useWorkbenchRuntimeMessaging'

const address = { deviceId: 'local', taskId: 'task', threadId: 'thread', workspacePath: '/work' }
const failed: WorkbenchMessage = {
  id: 'failed-response', role: 'assistant', content: '', status: 'failed', createdAt: '2026-11-11T00:00:00Z',
}

function fixture(deviceType?: 'local' | 'remote') {
  const dispatch = vi.fn()
  const rollback = vi.fn()
  const send = vi.fn()
  const cancel = vi.fn()
  const guide = vi.fn()
  const shorten = vi.fn()
  const state = { currentRuntimeTask: null as typeof address | null,
    devices: deviceType ? [{ device_id: address.deviceId, device_type: deviceType }] : [] }
  const modelSelection = { isSelectedModelUnavailable: vi.fn(() => false), getSelectedModel: () => 'owned' }
  const lifecycleStore = {
    sendRequested: vi.fn(), sendRejected: vi.fn(), sendAccepted: vi.fn(),
    stopRequested: vi.fn(), stopRejected: vi.fn(),
    getTask: vi.fn(),
  }
  const options = {
    state,
    dispatch,
    executorClient: { runtime: {
      rollbackRuntimeTask: rollback, sendRuntimeMessage: send, cancelRuntimeTask: cancel,
      guideRuntimeTask: guide, shortenWaitRuntimeTask: shorten,
    } },
    services: {},
    lifecycleStore,
    refreshWorkLists: vi.fn().mockResolvedValue(undefined),
    attachmentSelection: { attachments: [] },
    modelSelection,
    skillSelection: { selectedSkills: [] },
  } as unknown as Parameters<typeof useWorkbenchRuntimeMessaging>[0]
  const hook = renderHook(() => useWorkbenchRuntimeMessaging(options))
  return { ...hook, state, dispatch, rollback, send, cancel, guide, shorten, modelSelection, lifecycleStore }
}

test.each(['local', 'remote'] as const)('stops only the pending %s submission even before its turn is known', async deviceType => {
  const f = fixture(deviceType)
  const receipt = Promise.withResolvers<{ accepted: boolean; taskId: string; turnId: string }>()
  f.send.mockReturnValueOnce(receipt.promise)
  f.cancel.mockResolvedValue({ accepted: true })
  const onError = vi.fn()
  const sending = f.result.current.sendRuntimePaneMessage({ address, message: 'first', clientMessageId: 'first' }, { onError })
  f.rerender()
  const stopping = f.result.current.cancelRuntimePaneTask(address, { onError })
  expect(f.cancel).not.toHaveBeenCalled()
  receipt.resolve({ accepted: true, taskId: address.taskId, turnId: 'first-turn' })
  expect(await sending).toBe(true)
  expect(await stopping).toBe(true)
  expect(f.cancel.mock.calls).toEqual([[{ ...address, expectedTurnId: 'first-turn' }]])
  expect(onError).not.toHaveBeenCalled()
})

test('two stop controls cannot issue duplicate interrupts for one pending start', async () => {
  const f = fixture()
  const receipt = Promise.withResolvers<{ accepted: boolean; taskId: string; turnId: string }>()
  f.send.mockReturnValueOnce(receipt.promise)
  f.cancel.mockResolvedValueOnce({ accepted: true }).mockResolvedValue({ accepted: false })
  const onError = vi.fn()
  const sending = f.result.current.sendRuntimePaneMessage({ address, message: 'test' }, { onError })
  const first = f.result.current.cancelRuntimePaneTask(address, { onError })
  const second = f.result.current.cancelRuntimePaneTask(address, { onError })
  receipt.resolve({ accepted: true, taskId: address.taskId, turnId: 'pending' })
  await Promise.all([first, second, sending])
  expect(f.cancel).toHaveBeenCalledTimes(1)
  expect(onError).not.toHaveBeenCalled()
})

test('a pending start never redirects an explicit stop or crosses an account change', async () => {
  const f = fixture()
  const receipt = Promise.withResolvers<{ accepted: boolean; taskId: string; turnId: string }>()
  f.send.mockReturnValueOnce(receipt.promise)
  f.cancel.mockResolvedValue({ accepted: true })
  const onError = vi.fn()
  const sending = f.result.current.sendRuntimePaneMessage({ address, message: 'test' }, { onError })
  const stopping = f.result.current.cancelRuntimePaneTask(address, { onError })
  const explicit = { ...address, expectedTurnId: 'existing', expectedQuestion: { requestId: 'q', appServerEpoch: 'epoch' } }
  expect(await f.result.current.cancelRuntimePaneTask(explicit, { onError })).toBe(true)
  notifyAccountContextChange(address.deviceId)
  receipt.resolve({ accepted: true, taskId: address.taskId, turnId: 'former-account-turn' })
  expect(await sending).toBe(true)
  expect(await stopping).toBe(false)
  expect(f.cancel.mock.calls).toEqual([[explicit]])
  expect(onError).not.toHaveBeenCalled()
})

test('a negative stop acknowledgement after settlement is silent only for an already ended turn', async () => {
  const f = fixture()
  f.cancel.mockResolvedValue({ accepted: false })
  const target = { ...address, expectedTurnId: 'done' }
  const onError = vi.fn()
  for (const turn of [{ active: false }, { active: true, id: 'new' }]) {
    f.lifecycleStore.getTask.mockReturnValue({ turn })
    expect(await f.result.current.cancelRuntimePaneTask(target, { onError })).toBe(false)
  }
  expect(onError).not.toHaveBeenCalled()
  f.lifecycleStore.getTask.mockReturnValue({ turn: { active: true, id: 'done' } })
  expect(await f.result.current.cancelRuntimePaneTask(target, { onError })).toBe(false)
  expect(onError).toHaveBeenCalledExactlyOnceWith(i18n.t('workbench.runtime_cancel_failed'))
})

test('rejected start keeps its original error and cannot cancel a subsequent turn', async () => {
  const f = fixture()
  const receipt = Promise.withResolvers<never>()
  f.send.mockReturnValueOnce(receipt.promise)
  const onError = vi.fn()
  const sending = f.result.current.sendRuntimePaneMessage({ address, message: 'test' }, { onError })
  const stopping = f.result.current.cancelRuntimePaneTask(address, { onError })
  receipt.reject(new Error('send rejected'))
  expect(await sending).toBe(false)
  expect(await stopping).toBe(false)
  expect(f.cancel).not.toHaveBeenCalled()
  expect(onError.mock.calls).toEqual([['send rejected']])
  f.cancel.mockResolvedValue({ accepted: false, error: 'native rejection' })
  expect(await f.result.current.cancelRuntimePaneTask(address, { onError })).toBe(false)
  expect(onError).toHaveBeenLastCalledWith('native rejection')
})

test.each(['local', 'remote'] as const)('starts a wait clock only for a %s send', async deviceType => {
  const f = fixture(deviceType)
  const reply = Promise.withResolvers<{ accepted: boolean; taskId: string; turnId: string }>()
  f.send.mockReturnValueOnce(reply.promise)
  const performanceClock = vi.spyOn(performance, 'now').mockReturnValue(25)
  try {
    const options = { onError: vi.fn() }
    const sending = f.result.current.sendRuntimePaneMessage({ address, message: 'hello', clientMessageId: 'input' }, options)
    const wait = { clientMessageId: 'input', startedAt: 25 }
    expect(f.lifecycleStore.sendRequested.mock.calls).toEqual([deviceType === 'local' ? [address, wait] : [address]])
    await act(async () => {
      reply.resolve({ accepted: true, taskId: address.taskId, turnId: 'turn-1' })
      expect(await sending).toBe(true)
    })
    expect(f.lifecycleStore.sendAccepted.mock.calls).toEqual([
      deviceType === 'local' ? [address, { ...wait, turnId: 'turn-1' }] : [address],
    ])
  } finally {
    performanceClock.mockRestore()
  }
})

test.each([
  { reason: 'remote', kind: 'turn_busy', owner: 'channel', deferred: true },
  { reason: 'remote', kind: 'turn_busy', owner: 'desktop', deferred: false },
  { reason: 'remote', kind: 'channel_turn_owned', owner: 'channel', deferred: false },
  { reason: 'unknown', kind: 'turn_busy', owner: 'channel', deferred: false },
] as const)('only defers a verified pre-admission channel busy result ($reason $kind $owner)', async ({ reason, kind, owner, deferred }) => {
  const f = fixture()
  f.send.mockRejectedValueOnce(new GatewayRpcError(
    'Busy', -32044, { gatewaySharedThreadsV1: { kind, owner } }, 'unknown', reason,
  ))
  const onChannelBusy = vi.fn()
  const onError = vi.fn()
  await act(async () => {
    expect(await f.result.current.sendRuntimePaneMessage({ address, message: 'ordinary send' }, { onChannelBusy, onError })).toBe(false)
  })
  expect(onChannelBusy).toHaveBeenCalledTimes(deferred ? 1 : 0)
  expect(onError).toHaveBeenCalledTimes(deferred ? 0 : 1)
  expect(f.lifecycleStore.sendRejected).toHaveBeenCalledExactlyOnceWith(address)
})

test.each([
  { messages: [], key: 'runtime_retry_failure_missing' },
  { messages: [failed], key: 'runtime_retry_user_missing' },
  { messages: [{ ...failed, turnId: 'turn-1' }], key: 'runtime_retry_task_missing' },
])('routes $key to the pane error callback', async ({ messages, key }) => {
  const f = fixture()
  const onError = vi.fn()
  await act(async () => {
    expect(await f.result.current.retryFailedMessage(failed.id, messages, undefined, 'snapshot', { onError })).toBe(false)
  })
  expect(onError).toHaveBeenCalledExactlyOnceWith(i18n.t(`workbench.${key}`))
  expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
})

const previousInput: WorkbenchMessage = {
  id: 'old-input', role: 'user', content: 'old instruction', status: 'done', turnId: 'turn-4',
  createdAt: '2026-11-11T00:00:00Z', attachments: [{ id: 31, filename: 'owned.txt' }],
}
const peerInput: WorkbenchMessage = {
  id: 'peer-input', role: 'system', content: 'unrelated peer request', status: 'done', peerAgent: null,
  createdAt: '2026-11-11T01:00:00Z',
}

test.each(['BINDING', 'RUNTIME'])('a %s capacity failure uses a deduplicated explicit send of the matching visible input', async limit => {
  const f = fixture('local')
  f.state.currentRuntimeTask = address
  f.send.mockResolvedValue({ accepted: true, taskId: address.taskId, turnId: 'turn-5' })
  const input = { ...previousInput, attachments: undefined }
  const error = { ...failed, turnId: 'turn-4', attemptId: 'turn-4',
    error: `TASK_CAPABILITY_SCOPE_INITIAL_BINDING_UNAVAILABLE:TASK_CAPABILITY_SCOPE_${limit}_CAPACITY` }
  const onError = vi.fn()
  expect(await f.result.current.retryFailedMessage(error.id, [input, error], undefined, 'snapshot', { onError })).toBe(true)
  expect(f.send).toHaveBeenCalledOnce()
  const sent = f.send.mock.calls[0][0]
  expect(sent).toMatchObject({ clientMessageId: 'binding-recovery-turn-4', message: input.content })
  for (const key of ['retryFromTurnId', 'retryFromAttemptId', 'resubmit']) expect(sent).not.toHaveProperty(key)
  expect(onError).not.toHaveBeenCalled()
})

test('a capacity recovery refuses stale, incomplete, interleaved, or unverified input', async () => {
  const f = fixture('local')
  f.state.currentRuntimeTask = address
  const error = { ...failed, turnId: 'turn-4', error: 'TASK_CAPABILITY_SCOPE_INITIAL_BINDING_UNAVAILABLE:TASK_CAPABILITY_SCOPE_BINDING_CAPACITY' }
  const input = { ...previousInput, attachments: undefined }
  for (const rows of [
    [previousInput, error], [error], [input, peerInput, error], [input, error, input],
    [{ ...input, turnId: 'turn-3' }, error], [{ ...input, status: 'unknown' as const }, error],
    [{ ...input, runtimeGuidance: true }, error], [{ ...input, contentTruncated: true }, error],
    [{ ...input, taskId: 'other' }, error], [input, { ...error, content: 'partial output' }],
    [input, { ...error, attemptId: 'turn-4-retry-a' }], [input, { ...error, error: 'quoted ' + error.error }],
  ]) {
    expect(await f.result.current.retryFailedMessage(error.id, rows, input, 'snapshot', { onError: vi.fn() })).toBe(false)
  }
  expect(f.send).not.toHaveBeenCalled()
})
const peerFailure: WorkbenchMessage = {
  ...failed, turnId: 'peer-2-12345678-1234-1234-1234-123456789abc',
  attemptId: '33333333-4444-5555-6666-777777777777', subtaskId: 'thread:history:16',
  providerFailure: { category: 'network_error', recovery_action: 'diagnose_only', retryable: true, resume_safe: false },
}

test.each(['snapshot', 'current'] as const)('never resubmits a prior instruction or attachment after a peer failure (%s)', async mode => {
  const f = fixture('local')
  f.state.currentRuntimeTask = address
  const onError = vi.fn()
  const answered = { ...failed, id: 'prior-answer', status: 'done' as const, turnId: 'turn-4' }
  for (const messages of [
    [previousInput, answered, peerInput, peerFailure],
    [previousInput, { ...failed, subtaskId: peerFailure.turnId }],
    [peerFailure],
    [{ ...previousInput, turnId: undefined }, { ...failed, attemptId: peerFailure.turnId }],
    [{ ...previousInput, turnId: undefined }, peerInput, failed],
    [previousInput, { ...failed, turnId: 'other-turn' }],
    [{ ...previousInput, turnId: undefined, id: 'unrelated-input' }, failed],
    [{ ...previousInput, turnId: undefined }, failed],
    [{ ...previousInput, turnId: undefined }, answered, failed],
    [previousInput, { ...failed, turnId: 'turn-4', taskId: 'different' }],
  ]) {
    for (const draft of [undefined, previousInput]) {
      expect(await f.result.current.retryFailedMessage(failed.id, messages, draft, mode, { onError })).toBe(false)
    }
  }
  expect(onError).toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
  expect(f.lifecycleStore.sendRequested).not.toHaveBeenCalled()
})

test.each(['snapshot', 'current'] as const)('a normal failure after interleaved peer input uses only its server recovery identity (%s)', async mode => {
  const f = fixture('local')
  f.state.currentRuntimeTask = address
  f.send.mockResolvedValue({ accepted: true, taskId: address.taskId, turnId: 'turn-4' })
  const messages = [previousInput, peerInput, { ...failed, turnId: 'turn-4', subtaskId: 'thread:history:16' }]
  expect(await f.result.current.retryFailedMessage(failed.id, messages, previousInput, mode, { onError: vi.fn() })).toBe(true)
  expect(f.send).toHaveBeenCalledOnce()
  const sent = f.send.mock.calls[0][0]
  expect(sent).toMatchObject({ retryFromTurnId: 'turn-4', retryFromAttemptId: 'turn-4', message: '' })
  for (const field of ['resubmit', 'clientMessageId', 'attachments', 'attachmentIds']) expect(sent).not.toHaveProperty(field)
})

test.each(['rejected', 'throw'] as const)('routes a %s edit to the explicitly selected error owner', async failure => {
  const f = fixture()
  const message = 'Provider rejected the edited message'
  f.rollback.mockImplementation(async () => {
    if (failure === 'throw') throw new Error(message)
    return { accepted: false, error: message }
  })
  const request = { address, message: 'edited', messageId: 'user' }
  const onError = vi.fn()
  await act(async () => {
    expect(await f.result.current.editLastUserMessage(request, { onError })).toBe(false)
  })
  expect(onError).toHaveBeenCalledExactlyOnceWith(message)
  expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
  await act(async () => {
    expect(await f.result.current.editLastUserMessage(request, {
      onError: error => f.dispatch({ type: 'error_set', error }),
    })).toBe(false)
  })
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'error_set', error: message })
})

test('a global caller must explicitly select its global error handler', async () => {
  const f = fixture()
  await act(async () => {
    expect(await f.result.current.retryFailedMessage(failed.id, [], undefined, 'snapshot', {
      onError: error => f.dispatch({ type: 'error_set', error }),
    })).toBe(false)
  })
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: 'error_set', error: i18n.t('workbench.runtime_retry_failure_missing'),
  })
})

test.each(['send', 'temporary', 'project'] as const)(
  'an unavailable model reports to the caller when starting a %s task',
  async action => {
    const f = fixture()
    f.modelSelection.isSelectedModelUnavailable.mockReturnValue(true)
    const onError = vi.fn()
    const actions = {
      send: () => f.result.current.sendCurrentInput('message', { onError }),
      temporary: () => f.result.current.createTemporaryRuntimeTask('message', { onError }),
      project: () => f.result.current.createProjectRuntimeTask('message', {
        project: { id: 1 } as Parameters<typeof f.result.current.createProjectRuntimeTask>[1]['project'],
        onError,
      }),
    }
    await act(async () => { expect(await actions[action]()).toBe(false) })
    expect(onError).toHaveBeenCalledExactlyOnceWith(i18n.t('workbench.model_disabled_unavailable'))
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
  }
)

test.each(['rejected', 'throw'] as const)('a %s wait-shortening action reports its failure to the pane', async failure => {
  const f = fixture()
  f.state.currentRuntimeTask = address
  const message = 'Unable to shorten the current wait'
  f.shorten.mockImplementation(async () => {
    if (failure === 'throw') throw new Error(message)
    return { accepted: false, error: message }
  })
  const onError = vi.fn()
  await act(async () => { await f.result.current.shortenCurrentWait({ onError }) })
  expect(onError).toHaveBeenCalledExactlyOnceWith(message)
  expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
})

test('pausing the current task reports rejection to the explicitly selected owner', async () => {
  const f = fixture()
  f.state.currentRuntimeTask = address
  const message = 'Unable to pause the current task'
  f.cancel.mockResolvedValue({ accepted: false, error: message })
  const onError = vi.fn()
  await act(async () => { await f.result.current.pauseCurrentResponse({ onError }) })
  expect(onError).toHaveBeenCalledExactlyOnceWith(message)
  expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
})

test('a guidance transport failure reports to the pane and retains its failed result', async () => {
  const f = fixture()
  const message = 'Guidance transport lost'
  f.guide.mockRejectedValue(new Error(message))
  const onError = vi.fn()
  await act(async () => {
    expect(await f.result.current.sendRuntimePaneGuidance({
      address, message: 'guidance', clientGuidanceId: 'guidance-id',
    }, { onError })).toEqual({ sent: false, error: message })
  })
  expect(onError).toHaveBeenCalledExactlyOnceWith(message)
  expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
})

test.each(['send', 'answer', 'edit', 'ignore', 'stop', 'shorten'] as const)(
  'a failed %s action reports to the owning conversation through the messaging service',
  async action => {
    const f = fixture()
    f.state.currentRuntimeTask = address
    const error = 'Runtime rejected this conversation action'
    for (const rpc of [f.send, f.rollback, f.cancel, f.shorten])
      rpc.mockResolvedValue({ accepted: false, error })
    const setError = vi.fn()
    const user: WorkbenchMessage = {
      id: 'user', role: 'user', content: 'original', createdAt: failed.createdAt,
    }
    const context = {
      ...f.result.current,
      currentRuntimeTask: address,
      accountScopeInvalidatedRef: { current: false },
      queuedMessageSendInFlightIdsRef: { current: new Set() },
      setQueuedMessages: vi.fn(),
      setMessages: vi.fn(),
      projectChat: { models: [], selectedModelOptions: {} },
      setError,
      dispatchMessages: vi.fn(),
      messagesRef: { current: [user, failed] },
      lastSubmittedRetryMessageRef: { current: null },
      paneStatus: { isBusy: false },
      queuedMessages: [],
      goal: null,
      taskGoalStatus: null,
      shortenCurrentWaitAction: f.result.current.shortenCurrentWait,
    } as unknown as Parameters<typeof usePaneSend>[0]
    const pane = renderHook(() => {
      const sending = usePaneSend(context)
      const interactions = usePaneInteractions(sending)
      return usePaneGoal(interactions as unknown as Parameters<typeof usePaneGoal>[0])
    })
    const actions = {
      send: () => pane.result.current.sendRuntimeMessage({
        id: user.id, content: user.content, status: 'queued', createdAt: user.createdAt,
      }),
      answer: () => pane.result.current.sendRequestUserInputResponse({
        requestId: 41, answers: { choice: { answers: ['Continue'] } },
      }),
      edit: () => pane.result.current.editLastUserMessageInPane(user, 'edited'),
      ignore: () => pane.result.current.ignoreRequestUserInput({
        requestId: 41, questions: [{ id: 'choice', question: 'Continue?', options: [] }],
      }),
      stop: () => pane.result.current.pauseCurrentResponse(),
      shorten: () => pane.result.current.shortenCurrentWait(),
    }
    await act(async () => { await actions[action]() })
    expect(setError).toHaveBeenCalledExactlyOnceWith(error)
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error_set' }))
    if (action === 'edit')
      expect(context.dispatchMessages).toHaveBeenLastCalledWith({ type: 'reset', messages: [user, failed] })
  }
)


test('only an explicit negative acknowledgement permits rejected-delivery handling', async () => {
  const f = fixture()
  const onRejected = vi.fn()
  const onError = vi.fn()
  f.send.mockResolvedValueOnce({ accepted: false, error: 'not accepted' })
  await act(async () => { await f.result.current.sendRuntimePaneMessage({ address, message: 'one', clientMessageId: 'input' }, { onError, onRejected }) })
  expect(onRejected).toHaveBeenCalledTimes(1)
  onRejected.mockClear()
  f.send.mockRejectedValueOnce(new Error('transport receipt lost'))
  await act(async () => { await f.result.current.sendRuntimePaneMessage({ address, message: 'one', clientMessageId: 'input' }, { onError, onRejected }) })
  expect(onRejected).not.toHaveBeenCalled()
})


test.each([
  new RuntimeInputRejectedError('Upload failed before submission'),
  new GatewayRpcError('Invalid image', -32602, undefined, 'runtime-session', 'remote'),
])('guidance explicitly rejected before execution is retryable', async error => {
  const f = fixture()
  f.guide.mockRejectedValue(error)
  const result = await f.result.current.sendRuntimePaneGuidance({ address, message: '', clientGuidanceId: 'image-guidance' }, { onError: vi.fn() })
  expect(result).toMatchObject({ sent: false, rejected: true })
})

test('a transport timeout remains unknown even with an HTTP-like error code', async () => {
  const f = fixture()
  f.guide.mockRejectedValue(new GatewayRpcError('Timed out', 504, undefined, 'runtime-session', 'timeout'))
  const result = await f.result.current.sendRuntimePaneGuidance({ address, message: 'input', clientGuidanceId: 'timeout-guidance' }, { onError: vi.fn() })
  expect(result.sent).toBe(false)
  expect(result.rejected).not.toBe(true)
})


test.each([-32603, -32034])('remote outcome code %s is not proof that admission failed', async code => {
  const f = fixture()
  f.guide.mockRejectedValue(new GatewayRpcError('Unknown server outcome', code, undefined, 'runtime-session', 'remote'))
  const result = await f.result.current.sendRuntimePaneGuidance({ address, message: 'input', clientGuidanceId: 'unknown-remote' }, { onError: vi.fn() })
  expect(result.rejected).not.toBe(true)
})

test('a workspace conflict refuses input, interruption and guidance until the original transcript is verified', async () => {
  const { taskIndexConflict, resolveTaskIndexConflict } = await import('./runtimeTaskConflict')
  const f = fixture()
  const onRejected = vi.fn(), onError = vi.fn(), onChannelBusy = vi.fn()
  const options = { onRejected, onError, onChannelBusy }
  const request = { address, message: 'draft', clientMessageId: 'input' }
  f.send.mockRejectedValueOnce(new Error('ORIGINAL_TASK_INDEX_AMBIGUOUS'))
  expect(await f.result.current.sendRuntimePaneMessage(request, options)).toBe(false)
  const denial = taskIndexConflict(f.lifecycleStore, address)
  expect(denial).toBeTruthy()
  expect(onError).toHaveBeenCalledWith(i18n.t('chat:peerMessages.ambiguousSession'))
  expect(onRejected).toHaveBeenCalledTimes(1)
  expect(onChannelBusy).not.toHaveBeenCalled()
  expect(await f.result.current.sendRuntimePaneMessage(request, options)).toBe(false)
  expect(await f.result.current.interruptAndSendRuntimePaneMessage(request, options)).toBe(false)
  expect(await f.result.current.sendRuntimePaneGuidance({ address, message: 'next', clientGuidanceId: 'g' }, options))
    .toMatchObject({ sent: false, rejected: true })
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(f.guide).not.toHaveBeenCalled()
  expect(f.lifecycleStore.sendRequested).toHaveBeenCalledOnce()
  expect(f.lifecycleStore.sendRejected).toHaveBeenCalledOnce()
  expect(taskIndexConflict(f.lifecycleStore, { ...address, deviceId: 'peer' })).toBeUndefined()
  expect(taskIndexConflict(f.lifecycleStore, { ...address, taskId: 'another' })).toBeUndefined()
  expect(taskIndexConflict(f.lifecycleStore, { ...address, workspacePath: '/another' })).toBe(denial)
  resolveTaskIndexConflict(f.lifecycleStore, address, denial!)
  expect(f.send).toHaveBeenCalledTimes(1)
  f.send.mockResolvedValue({ accepted: true })
  expect(await f.result.current.sendRuntimePaneMessage(request, options)).toBe(true)
  expect(f.send).toHaveBeenCalledTimes(2)
})

test('a failed workspace lookup blocks new input without treating outstanding delivery as rejected', async () => {
  const { taskIndexConflict, recordTaskIndexReadFailure, isTaskIndexConflict } = await import('./runtimeTaskConflict')
  const f = fixture()
  const unavailable = new GatewayRpcError('THREAD_WORKSPACE_LOOKUP_UNAVAILABLE', -32057)
  expect(isTaskIndexConflict(unavailable)).toBe(false)
  recordTaskIndexReadFailure(f.lifecycleStore, address, unavailable)
  expect(taskIndexConflict(f.lifecycleStore, address)?.reason).toBe('unverified')
  const options = { onError: vi.fn(), onRejected: vi.fn() }
  const request = { address, message: 'draft', clientMessageId: 'pending-lookup' }
  expect(await f.result.current.sendRuntimePaneMessage(request, options)).toBe(false)
  expect(await f.result.current.interruptAndSendRuntimePaneMessage(request, options)).toBe(false)
  expect(await f.result.current.sendRuntimePaneGuidance({ address, message: 'guide', clientGuidanceId: 'guide' }, options))
    .toMatchObject({ sent: false, rejected: true, error: i18n.t('chat:peerMessages.unverifiedSession') })
  expect(f.send).not.toHaveBeenCalled()
  expect(f.guide).not.toHaveBeenCalled()
  expect(f.lifecycleStore.sendRequested).not.toHaveBeenCalled()
  expect(f.lifecycleStore.sendRejected).not.toHaveBeenCalled()
  recordTaskIndexReadFailure(f.lifecycleStore, address, 'ORIGINAL_TASK_INDEX_AMBIGUOUS')
  recordTaskIndexReadFailure(f.lifecycleStore, address, unavailable)
  expect(taskIndexConflict(f.lifecycleStore, address)?.reason).toBe('ambiguous')
})

test('an unrelated message containing the conflict identifier is still an ordinary failure', async () => {
  const f = fixture()
  f.send.mockRejectedValueOnce(new Error('timeout ORIGINAL_TASK_INDEX_AMBIGUOUS'))
  const options = { onRejected: vi.fn(), onError: vi.fn() }
  const request = { address, message: 'draft' }
  expect(await f.result.current.sendRuntimePaneMessage(request, options)).toBe(false)
  expect(options.onRejected).not.toHaveBeenCalled()
  f.send.mockResolvedValueOnce({ accepted: true })
  expect(await f.result.current.sendRuntimePaneMessage(request, options)).toBe(true)
})
