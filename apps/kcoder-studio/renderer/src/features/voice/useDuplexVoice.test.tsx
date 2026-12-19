import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { replyDelta, useDuplexVoice, type VoiceConversation } from './useDuplexVoice'
import { captureDuplex } from './duplexAudio'
import type { WorkbenchMessage } from '@/types/workbench'

vi.mock('./duplexAudio', () => ({
  captureDuplex: vi.fn(async () => {}),
  encodeWav: () => new Blob(['pcm']),
}))
const playback = vi.hoisted(() => ({ speak: vi.fn(), stop: vi.fn(), status: 'idle' }))
vi.mock('./useVoiceOutput', () => ({
  useVoiceOutput: () => playback,
  stopVoicePlayback: playback.stop,
}))
const recognize = vi.hoisted(() => vi.fn())
vi.mock('./voiceService', () => ({ transcribeVoice: recognize, voiceError: () => 'failed' }))

afterEach(() => {
  cleanup()
  recognize.mockReset()
  vi.clearAllMocks()
})

const user = { id: 'new-user', role: 'user', content: 'Hello', status: 'done' } as WorkbenchMessage
const assistant = {
  id: 'new-answer',
  role: 'assistant',
  content: 'First. Second',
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
  const finish = () => act(() => receive({ kind: 'end', frames: [], level: 0 }))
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
  await waitFor(() => expect(session.send).toHaveBeenCalledExactlyOnceWith('Hello', expect.any(Function)))
  const busy = { ...session, messages: [user, assistant], busy: true }
  hook.rerender({ scope: 'one', conversation: busy })
  expect(playback.speak).toHaveBeenCalledExactlyOnceWith('First.', user.id, true)
  expect(signal.aborted).toBe(false)
  playback.stop.mockClear()
  begin()
  expect(playback.stop).toHaveBeenCalledOnce()
  expect(session.interrupt).toHaveBeenCalledOnce()
  hook.rerender({ scope: 'one', conversation: { ...busy, busy: false } })
  finish()
  await waitFor(() => expect(session.send).toHaveBeenLastCalledWith('Next', expect.any(Function)))
  expect(session.send).toHaveBeenCalledTimes(2)
  expect(playback.speak).toHaveBeenCalledOnce()
  act(() => hook.result.current.close())
  expect(signal.aborted).toBe(true)
})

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
  expect(replyDelta(reply, [user, assistant], true)).toBe('First.')
  expect(replyDelta(reply, [user, assistant], true)).toBe('')
  expect(replyDelta(reply, [user, { ...assistant, status: 'done' }], false)).toBe('Second')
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

it('never speaks or interrupts another submission with the same words', async () => {
  const { hook, session, begin, finish } = setup()
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  const foreign = { ...user, id: 'different-client' }
  hook.rerender({ scope: 'one', conversation: { ...session, busy: true, messages: [foreign, assistant] } })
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
  hook.rerender({ scope: 'one', conversation: { ...session, busy: true, messages: [user, assistant] } })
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
  recognize.mockReturnValueOnce(new Promise<string>(resolve => { complete = resolve }))
    .mockResolvedValueOnce('the second part')
  begin()
  finish()
  await waitFor(() => expect(recognize).toHaveBeenCalledOnce())
  begin()
  await act(async () => complete('the first part'))
  expect(session.send).not.toHaveBeenCalled()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledExactlyOnceWith(
    'the first part the second part', expect.any(Function)
  ))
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

it('cannot bind or play a late submission after the call ends', async () => {
  const { hook, session, begin, finish } = setup()
  let bind!: (id: string) => boolean
  vi.mocked(session.send).mockImplementationOnce((_text, fn) => { bind = fn })
  recognize.mockResolvedValueOnce('Hello')
  begin()
  finish()
  await waitFor(() => expect(session.send).toHaveBeenCalledOnce())
  act(() => hook.result.current.close())
  expect(bind(user.id)).toBe(false)
  hook.rerender({ scope: 'one', conversation: { ...session, messages: [user, assistant] } })
  expect(playback.speak).not.toHaveBeenCalled()
})
