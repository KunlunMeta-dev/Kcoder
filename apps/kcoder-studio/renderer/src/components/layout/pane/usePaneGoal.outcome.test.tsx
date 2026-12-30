import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import '@/i18n'
import { usePaneComposer } from './usePaneComposer'
import { usePaneGoal } from './usePaneGoal'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'

function setup() {
  let draft = 'original objective'
  let error: string | null = null
  const goal = { objective: draft, status: 'active', mode: 'standard' }
  const context = {
    input: draft,
    goal,
    goalDraftActive: true,
    goalDraftMode: 'standard',
    codeCommentContexts: [],
    queuedMessages: [],
    paneStatus: { isBusy: false },
    channelTurnOwned: false,
    currentRuntimeTask: { deviceId: 'goal-target', taskId: 'goal-task', threadId: 'goal-thread' },
    runtimeTaskLoadTargetRef: { current: { identityKey: 'original-owner' } },
    loadRuntimeTranscriptForPane: vi.fn(),
    projectChat: {
      scopeKey: 'first-scope',
      attachments: [],
      resetAttachments: vi.fn(),
      restoreInput: vi.fn((value: string) => { if (!draft.trim()) draft = value }),
    },
    setInput: vi.fn((value: string) => { draft = value; error = null }),
    scopedSetInput: vi.fn((value: string) => { draft = value }),
    setError: vi.fn((value: string | null) => { error = value }),
    canSendWithSelectedModel: () => true,
    getRuntimeModelFields: () => ({}),
    setRuntimeGoal: vi.fn(async () => ({ accepted: true, goal })),
    clearRuntimeGoal: vi.fn(async () => ({ accepted: true })),
    refreshWorkLists: vi.fn(async () => undefined),
    sendRuntimeMessage: vi.fn(async () => true),
    commitThreadGoal: vi.fn(),
    lifecycleStore: { goalStatusReceived: vi.fn(), getTask: vi.fn(() => undefined) },
    setGoalDraftActive: vi.fn(),
    setCodeCommentContexts: vi.fn(),
    setPendingGoalState: vi.fn(),
    setQueuedMessages: vi.fn<(update: (rows: RuntimePaneQueuedMessage[]) => RuntimePaneQueuedMessage[]) => void>(),
    setGoalContinuation: vi.fn(),
    goalRevisionRef: { current: 0 },
  }
  const composer = renderHook(() => usePaneComposer(context as unknown as Parameters<typeof usePaneComposer>[0]))
  const controls = renderHook(() => usePaneGoal(context as unknown as Parameters<typeof usePaneGoal>[0]))
  return { context, composer, controls, draft: () => draft, error: () => error }
}
afterEach(() => vi.restoreAllMocks())

function pendingMention() {
  const f = setup()
  const source = { deviceId: 'source-device', taskId: 'mentioned-task' }
  const reference = createConversationMentionReference('Earlier chat', source)
  f.context.goalDraftActive = false
  f.context.input = reference
  let resolve!: () => void
  let reject!: (error: Error) => void
  f.context.loadRuntimeTranscriptForPane.mockReturnValue(new Promise((done, fail) => {
    resolve = () => done({ messages: [] })
    reject = fail
  }))
  f.composer.rerender()
  const sending = f.composer.result.current.send()
  return { ...f, source, reference, resolve, reject, sending }
}

test('a resolved reference cannot send into a pane that switched tasks and returned', async () => {
  const f = pendingMention()
  const original = f.context.currentRuntimeTask
  f.context.currentRuntimeTask = { ...original, taskId: 'second' }
  f.composer.rerender()
  f.context.currentRuntimeTask = original
  f.composer.rerender()
  await act(async () => { f.resolve(); await f.sending })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
  expect(f.context.projectChat.resetAttachments).not.toHaveBeenCalled()
})

test('a referenced transcript cannot cross account invalidation during load', async () => {
  const f = pendingMention()
  notifyAccountContextChange(f.source.deviceId)
  await act(async () => { f.resolve(); await f.sending })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
})

test('a failed reference load does not set an error on another draft', async () => {
  const f = pendingMention()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  f.context.projectChat.scopeKey = 'next-scope'
  f.composer.rerender()
  await act(async () => { f.reject(new Error('late failure')); await f.sending })
  expect(f.context.setError).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
})

test('editing while a reference loads preserves the newer draft when the original is sent', async () => {
  const f = pendingMention()
  f.context.input = 'the next question'
  f.composer.rerender()
  await act(async () => { f.resolve(); await f.sending })
  expect(f.context.sendRuntimeMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ content: f.reference }), expect.anything()
  )
  expect(f.context.setInput).not.toHaveBeenCalled()
})

test('repeated clicks during a pending conversation lookup submit the draft once', async () => {
  const f = pendingMention()
  const duplicate = f.composer.result.current.send()
  await act(async () => { f.resolve(); await Promise.all([f.sending, duplicate]) })
  expect(f.context.loadRuntimeTranscriptForPane).toHaveBeenCalledOnce()
  expect(f.context.sendRuntimeMessage).toHaveBeenCalledOnce()
})

test('an explicit retry reads a failed reference again and submits once', async () => {
  const f = pendingMention()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  await act(async () => { f.reject(new Error('offline')); await f.sending })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  f.context.loadRuntimeTranscriptForPane.mockResolvedValue({ messages: [] })
  await act(async () => { await f.composer.result.current.send() })
  expect(f.context.loadRuntimeTranscriptForPane).toHaveBeenCalledTimes(2)
  expect(f.context.sendRuntimeMessage).toHaveBeenCalledOnce()
})

test('a pending reference cannot submit after the destination account changes', async () => {
  const f = pendingMention()
  notifyAccountContextChange(f.context.currentRuntimeTask.deviceId)
  await act(async () => { f.resolve(); await f.sending })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
})

test('a pending reference cannot send after its composer unmounts', async () => {
  const f = pendingMention()
  f.composer.unmount()
  await act(async () => { f.resolve(); await f.sending })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
})

test('the first voice input creates a conversation with the same visible message id and can be vetoed', async () => {
  const f = setup()
  const sendCurrentInput = vi.fn<(text: string, options: { clientMessageId: string }) => Promise<null>>()
    .mockResolvedValue(null)
  Object.assign(f.context, { goalDraftActive: false, currentRuntimeTask: null, input: '', sendCurrentInput })
  f.composer.rerender()
  const bind = vi.fn<(id: string, blocked?: string) => boolean>().mockReturnValue(false)
  await act(async () => { await f.composer.result.current.send('voice question', { bindVoiceInput: bind }) })
  expect(sendCurrentInput).not.toHaveBeenCalled()
  expect(bind).toHaveBeenCalledOnce()
  bind.mockReturnValue(true)
  await act(async () => { await f.composer.result.current.send('voice question', { bindVoiceInput: bind }) })
  expect(sendCurrentInput).toHaveBeenCalledOnce()
  const [text, options] = sendCurrentInput.mock.calls[0]
  expect(text).toBe('voice question')
  expect(options.clientMessageId).toBeTruthy()
  expect(bind).toHaveBeenLastCalledWith(options.clientMessageId, undefined)
  expect(f.context.setQueuedMessages).not.toHaveBeenCalled()
})

test('voice playback receives the exact outgoing message id and a closed call can still veto the send', async () => {
  const f = setup()
  f.context.goalDraftActive = false
  f.composer.rerender()
  const bindVoiceInput = vi.fn(() => false)
  await act(async () => { await f.composer.result.current.send('same text', { bindVoiceInput }) })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
  bindVoiceInput.mockReturnValue(true)
  await act(async () => { await f.composer.result.current.send('same text', { bindVoiceInput }) })
  expect(bindVoiceInput).toHaveBeenCalledTimes(2)
  expect(f.context.sendRuntimeMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: bindVoiceInput.mock.calls[1][0] }), expect.anything()
  )
})

test('a voice follow-up cannot enter the ordinary queue when another turn starts before dispatch', async () => {
  const f = setup()
  f.context.goalDraftActive = false
  f.context.paneStatus.isBusy = true
  f.composer.rerender()
  const bindVoiceInput = vi.fn(() => true)
  await act(async () => { await f.composer.result.current.send('voice follow-up', { bindVoiceInput }) })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setQueuedMessages).not.toHaveBeenCalled()
  expect(f.context.setInput).not.toHaveBeenCalled()
  expect(bindVoiceInput).toHaveBeenCalledWith(expect.any(String), 'busy')
})

test('a known connector turn queues ordinary App input and preserves the draft on interrupt shortcuts', async () => {
  const f = setup()
  f.context.goalDraftActive = false
  f.context.channelTurnOwned = true
  f.composer.rerender()
  await act(async () => {
    await f.composer.result.current.send('new input', { interruptWhenBusy: true })
    await f.composer.result.current.send('new input', { guideWhenBusy: true })
  })
  expect(f.context.setQueuedMessages).not.toHaveBeenCalled()
  expect(f.draft()).toBe('original objective')
  await act(async () => { await f.composer.result.current.send('new input') })
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.setQueuedMessages).toHaveBeenCalledOnce()
  expect(f.context.setQueuedMessages.mock.calls[0][0]([])).toMatchObject([{ content: 'new input', status: 'queued' }])
})

test('a rejected goal RPC restores the draft and exposes its local error without sending a turn', async () => {
  const f = setup()
  f.context.setRuntimeGoal.mockRejectedValue(new Error('goal transport lost'))
  await act(async () => { await f.composer.result.current.send() })
  expect(f.draft()).toBe('original objective')
  expect(f.error()).toBe('goal transport lost')
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.context.commitThreadGoal).not.toHaveBeenCalled()
})

test('goal acceptance survives a failed send and restoring the draft does not clear its error', async () => {
  const f = setup()
  f.context.sendRuntimeMessage.mockResolvedValue(false)
  await act(async () => { await f.composer.result.current.send() })
  expect(f.context.commitThreadGoal).toHaveBeenCalledWith(f.context.goal)
  expect(f.draft()).toBe('original objective')
  expect(f.error()).toBeTruthy()
})

test('an explicit goal rejection preserves the draft and leaves no optimistic goal', async () => {
  const f = setup()
  f.context.setRuntimeGoal.mockResolvedValue({ accepted: false, error: 'goal refused' } as never)
  await act(async () => { await f.composer.result.current.send() })
  expect(f.draft()).toBe('original objective')
  expect(f.error()).toBe('goal refused')
  expect(f.context.commitThreadGoal).not.toHaveBeenCalled()
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
})

test('a goal failure cannot overwrite text edited while its RPC is pending', async () => {
  const f = setup()
  let reject!: (error: Error) => void
  f.context.setRuntimeGoal.mockImplementation(() => new Promise((_, fail) => { reject = fail }))
  const sending = f.composer.result.current.send()
  f.context.setInput('new draft')
  await act(async () => { reject(new Error('not saved')); await sending })
  expect(f.draft()).toBe('new draft')
  expect(f.error()).toBe('not saved')
})

test('a settled goal submission cannot send or update a different pane owner', async () => {
  const f = setup()
  let accept!: (response: { accepted: boolean; goal: typeof f.context.goal }) => void
  f.context.setRuntimeGoal.mockImplementation(() => new Promise(resolve => { accept = resolve }))
  const sending = f.composer.result.current.send()
  f.context.runtimeTaskLoadTargetRef.current = { identityKey: 'next-owner' }
  await act(async () => { accept({ accepted: true, goal: f.context.goal }); await sending })
  expect(f.context.commitThreadGoal).not.toHaveBeenCalled()
  expect(f.context.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(f.error()).toBeNull()
  expect(f.draft()).toBe('original objective')
})

test('a refused pause exposes its error in the pane and returns false', async () => {
  const f = setup()
  f.context.setRuntimeGoal.mockResolvedValue({ accepted: false, goal: f.context.goal, error: 'pause refused' } as never)
  await expect(f.controls.result.current.pauseCurrentGoal()).resolves.toBe(false)
  expect(f.error()).toBe('pause refused')
})

test('accepted resume and clear are not undone by an index refresh failure', async () => {
  const f = setup()
  f.context.refreshWorkLists.mockRejectedValue(new Error('index unavailable'))
  await expect(f.controls.result.current.resumeCurrentGoal()).resolves.toBe(true)
  await expect(f.controls.result.current.clearCurrentGoal()).resolves.toBe(true)
  expect(f.context.commitThreadGoal.mock.calls).toEqual([[f.context.goal], [null]])
  expect(f.error()).toBeNull()
})

test('a goal status exception is local to its original owner', async () => {
  const f = setup()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  let reject!: (error: Error) => void
  f.context.setRuntimeGoal.mockImplementation(() => new Promise((_, fail) => { reject = fail }))
  const pause = f.controls.result.current.pauseCurrentGoal()
  f.context.runtimeTaskLoadTargetRef.current = { identityKey: 'next-owner' }
  reject(new Error('old owner failure'))
  await expect(pause).resolves.toBe(false)
  expect(f.error()).toBeNull()
})
