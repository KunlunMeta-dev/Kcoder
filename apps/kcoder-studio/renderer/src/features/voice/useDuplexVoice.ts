import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { isActiveToolCallStatus } from '@wegent/chat-core'
import type { WorkbenchMessage } from '@/types/workbench'
import { captureDuplex, encodeWav } from './duplexAudio'
import { transcribeVoice, voiceError, type VoiceError } from './voiceService'
import { stopVoicePlayback, useVoiceOutput } from './useVoiceOutput'

export interface VoiceConversation {
  messages: readonly WorkbenchMessage[]
  busy: boolean
  submitting: boolean
  canSend: boolean
  send: (text: string, bindVoiceInput: (clientMessageId: string) => boolean) => void
  interrupt?: () => void | Promise<void>
}

interface Options {
  scope: string
  enabled: boolean
  language?: string
  seconds: number
  conversation?: VoiceConversation
  preserve: (text: string) => void
}

interface Reply {
  userId: string
  observed?: boolean
  assistantId?: string
  spoken: string
}

interface Call {
  controller: AbortController
  reply?: Reply
  speaking: boolean
  pending: number
  recognized: string[]
  segment: number
  requests: Promise<void>
  interruptedUser?: string
  resumeAfterStop?: () => void
  close: () => void
}

let currentCall: Call | undefined
export function stopVoiceConversation() {
  currentCall?.close()
}

export function isVoiceConversationActive() {
  return !!currentCall
}

function lastUser(messages: readonly WorkbenchMessage[]) {
  return messages.findLast(message => message.role === 'user' && !('peerAgent' in message))
}

// Speak only the new assistant turn following this call's own submitted utterance.
// Sentence boundaries keep partial tokens and subsequent renders from replaying audio.
export function replyDelta(reply: Reply, messages: readonly WorkbenchMessage[], busy: boolean) {
  const user = lastUser(messages)
  if (!user || user.id !== reply.userId) return ''
  reply.observed = true
  const message = messages.at(-1)
  if (
    !message ||
    message.role !== 'assistant' ||
    'peerAgent' in message ||
    message.runtimeStatus === 'cancelled' ||
    message.processPresentationId ||
    (message.status !== 'streaming' && message.status !== 'done') ||
    (message.turnId && user.turnId && message.turnId !== user.turnId)
  )
    return ''
  if (
    message.streamSegmentClosed ||
    message.blocks?.some(block => block.type === 'tool' && isActiveToolCallStatus(block.status))
  )
    return ''
  if (reply.assistantId !== message.id) {
    reply.assistantId = message.id
    reply.spoken = ''
  }
  const text = message.content
  if (!text.startsWith(reply.spoken)) return ''
  const rest = text.slice(reply.spoken.length)
  const completed = message.status === 'done' && !busy
  const boundary = completed
    ? rest.length
    : (Array.from(rest.matchAll(/[。！？!\n]|\.(?=\s)/gu)).at(-1)?.index ?? -1) + 1
  if (!boundary) return ''
  const fragment = rest.slice(0, boundary)
  reply.spoken += fragment
  return fragment
    .replace(/https?:\/\/\S+/gu, '')
    .replace(/[*_#`]/gu, '')
    .trim()
}

export function useDuplexVoice(options: Options) {
  const { enabled, scope, seconds, language, conversation } = options
  const [active, setActive] = useState(false)
  const [status, setStatus] = useState<'starting' | 'listening' | 'speaking' | 'transcribing'>(
    'starting'
  )
  const [levels, setLevels] = useState<number[]>([])
  const [caption, setCaption] = useState('')
  const [error, setError] = useState<VoiceError | null>(null)
  const call = useRef<Call | null>(null)
  const latest = useRef(options)
  const output = useVoiceOutput({ enabled: active, ownerKey: scope })
  const { speak, stop } = output

  useLayoutEffect(() => {
    latest.current = options
  })

  const close = useCallback(() => {
    const session = call.current
    if (!session) return
    call.current = null
    if (currentCall === session) currentCall = undefined
    session.controller.abort()
    stop()
    setActive(false)
    setCaption('')
    setLevels([])
  }, [stop])

  useLayoutEffect(() => {
    return close
  }, [close, enabled, scope])

  useLayoutEffect(() => {
    const session = call.current
    if (!session || !conversation) return
    if (!conversation.busy && !conversation.submitting) session.resumeAfterStop?.()
    if (!session.reply) return
    if (session.reply.observed && lastUser(conversation.messages)?.id !== session.reply.userId) {
      close()
      return
    }
    const tail = conversation.messages.at(-1)
    if (session.reply.observed && tail?.role === 'assistant' && tail.peerAgent === undefined &&
      (tail.runtimeStatus === 'cancelled' || tail.status === 'unknown' || tail.status === 'failed')) {
      session.reply = undefined
      stop()
      return
    }
    if (session.speaking) return
    const delta = replyDelta(session.reply, conversation.messages, conversation.busy)
    if (delta) speak(delta, session.reply.userId, true)
  }, [conversation, speak, active, close, stop])

  const start = useCallback(() => {
    const target = latest.current.conversation
    if (!enabled || call.current || !target?.canSend || target.submitting || target.busy) return
    stopVoiceConversation()
    stopVoicePlayback()
    const controller = new AbortController()
    const { signal } = controller
    const session: Call = {
      controller,
      close,
      speaking: false,
      pending: 0,
      recognized: [],
      segment: 0,
      requests: Promise.resolve(),
    }
    currentCall = call.current = session
    setActive(true)
    setError(null)
    setStatus('starting')
    const fail = (reason: VoiceError) => {
      if (signal.aborted) return
      if (session.recognized.length) latest.current.preserve(session.recognized.join(' '))
      close()
      setError(reason)
    }
    const hide = () => {
      if (document.hidden) close()
    }
    document.addEventListener('visibilitychange', hide, { signal })
    window.addEventListener('pagehide', close, { signal })
    let meter = 0

    const waitForStop = () =>
      new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', finish)
          session.resumeAfterStop = undefined
          resolve()
        }
        const timer = setTimeout(finish, 8000)
        signal.addEventListener('abort', finish, { once: true })
        session.resumeAfterStop = finish
      })

    const recognize = (frames: Float32Array[], preview: boolean) => {
      const segment = session.segment
      if (preview && session.pending) return
      if (session.pending >= 3) return fail('busy')
      session.pending++
      session.requests = session.requests.then(async () => {
        try {
          if (signal.aborted || (preview && (segment !== session.segment || !session.speaking)))
            return
          const phrase = await transcribeVoice(encodeWav(frames), language, signal)
          if (signal.aborted) return
          if (preview) {
            if (session.speaking && segment === session.segment)
              setCaption([...session.recognized, phrase].join(' '))
            return
          }
          // Speech can resume while the previous upload is still being recognized.
          // Keep final transcripts in capture order until the speaker pauses again.
          session.recognized.push(phrase)
          if (segment !== session.segment) {
            if (session.recognized.length >= 3) return fail('busy')
            setCaption(session.recognized.join(' '))
            return
          }
          const interrupted = session.interruptedUser
          const previous = latest.current.conversation
          if (interrupted && (previous?.busy || previous?.submitting)) {
            await waitForStop()
            if (signal.aborted || segment !== session.segment) return
          }
          const text = session.recognized.join(' ')
          session.recognized = []
          const target = latest.current.conversation
          const changedTurn = interrupted && target && lastUser(target.messages)?.id !== interrupted
          session.interruptedUser = undefined
          setCaption(text)
          if (
            changedTurn ||
            !target?.canSend ||
            target.submitting ||
            target.busy ||
            /^[/!]/.test(text)
          ) {
            latest.current.preserve(text)
            close()
            return
          }
          // A text match cannot distinguish an identical message from another client.
          target.send(text, clientMessageId => {
            if (signal.aborted || segment !== session.segment || session.reply) return false
            session.reply = { userId: clientMessageId, spoken: '' }
            return true
          })
        } catch (cause) {
          const error = voiceError(cause)
          if (!preview && !signal.aborted && (error !== 'no-speech' || session.recognized.length))
            fail(error)
        } finally {
          session.pending--
          if (!signal.aborted && !session.speaking && !session.pending) setStatus('listening')
        }
      })
    }

    void captureDuplex(
      signal,
      seconds,
      event => {
        if (signal.aborted) return
        if (++meter % 4 === 0) setLevels(previous => [...previous.slice(-19), event.level])
        if (event.kind === 'start') {
          session.segment++
          session.speaking = true
          setCaption(session.recognized.join(' '))
          setStatus('speaking')
          stopVoicePlayback()
          const target = latest.current.conversation
          if (
            session.reply &&
            target?.busy &&
            session.reply.userId &&
            lastUser(target.messages)?.id === session.reply.userId
          ) {
            session.interruptedUser = session.reply.userId
            void Promise.resolve(target.interrupt?.()).catch(() => fail('failed'))
          }
          session.reply = undefined
        } else if (event.kind === 'preview') {
          recognize(event.frames, true)
        } else if (event.kind === 'end') {
          session.speaking = false
          setStatus('transcribing')
          recognize(event.frames, false)
        }
      },
      () => fail('audio-capture')
    )
      .then(() => {
        if (!signal.aborted) setStatus('listening')
      })
      .catch(cause => fail(voiceError(cause)))
  }, [close, enabled, language, seconds])

  return {
    active,
    status,
    levels,
    caption,
    error: error ?? output.error,
    output,
    start,
    close,
    dismiss: () => setError(null),
  }
}
