import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  replyDelta,
  useDuplexVoice,
  type BindVoiceInput,
  type VoiceConversation,
} from './useDuplexVoice'
import { captureDuplex } from './duplexAudio'
import { VoiceServiceError } from './voiceService'
import type { WorkbenchMessage } from '@/types/workbench'

vi.mock('./duplexAudio', () => ({
  captureDuplex: vi.fn(async () => {}),
  encodeWav: () => new Blob(['pcm']),
  speechFrameMs: 20,
}))
const playback = vi.hoisted(() => {
  const resume = vi.fn()
  return {
    speak: vi.fn(),
    stop: vi.fn(),
    status: 'idle',
    error: null,
    resume,
    holdPlayback: vi.fn(() => resume),
    hasPlayback: vi.fn(() => true),
  }
})
vi.mock('./useVoiceOutput', () => ({
  useVoiceOutput: () => playback,
  stopVoicePlayback: playback.stop,
}))
const recognize = vi.hoisted(() => vi.fn())
vi.mock('./voiceService', async importOriginal => ({
  ...(await importOriginal<typeof import('./voiceService')>()),
  transcribeVoice: recognize,
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  recognize.mockReset()
  vi.clearAllMocks()
})

const user = { id: 'new-user', role: 'user', content: 'Hello', status: 'done' } as WorkbenchMessage
const firstClip = 'First. ' + 'a'.repeat(56) + '.'
const assistant = {
  id: 'new-answer',
  role: 'assistant',
  content: firstClip + ' Second',
  status: 'streaming',
} as WorkbenchMessage

function setup() {
  const session: VoiceConversation = {
    messages: [],
    busy: false,
    submitting: false,
    canSend: true,
    send: vi.fn((text: string, bind?: (id: string) => boolean) => {
      bind?.(text === 'Hello' ? user.id : 'next-user')
    }),
    interrupt: vi.fn(),
  }
  const preserve = vi.fn()
  const hook = renderHook(
    ({ scope, conversation }) =>
      useDuplexVoice({
        scope,
        enabled: true,
        seconds: 55,
        conversation,
        preserve,
      }),
    { initialProps: { scope: 'one', conversation: session } }
  )
  act(() => hook.result.current.start())
  const [signal, , receive] = vi.mocked(captureDuplex).mock.calls.at(-1)!
  const begin = () => act(() => receive({ kind: 'start', level: 1 }))
  const finish = () =>
    act(() => receive({ kind: 'end', frames: [new Float32Array(320)], level: 0 }))
  return { hook, signal, session, preserve, receive, begin, finish }
}

it('listens during speech, interrupts once, and submits each final utterance once', async () => {
  const { hook, signal, session, begin, finish, receive } = setup()
  recognize
    .mockResolvedValueOnce('partial')
    .mockResolvedValueOnce('Hello')
    .mockResolvedValueOnce('Next')
  begin()
  act(() => receive({ kind: 'preview', frames: [], level: 1 }))
  await waitFor(() => expect(hook.result.current.caption).toBe('partial'))
  expect(session.send).not.toHaveBeenCalled()
  finish()
  await waitFor(() =>
    expect(session.send).toHaveBeenCalledExactlyOnceWith('Hello', expect.any(Function))
  )
  const busy = { ...session, messages: [user, assistant], busy: true }
  hook.rerender({ scope: 'one', conversation: busy })
  expect(playback.speak).toHaveBeenCalledExactlyOnceWith(firstClip, user.id, false)
  expect(signal.aborted).toBe(false)
  playback.stop.mockClear()
  begin()
  expect(playback.holdPlayback).toHaveBeenCalledWith(user.id)
  expect(playback.stop).not.toHaveBeenCalled()
  expect(session.interrupt).not.toHaveBeenCalled()
  finish()
  await waitFor(() => expect(session.interrupt).toHaveBeenCalledOnce())
  expect(playback.stop).toHaveBeenCalledOnce()
  expect(playback.resume).not.toHaveBeenCalled()
  hook.rerender({ scope: 'one', conversation: { ...busy, busy: false } })
  await waitFor(() => expect(session.send).toHaveBeenLastCalledWith('Next', expect.any(Function)))
  expect(session.send).toHaveBeenCalledTimes(2)
  expect(playback.speak).toHaveBeenCalledOnce()
  act(() => hook.result.current.close())
  expect(signal.aborted).toBe(true)
})

it.each(['no-speech', 'asr-no-result', '[coughing]', '（咳嗽声）', '咳咳。', '[noise]', '…'])(
  'recovers the held audio after %s and only stops the reply for an actual question',
  async noise => {
    const { hook, session, begin, finish, preserve } = setup()
    recognize.mockResolvedValueOnce('Hello')
    begin()
    finish()
    await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
    const busy = { ...session, messages: [user, assistant], busy: true }
    hook.rerender({ scope: 'one', conversation: busy })
    const transcript = Promise.withResolvers<string>()
    recognize.mockReturnValueOnce(transcript.promise)
    playback.stop.mockClear()
    begin()
    finish()
    expect(playback.holdPlayback).toHaveBeenCalledWith(user.id)
    expect(session.interrupt).not.toHaveBeenCalled()
    await act(async () => {
      if (noise === 'no-speech' || noise === 'asr-no-result')
        transcript.reject(new VoiceServiceError(noise))
      else transcript.resolve(noise)
    })
    expect(playback.resume).toHaveBeenCalledOnce()
    expect(playback.stop).not.toHaveBeenCalled()
    expect(playback.speak).toHaveBeenCalledOnce()
    expect(session.interrupt).not.toHaveBeenCalled()
    expect(session.send).toHaveBeenCalledOnce()
    expect(preserve).not.toHaveBeenCalled()
    expect(hook.result.current.active).toBe(true)
    recognize.mockResolvedValueOnce('停')
    begin()
    finish()
    await waitFor(() => expect(session.interrupt).toHaveBeenCalledOnce())
    hook.rerender({ scope: 'one', conversation: { ...busy, busy: false } })
    await waitFor(() => expect(session.send).toHaveBeenLastCalledWith('停', expect.any(Function)))
  }
)

it('does not splice an annotated gap into a command or interrupt on a preview', async () => {
  const { hook, session, begin, finish, receive, preserve } = setup()
  recognize
    .mockResolvedValueOnce('Hello')
    .mockResolvedValueOnce('temporary')
    .mockResolvedValueOnce('turn it')
    .mockResolvedValueOnce('[noise]')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  hook.rerender({
    scope: 'one',
    conversation: { ...session, messages: [user, assistant], busy: true },
  })
  begin()
  const frames = [new Float32Array(320)]
  await act(async () => receive({ kind: 'preview', frames, level: 1 }))
  await act(async () => receive({ kind: 'chunk', frames, level: 1 }))
  await act(async () => receive({ kind: 'chunk', frames, level: 1 }))
  await act(async () => finish())
  expect(hook.result.current.caption).toBe('')
  expect(session.interrupt).not.toHaveBeenCalled()
  expect(playback.resume).toHaveBeenCalledOnce()
  expect(session.send).toHaveBeenCalledOnce()
  expect(preserve).not.toHaveBeenCalled()
})

it('keeps words about sounds and ignores a late transcript after switching tasks', async () => {
  const { hook, session, begin, finish } = setup()
  const pending = Promise.withResolvers<string>()
  recognize.mockResolvedValueOnce('为什么会有咳嗽声？').mockReturnValueOnce(pending.promise)
  begin()
  finish()
  await waitFor(() =>
    expect(session.send).toHaveBeenCalledWith('为什么会有咳嗽声？', expect.any(Function))
  )
  const owner = { ...user, id: 'next-user' }
  hook.rerender({
    scope: 'one',
    conversation: { ...session, busy: true, messages: [owner, assistant] },
  })
  begin()
  finish()
  hook.rerender({ scope: 'another-task', conversation: session })
  await act(async () => pending.resolve('Stop'))
  expect(session.interrupt).not.toHaveBeenCalled()
  expect(playback.resume).not.toHaveBeenCalled()
  expect(session.send).toHaveBeenCalledOnce()
})

it('resumes the original answer including content received during a rejected interruption', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello').mockRejectedValueOnce(new VoiceServiceError('no-speech'))
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  hook.rerender({
    scope: 'one',
    conversation: { ...session, busy: true, messages: [user, assistant] },
  })
  begin()
  hook.rerender({
    scope: 'one',
    conversation: { ...session, messages: [user, { ...assistant, status: 'done' }] },
  })
  expect(playback.speak).toHaveBeenCalledOnce()
  finish()
  await waitFor(() => expect(playback.speak).toHaveBeenLastCalledWith('Second', user.id, true))
  expect(playback.speak).toHaveBeenCalledTimes(2)
  expect(playback.resume).toHaveBeenCalledOnce()
  expect(session.interrupt).not.toHaveBeenCalled()
})

it('does not wait for a slow preview or accept its late caption after final transcription', async () => {
  const { hook, session, begin, finish, receive } = setup()
  const preview = Promise.withResolvers<string>()
  recognize.mockReturnValueOnce(preview.promise).mockResolvedValueOnce('confirmed')
  begin()
  act(() => receive({ kind: 'preview', frames: [new Float32Array(320)], level: 1 }))
  await waitFor(() => expect(recognize).toHaveBeenCalledOnce())
  const previewSignal = recognize.mock.calls[0][2] as AbortSignal
  finish()
  expect(previewSignal.aborted).toBe(true)
  await waitFor(() =>
    expect(session.send).toHaveBeenCalledExactlyOnceWith('confirmed', expect.any(Function))
  )
  expect(recognize.mock.calls[1][2].aborted).toBe(false)
  await act(async () => preview.resolve('old caption'))
  expect(hook.result.current.caption).toBe('confirmed')
  expect(session.send).toHaveBeenCalledOnce()
})

it('does not submit individual chunks of one utterance or upload a trailing silence', async () => {
  const { hook, session, begin, receive } = setup()
  begin()
  for (const part of ['one', 'two', 'three', 'four']) {
    recognize.mockResolvedValueOnce(part)
    await act(async () => receive({ kind: 'chunk', frames: [new Float32Array(320)], level: 1 }))
    expect(session.send).not.toHaveBeenCalled()
    expect(hook.result.current.status).toBe('speaking')
  }
  await act(async () => receive({ kind: 'end', frames: [], level: 0 }))
  expect(recognize).toHaveBeenCalledTimes(4)
  expect(session.send).toHaveBeenCalledExactlyOnceWith('one two three four', expect.any(Function))
  expect(hook.result.current.status).toBe('listening')
  expect(session.interrupt).not.toHaveBeenCalled()
})

it('does not interrupt or speak a different turn started by a peer after our reply', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const first = { ...user, turnId: 'voice-1' }
  const peer = { ...user, id: 'peer', peerAgent: null, turnId: 'peer-2' }
  hook.rerender({
    scope: 'one',
    conversation: {
      ...session,
      busy: true,
      messages: [first, peer, { ...assistant, turnId: 'peer-2' }],
    },
  })
  begin()
  expect(session.interrupt).not.toHaveBeenCalled()
  expect(playback.speak).not.toHaveBeenCalled()
})

it('recognizes at most two chunks in parallel and submits once in capture order', async () => {
  const { hook, session, begin, receive } = setup()
  const jobs = Array.from({ length: 5 }, () => Promise.withResolvers<string>())
  for (const job of jobs) recognize.mockReturnValueOnce(job.promise)
  begin()
  for (let i = 0; i < 5; i++) {
    act(() =>
      receive({ kind: i === 4 ? 'end' : 'chunk', frames: [new Float32Array(320)], level: 1 })
    )
  }
  await waitFor(() => expect(recognize).toHaveBeenCalledTimes(2))
  for (let i = 1; i < jobs.length; i++) {
    await act(async () => jobs[i].resolve('part' + i))
    expect(recognize).toHaveBeenCalledTimes(Math.min(i + 2, 5))
    expect(session.send).not.toHaveBeenCalled()
  }
  await act(async () => jobs[0].resolve('part0'))
  expect(session.send).toHaveBeenCalledExactlyOnceWith(
    'part0 part1 part2 part3 part4',
    expect.any(Function)
  )
  expect(hook.result.current.active).toBe(true)
})

it('aborts in-flight chunks and does not start queued uploads after hangup', async () => {
  const { hook, session, begin, receive } = setup()
  const pending = Promise.withResolvers<string>()
  recognize.mockImplementation(() => pending.promise)
  begin()
  for (let i = 0; i < 5; i++) {
    act(() => receive({ kind: 'chunk', frames: [new Float32Array(320)], level: 1 }))
  }
  await waitFor(() => expect(recognize).toHaveBeenCalledTimes(2))
  act(() => hook.result.current.close())
  expect(recognize.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true)
  await act(async () => pending.resolve('late'))
  expect(recognize).toHaveBeenCalledTimes(2)
  expect(session.send).not.toHaveBeenCalled()
})

it.each(['no-speech', 'asr-no-result'] as const)(
  'keeps listening after %s without submitting or retrying',
  async code => {
    const { hook, signal, session, begin, finish, preserve } = setup()
    recognize.mockRejectedValueOnce(new VoiceServiceError(code)).mockResolvedValueOnce('Hello')
    begin()
    finish()
    await waitFor(() => expect(hook.result.current.notice).toBe('unheard'))
    expect(hook.result.current.status).toBe('listening')
    expect(signal.aborted).toBe(false)
    expect(hook.result.current.error).toBeNull()
    expect(recognize).toHaveBeenCalledOnce()
    expect(session.send).not.toHaveBeenCalled()
    expect(preserve).not.toHaveBeenCalled()
    begin()
    expect(hook.result.current.notice).toBeNull()
    finish()
    await waitFor(() =>
      expect(session.send).toHaveBeenCalledExactlyOnceWith('Hello', expect.any(Function))
    )
    expect(hook.result.current.active).toBe(true)
  }
)

it('shows repeated empty provider responses without silently retrying the same audio', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockRejectedValue(new VoiceServiceError('asr-no-result'))
  for (const notice of ['unheard', 'asr-no-result']) {
    begin()
    finish()
    await waitFor(() => expect(hook.result.current.notice).toBe(notice))
  }
  expect(hook.result.current.active).toBe(true)
  expect(recognize).toHaveBeenCalledTimes(2)
  expect(session.send).not.toHaveBeenCalled()
})

it('does not carry an empty-provider warning into a later silent recording', async () => {
  const { hook, begin, finish, session, preserve } = setup()
  for (const code of ['asr-no-result', 'asr-no-result', 'no-speech'] as const) {
    recognize.mockRejectedValueOnce(new VoiceServiceError(code))
    begin()
    await act(async () => finish())
  }
  expect(hook.result.current.notice).toBe('unheard')
  expect(hook.result.current.active).toBe(true)
  expect(preserve).not.toHaveBeenCalled()
  expect(session.send).not.toHaveBeenCalled()
})

it.each(['no-speech', 'asr-no-result'] as const)(
  'discards the whole broken utterance on %s and immediately accepts the next one',
  async code => {
    const { hook, session, receive, begin, finish, preserve } = setup()
    recognize
      .mockResolvedValueOnce('do not send this')
      .mockRejectedValueOnce(new VoiceServiceError(code))
    begin()
    await act(async () => receive({ kind: 'chunk', frames: [new Float32Array(320)], level: 1 }))
    finish()
    await waitFor(() => expect(hook.result.current.notice).toBe('unheard'))
    expect(hook.result.current.caption).toBe('')
    expect(hook.result.current.status).toBe('listening')
    expect(session.send).not.toHaveBeenCalled()
    expect(preserve).not.toHaveBeenCalled()
    recognize.mockResolvedValueOnce('Hello')
    begin()
    finish()
    await waitFor(() =>
      expect(session.send).toHaveBeenCalledExactlyOnceWith('Hello', expect.any(Function))
    )
    expect(hook.result.current.active).toBe(true)
  }
)

it('drops queued and in-flight pieces of an unheard utterance without blocking new speech', async () => {
  const { hook, session, receive, begin, finish, preserve } = setup()
  const stalled = Promise.withResolvers<string>()
  const gap = Promise.withResolvers<string>()
  recognize
    .mockReturnValueOnce(stalled.promise)
    .mockReturnValueOnce(gap.promise)
    .mockResolvedValueOnce('Hello')
  begin()
  for (let i = 0; i < 4; i++)
    act(() => receive({ kind: 'chunk', frames: [new Float32Array(320)], level: 1 }))
  finish()
  await act(async () => gap.reject(new VoiceServiceError('no-speech')))
  expect(recognize.mock.calls[0][2].aborted).toBe(true)
  expect(recognize).toHaveBeenCalledTimes(2)
  begin()
  finish()
  await waitFor(() =>
    expect(session.send).toHaveBeenCalledExactlyOnceWith('Hello', expect.any(Function))
  )
  await act(async () => stalled.resolve('late first part'))
  expect(hook.result.current.caption).toBe('Hello')
  expect(hook.result.current.active).toBe(true)
  expect(preserve).not.toHaveBeenCalled()
  expect(session.send).toHaveBeenCalledOnce()
})

it('ignores a late empty result while the next utterance is being recognized', async () => {
  const { hook, session, begin, finish, preserve } = setup()
  const old = Promise.withResolvers<string>()
  recognize.mockReturnValueOnce(old.promise).mockResolvedValueOnce('Hello')
  begin()
  finish()
  begin()
  finish()
  await act(async () => old.reject(new VoiceServiceError('asr-no-result')))
  await waitFor(() =>
    expect(session.send).toHaveBeenCalledExactlyOnceWith('Hello', expect.any(Function))
  )
  expect(hook.result.current.notice).toBeNull()
  expect(preserve).not.toHaveBeenCalled()
})

it.each(['auth', 'parameters', 'quota', 'asr-failed'] as const)(
  'does not mask a real %s error as noise',
  async code => {
    const { hook, session, begin, finish } = setup()
    recognize.mockRejectedValueOnce(new VoiceServiceError(code))
    begin()
    finish()
    await waitFor(() => expect(hook.result.current.error).toBe(code))
    expect(hook.result.current.active).toBe(false)
    expect(session.send).not.toHaveBeenCalled()
  }
)

it('aborts pending recognition when switching conversation', async () => {
  const { hook, signal, session, begin, finish } = setup()
  let resolve!: (text: string) => void
  recognize.mockReturnValueOnce(
    new Promise<string>(done => {
      resolve = done
    })
  )
  begin()
  finish()
  await waitFor(() => expect(recognize).toHaveBeenCalledOnce())
  hook.rerender({ scope: 'two', conversation: session })
  await act(async () => resolve('old audio'))
  expect(signal.aborted).toBe(true)
  expect(session.send).not.toHaveBeenCalled()
  expect(hook.result.current.active).toBe(false)
})

it('keeps one microphone when the first voice message opens its own task, not an unrelated pane', async () => {
  const { hook, session, begin, finish, signal } = setup()
  const address = {
    deviceId: 'local',
    taskId: 'voice-task',
    threadId: 'thread-a',
    workspacePath: '/demo',
  }
  const create: VoiceConversation = {
    ...session,
    address: null,
    send: (_text, bind, opened) => {
      expect(bind(user.id)).toBe(true)
      opened?.(address)
    },
  }
  hook.rerender({ scope: 'one', conversation: create })
  recognize.mockResolvedValueOnce('Hello')
  begin()
  await act(async () => finish())
  const busy = { ...session, address, messages: [user, assistant], busy: true }
  hook.rerender({ scope: 'task', conversation: busy })
  expect(signal.aborted).toBe(false)
  expect(hook.result.current.active).toBe(true)
  expect(playback.speak).toHaveBeenCalledExactlyOnceWith(firstClip, user.id, false)
  expect(captureDuplex).toHaveBeenCalledOnce()
  hook.rerender({
    scope: 'different',
    conversation: { ...busy, address: { ...address, taskId: 'other' } },
  })
  expect(signal.aborted).toBe(true)
  expect(hook.result.current.active).toBe(false)
})

it('keeps an adopted task through late thread assignment and closes on a different thread', async () => {
  const { hook, session, begin, finish, signal } = setup()
  const provisional = { deviceId: 'local', taskId: 'temp', workspacePath: '/work' }
  const permanent = { ...provisional, taskId: 'permanent' }
  let adopt: ((address: typeof provisional) => void) | undefined
  hook.rerender({
    scope: 'one',
    conversation: {
      ...session,
      address: null,
      send: (_text, bind, opened) => {
        if (!bind(user.id)) return
        adopt = opened
        opened?.(provisional)
      },
    },
  })
  recognize.mockResolvedValueOnce('Hello')
  begin()
  await act(async () => finish())
  const live = { ...session, busy: true, messages: [user] }
  hook.rerender({ scope: 'temp', conversation: { ...live, address: provisional } })
  adopt?.(permanent)
  hook.rerender({ scope: 'assigned', conversation: { ...live, address: permanent } })
  hook.rerender({
    scope: 'thread',
    conversation: {
      ...live,
      address: { ...permanent, threadId: 'thread-1' },
      messages: [user, assistant],
    },
  })
  expect(signal.aborted).toBe(false)
  expect(playback.speak).toHaveBeenCalledExactlyOnceWith(firstClip, user.id, false)
  hook.rerender({
    scope: 'thread-2',
    conversation: {
      ...live,
      address: { ...permanent, threadId: 'thread-2' },
    },
  })
  expect(signal.aborted).toBe(true)
})

it('rejects a different first task even if it has the same text or a matching message id', async () => {
  const { hook, session, begin, finish, signal } = setup()
  hook.rerender({
    scope: 'one',
    conversation: {
      ...session,
      address: null,
      send: (_text, bind, opened) => {
        if (bind(user.id)) opened?.({ deviceId: 'a', taskId: 'shared' })
      },
    },
  })
  recognize.mockResolvedValueOnce('Hello')
  begin()
  await act(async () => finish())
  hook.rerender({
    scope: 'foreign',
    conversation: {
      ...session,
      address: { deviceId: 'b', taskId: 'shared' },
      messages: [user, assistant],
    },
  })
  expect(signal.aborted).toBe(true)
  expect(playback.speak).not.toHaveBeenCalled()
})

it('keeps recognized slash commands in the draft', async () => {
  const { session, begin, finish, preserve } = setup()
  recognize.mockResolvedValueOnce('/clear')
  begin()
  finish()
  await waitFor(() => expect(preserve).toHaveBeenCalledWith('/clear'))
  expect(session.send).not.toHaveBeenCalled()
})

it('does not read existing, foreign, cancelled or repeated messages', () => {
  const reply = { userId: user.id, spoken: '' }
  expect(replyDelta(reply, [{ ...user, id: 'old' }, assistant], false)).toBe('')
  expect(replyDelta(reply, [user, { ...assistant, peerAgent: null }], true)).toBe('')
  expect(replyDelta(reply, [user, { ...assistant, runtimeStatus: 'cancelled' }], true)).toBe('')
  expect(replyDelta(reply, [user, assistant], true)).toBe(firstClip)
  expect(replyDelta(reply, [user, assistant], true)).toBe('')
  expect(replyDelta(reply, [user, { ...assistant, status: 'done' }], false)).toBe('Second')
})

it('keeps queued audio when a streaming answer is replaced by its history row', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const show = (id: string, content: string, busy: boolean) =>
    hook.rerender({
      scope: 'one',
      conversation: {
        ...session,
        busy,
        messages: [user, { ...assistant, id, content, status: busy ? 'streaming' : 'done' }],
      },
    })
  show('live', assistant.content, true)
  show('snapshot', firstClip.slice(0, 30), true)
  show('restored', assistant.content, true)
  show('final', assistant.content, false)
  show('history', assistant.content, false)
  expect(playback.speak.mock.calls).toEqual([
    [firstClip, user.id, false],
    ['Second', user.id, true],
  ])
})

it('does not replay a completed answer after a stale projection or suppress the next turn', () => {
  const answer = { ...assistant, content: '好的。', status: 'done' as const }
  const reply = { userId: user.id, spoken: '' }
  expect(replyDelta(reply, [user, answer], false)).toBe('好的。')
  expect(replyDelta(reply, [user, { ...answer, id: 'other', content: '旧回复' }], false)).toBe('')
  expect(replyDelta(reply, [user, { ...answer, id: 'restored' }], false)).toBe('')
  const next = { ...user, id: 'next' }
  expect(replyDelta({ userId: next.id, spoken: '' }, [next, answer], false)).toBe('好的。')
})

it('keeps a distinct final row after a tool and ignores a shortened history snapshot', () => {
  const reply = { userId: user.id, spoken: '' }
  expect(replyDelta(reply, [user, assistant], true)).toBe(firstClip)
  const shorter = { ...assistant, id: 'snapshot', status: 'done' as const, content: 'First.' }
  expect(replyDelta(reply, [user, shorter], false)).toBe('')
  const final = { ...shorter, id: 'final', content: 'The result is ready.' }
  expect(replyDelta(reply, [user, assistant, final], false)).toBe(final.content)
  expect(replyDelta(reply, [user, assistant, final], false)).toBe('')
})

it('buffers short sentences for the first and following clips, then flushes the tail only once', () => {
  const reply = { userId: user.id, spoken: '' }
  const read = (content: string, done = false) =>
    replyDelta(reply, [user, { ...assistant, content, status: done ? 'done' : 'streaming' }], !done)
  const first = '短句。'.repeat(21)
  const second = '下句。'.repeat(33)
  expect(read('短句。')).toBe('')
  expect(read(first)).toBe('')
  expect(read(first + '下句。')).toBe(first)
  expect(read(first + second)).toBe('')
  expect(read(first + second + '结束。')).toBe(second)
  expect(read(first + second + '结束。', true)).toBe('结束。')
  expect(read(first + second + '结束。', true)).toBe('')
})

it('holds an interruption until the interrupted turn actually settles', async () => {
  const { hook, session, begin, finish, preserve } = setup()
  recognize.mockResolvedValueOnce('Hello').mockResolvedValueOnce('Next')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const busy = { ...session, messages: [user, assistant], busy: true }
  hook.rerender({ scope: 'one', conversation: busy })
  begin()
  finish()
  await waitFor(() => expect(recognize).toHaveBeenCalledTimes(2))
  expect(session.send).toHaveBeenCalledOnce()
  expect(preserve).not.toHaveBeenCalled()
  hook.rerender({ scope: 'one', conversation: { ...busy, busy: false } })
  await waitFor(() => expect(session.send).toHaveBeenLastCalledWith('Next', expect.any(Function)))
  expect(session.interrupt).toHaveBeenCalledOnce()
})

it('keeps the new transcript as a draft if an interrupt fails while the old turn is busy', async () => {
  const { hook, session, begin, finish, preserve } = setup()
  session.interrupt = vi.fn(async () => {
    throw new Error('interrupt refused')
  })
  recognize.mockResolvedValueOnce('Hello').mockResolvedValueOnce('New question')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  hook.rerender({
    scope: 'one',
    conversation: { ...session, busy: true, messages: [user, assistant] },
  })
  begin()
  await act(async () => {})
  expect(hook.result.current.status).toBe('speaking')
  finish()
  await waitFor(() => expect(preserve).toHaveBeenCalledExactlyOnceWith('New question'))
  expect(hook.result.current.error).toBe('interrupt-unconfirmed')
  expect(hook.result.current.active).toBe(false)
  expect(session.send).toHaveBeenCalledOnce()
})

it('preserves the new question without a queued send when interruption never settles', async () => {
  const { hook, session, begin, finish, preserve } = setup()
  recognize.mockResolvedValueOnce('Hello').mockResolvedValueOnce('New question')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  hook.rerender({
    scope: 'one',
    conversation: { ...session, busy: true, messages: [user, assistant] },
  })
  vi.useFakeTimers()
  begin()
  finish()
  await act(async () => vi.advanceTimersByTimeAsync(7999))
  expect(preserve).not.toHaveBeenCalled()
  expect(session.send).toHaveBeenCalledOnce()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(preserve).toHaveBeenCalledExactlyOnceWith('New question')
  expect(hook.result.current.error).toBe('interrupt-unconfirmed')
  expect(session.send).toHaveBeenCalledOnce()
  expect(session.interrupt).toHaveBeenCalledOnce()
})

it('ignores a late interrupt rejection after an idle transition and a new submission', async () => {
  const { hook, session, begin, finish } = setup()
  const interrupt = Promise.withResolvers<void>()
  session.interrupt = vi.fn(() => interrupt.promise)
  recognize.mockResolvedValueOnce('Hello').mockResolvedValueOnce('Next')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const busy = { ...session, busy: true, messages: [user, assistant] }
  hook.rerender({ scope: 'one', conversation: busy })
  begin()
  finish()
  await waitFor(() => expect(session.interrupt).toHaveBeenCalledOnce())
  hook.rerender({ scope: 'one', conversation: { ...busy, busy: false } })
  await waitFor(() => expect(session.send).toHaveBeenCalledTimes(2))
  await act(async () => interrupt.reject(new Error('late failure')))
  expect(hook.result.current.active).toBe(true)
  expect(hook.result.current.error).toBeNull()
})

it('stops playback without interrupting unrelated work after a complete answer', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const idle = { ...session, messages: [user, { ...assistant, status: 'done' as const }] }
  hook.rerender({ scope: 'one', conversation: idle })
  hook.rerender({ scope: 'one', conversation: { ...idle, busy: true } })
  playback.stop.mockClear()
  begin()
  expect(playback.holdPlayback).toHaveBeenCalledWith(user.id)
  recognize.mockResolvedValueOnce('Next')
  finish()
  await waitFor(() => expect(playback.stop).toHaveBeenCalled())
  expect(session.interrupt).not.toHaveBeenCalled()
})

it('never speaks or interrupts another submission with the same words', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const foreign = { ...user, id: 'different-client' }
  hook.rerender({
    scope: 'one',
    conversation: { ...session, busy: true, messages: [foreign, assistant] },
  })
  expect(playback.speak).not.toHaveBeenCalled()
  begin()
  expect(session.interrupt).not.toHaveBeenCalled()
})

it('stops audio already playing when its reply is cancelled elsewhere', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  hook.rerender({
    scope: 'one',
    conversation: { ...session, busy: true, messages: [user, assistant] },
  })
  expect(playback.speak).toHaveBeenCalledOnce()
  playback.stop.mockClear()
  const cancelled = { ...assistant, status: 'done' as const, runtimeStatus: 'cancelled' as const }
  hook.rerender({ scope: 'one', conversation: { ...session, messages: [user, cancelled] } })
  expect(playback.stop).toHaveBeenCalledOnce()
  expect(hook.result.current.active).toBe(true)
})

it('never queues a voice message into a busy or edited composer', async () => {
  const { hook, session, begin, finish, preserve } = setup()
  recognize.mockResolvedValueOnce('keep this')
  begin()
  hook.rerender({ scope: 'one', conversation: { ...session, canSend: false } })
  finish()
  await waitFor(() => expect(preserve).toHaveBeenCalledWith('keep this'))
  expect(session.send).not.toHaveBeenCalled()
  expect(hook.result.current.active).toBe(false)
})

it('keeps both phrases in order when the next phrase starts before the first recognition completes', async () => {
  const { session, begin, finish } = setup()
  let complete!: (text: string) => void
  recognize
    .mockReturnValueOnce(
      new Promise<string>(resolve => {
        complete = resolve
      })
    )
    .mockResolvedValueOnce('the second part')
  begin()
  finish()
  await waitFor(() => expect(recognize).toHaveBeenCalledOnce())
  begin()
  await act(async () => complete('the first part'))
  expect(session.send).not.toHaveBeenCalled()
  finish()
  await waitFor(() =>
    expect(session.send).toHaveBeenCalledExactlyOnceWith(
      'the first part the second part',
      expect.any(Function)
    )
  )
})

it('preserves confirmed speech in the draft if the next segment fails', async () => {
  const { session, begin, finish, preserve } = setup()
  recognize.mockResolvedValueOnce('already recognized').mockRejectedValueOnce(new Error('offline'))
  begin()
  finish()
  begin()
  finish()
  await waitFor(() => expect(preserve).toHaveBeenCalledExactlyOnceWith('already recognized'))
  expect(session.send).not.toHaveBeenCalled()
})

it.each(['busy', 'draft-changed'] as const)(
  'preserves a late %s submission instead of queuing it',
  async reason => {
    const { hook, session, begin, finish, preserve } = setup()
    let bind!: BindVoiceInput
    vi.mocked(session.send).mockImplementationOnce((_text, fn) => {
      bind = fn
    })
    recognize.mockResolvedValueOnce('Hello')
    begin()
    finish()
    await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
    act(() => {
      expect(bind(user.id, reason)).toBe(false)
    })
    expect(preserve).toHaveBeenCalledExactlyOnceWith('Hello')
    expect(hook.result.current.active).toBe(false)
    expect(hook.result.current.error).toBe('send-blocked')
  }
)

it('cannot bind or play a late submission after the call ends', async () => {
  const { hook, session, begin, finish } = setup()
  let bind!: (id: string) => boolean
  vi.mocked(session.send).mockImplementationOnce((_text, fn) => {
    bind = fn
  })
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  act(() => hook.result.current.close())
  expect(bind(user.id)).toBe(false)
  hook.rerender({ scope: 'one', conversation: { ...session, messages: [user, assistant] } })
  expect(playback.speak).not.toHaveBeenCalled()
})

it('does not queue a middle clip twice when a cumulative reply splits across rows', () => {
  const reply = { userId: user.id, spoken: '' }
  const a = '甲'.repeat(64)
  const b = '乙'.repeat(100)
  const c = '丙'.repeat(100)
  const live = { ...assistant, content: a + b }
  const first = { ...live, content: a, status: 'done' as const }
  const second = { ...assistant, id: 'second', content: b }
  expect(replyDelta(reply, [user, live], true)).toBe(a + b)
  expect(replyDelta(reply, [user, first, second], true)).toBe('')
  expect(replyDelta(reply, [user, first, { ...second, content: b + c }], true)).toBe(c)
  expect(
    replyDelta(reply, [user, { ...live, content: a + b + c + '完成', status: 'done' }], false)
  ).toBe('完成')
})

it('keeps intentional repeated words in distinct positions of a reply', () => {
  const reply = { userId: user.id, spoken: '' }
  const text = '重复'.repeat(132)
  expect(replyDelta(reply, [user, { ...assistant, content: text }], true)).toBe(text)
})
