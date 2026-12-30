import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { isActiveToolCallStatus } from '@wegent/chat-core'
import { runtimeThreadId } from '@/lib/runtime-thread-id'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { captureDuplex, encodeWav, speechFrameMs } from './duplexAudio'
import { streamingSpeechLead } from './speechSegments'
import { transcribeVoice, voiceError, type VoiceError } from './voiceService'
import { stopVoicePlayback, useVoiceOutput } from './useVoiceOutput'

export type BindVoiceInput = (
  clientMessageId: string,
  blocked?: 'busy' | 'draft-changed'
) => boolean

export interface VoiceConversation {
  address?: RuntimeTaskAddress | null
  messages: readonly WorkbenchMessage[]
  busy: boolean
  submitting: boolean
  canSend: boolean
  send: (
    text: string,
    bindVoiceInput: BindVoiceInput,
    onRuntimeTaskCreated?: (address: RuntimeTaskAddress) => void
  ) => void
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
  beforeRow?: string
  settled?: boolean
  spoken: string
}

type RecognitionNotice = 'unheard' | 'asr-no-result'

interface Call {
  scope: string
  destination?: RuntimeTaskAddress
  awaitingThread?: RuntimeTaskAddress
  controller: AbortController
  reply?: Reply
  releasePlayback?: () => void
  speaking: boolean
  pending: number
  recognized: string[]
  segment: number
  requests: Promise<void>
  interruption?: { userId: string; failed: boolean }
  resumeAfterStop?: () => void
  close: () => void
}

let currentCall: Call | undefined

// Bound retained audio by duration, not by the provider's chunk length. This
// keeps the original memory budget of three maximum-length recordings.
const maxPendingAudioMs = 3 * 55_000

// Providers may return sound annotations as successful transcripts. Only
// discard a standalone event, never words in a question about that sound.
function speechText(text: string) {
  const value = text.trim()
  if (!/[\p{L}\p{N}]/u.test(value)) return false
  if (/^(?:咳[，、。！!\s]*){2,}$/u.test(value)) return false
  return !/^[[(（【<]\s*(?:cough(?:s|ing)?|throat clearing|background noise|noise|breathing|silence|咳嗽声?|清嗓声?|噪[音声]|杂音|呼吸声|静音)\s*[\])）】>][.。!！]?$/iu.test(
    value
  )
}

function createTranscriber(signal: AbortSignal, language?: string) {
  const waiting: Array<() => void> = []
  let running = 0
  return async (frames: Float32Array[], utterance: AbortController) => {
    if (running >= 2) {
      await new Promise<void>(resolve => waiting.push(resolve))
    } else running++
    const job = AbortSignal.any([signal, utterance.signal])
    let release: (() => void) | undefined
    try {
      if (job.aborted) return
      // A later chunk can fail before the head finishes. Release all slots
      // for this utterance even if a provider ignores the aborted request.
      const cancelled = new Promise<undefined>(resolve => {
        release = () => resolve(undefined)
        job.addEventListener('abort', release, { once: true })
      })
      const text = await Promise.race([
        transcribeVoice(encodeWav(frames), language, job),
        cancelled,
      ])
      if (text !== undefined) {
        if (speechText(text)) return { text }
        // An annotated gap must not join fragments into a different command.
        utterance.abort('no-speech')
      }
    } catch (error) {
      if (job.aborted) return
      const reason = voiceError(error)
      if (reason === 'no-speech' || reason === 'asr-no-result') {
        utterance.abort(reason)
        return
      }
      return { error }
    } finally {
      if (release) job.removeEventListener('abort', release)
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

export function stopVoiceConversation() {
  currentCall?.close()
}

export function isVoiceConversationActive() {
  return !!currentCall
}

function ownsTurn(messages: readonly WorkbenchMessage[], userId: string) {
  const user = messages.findLast(message => message.role === 'user' || 'peerAgent' in message)
  if (!user || 'peerAgent' in user || user.id !== userId) return false
  const tail = messages.at(-1)
  return !user.turnId || !tail?.turnId || user.turnId === tail.turnId
}

function spokenText(content: string) {
  return content
    .replace(/https?:\/\/\S+/gu, '')
    .replace(/[*_#`]/gu, '')
    .trimStart()
}

// Speak only the new assistant turn following this call's own submitted utterance.
// Accumulate short sentences so chunk arrival times do not determine clip lengths.
export function replyDelta(reply: Reply, messages: readonly WorkbenchMessage[], busy: boolean) {
  if (reply.settled || !ownsTurn(messages, reply.userId)) return ''
  reply.observed = true
  const message = messages.at(-1)
  if (
    !message ||
    message.role !== 'assistant' ||
    'peerAgent' in message ||
    message.runtimeStatus === 'cancelled' ||
    message.runtimeStatus === 'failed' ||
    message.runtimeStatus === 'unknown' ||
    message.error ||
    message.contentTruncated ||
    message.processPresentationId ||
    (message.status !== 'streaming' && message.status !== 'done')
  )
    return ''
  if (
    message.streamSegmentClosed ||
    message.latestModelActivity === 'thinking' ||
    message.blocks?.some(block => block.type === 'tool' && isActiveToolCallStatus(block.status))
  )
    return ''
  const text = spokenText(message.content)
  const completed = message.status === 'done' && !busy

  // The live row can contain A+B while history exposes A and B separately.
  // Carry the queued part of B only when the previous row proves the split.
  // Equal text at different offsets in the same answer must still be read.
  let prefix = reply.spoken.trimEnd()
  let before = reply.beforeRow ?? ''
  if (before && text.startsWith(before + prefix)) {
    prefix = before + prefix
    before = ''
  } else if (!text.startsWith(prefix)) {
    if (prefix.startsWith(text) || reply.assistantId === message.id) return ''
    const previous = messages.findLast(
      row => row.role === 'assistant' && row.id === reply.assistantId
    )
    if (!previous || previous.contentTruncated) return ''
    const retained = spokenText(previous.content).trimEnd()
    const remainder =
      retained && prefix.startsWith(retained) ? prefix.slice(retained.length).trimStart() : ''
    if (remainder && remainder.startsWith(text) && text !== remainder) return ''
    if (remainder && text.startsWith(remainder)) {
      before += prefix.slice(0, prefix.length - remainder.length)
      prefix = remainder
    } else {
      // A separate segment after a tool starts its own text.
      before = ''
      prefix = ''
    }
  }
  reply.beforeRow = before
  reply.spoken = prefix
  if (completed) reply.settled = true
  reply.assistantId = message.id
  const rest = text.slice(reply.spoken.length)
  let pending = completed ? '' : rest.trimStart()
  let continuation = Boolean(reply.spoken)
  while (pending) {
    const ready = streamingSpeechLead(pending, continuation)
    if (!ready) break
    pending = pending.slice(ready.length).trimStart()
    continuation = true
  }
  const fragment = rest.slice(0, rest.length - pending.length)
  reply.spoken += fragment
  return fragment.trim()
}

export function useDuplexVoice(options: Options) {
  const { enabled, scope, seconds, language, conversation } = options
  const [callScope, setCallScope] = useState<string | null>(null)
  const active = callScope !== null
  const [status, setStatus] = useState<'starting' | 'listening' | 'speaking' | 'transcribing'>(
    'starting'
  )
  const [levels, setLevels] = useState<number[]>([])
  const [caption, setCaption] = useState('')
  const [notice, setNotice] = useState<RecognitionNotice | null>(null)
  const [failure, setFailure] = useState<{ scope: string; reason: VoiceError } | null>(null)
  if (failure && failure.scope !== scope) setFailure(null)
  const call = useRef<Call | null>(null)
  const latest = useRef(options)
  // Resolution of a provisional task must not cancel the first playing clip.
  const output = useVoiceOutput({ enabled: active, ownerKey: callScope ?? scope })
  const { speak, stop, holdPlayback, hasPlayback } = output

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
    setCallScope(null)
    setCaption('')
    setNotice(null)
    setLevels([])
  }, [stop])

  useLayoutEffect(() => close, [close])

  useLayoutEffect(() => {
    const session = call.current
    if (!session) return
    if (!enabled || !conversation) return close()
    if (session.scope === scope) return
    // Only an explicit creation callback from this call can move a live mic
    // from the blank pane to the task. Neither text nor the active tab is proof.
    const task = conversation.address
    const thread = runtimeThreadId(task)
    // The permanent task can be projected before its thread ID arrives.
    // Allow this single enrichment only on the task created by this call.
    const expected = session.destination ?? (thread ? session.awaitingThread : undefined)
    const expectedThread = runtimeThreadId(expected)
    if (
      !expected ||
      !task ||
      task.deviceId !== expected.deviceId ||
      task.taskId !== expected.taskId ||
      (expectedThread && thread && expectedThread !== thread) ||
      (expected.workspacePath && expected.workspacePath !== task.workspacePath)
    )
      return close()
    session.scope = scope
    session.awaitingThread = thread ? undefined : task
    session.destination = undefined
  }, [close, conversation, enabled, scope])

  useLayoutEffect(() => {
    const session = call.current
    if (!session || !conversation) return
    if (!conversation.busy && !conversation.submitting) session.resumeAfterStop?.()
    if (!session.reply) return
    if (session.reply.observed && !ownsTurn(conversation.messages, session.reply.userId)) {
      close()
      return
    }
    const tail = conversation.messages.at(-1)
    if (
      session.reply.observed &&
      tail?.role === 'assistant' &&
      tail.peerAgent === undefined &&
      (tail.runtimeStatus === 'cancelled' ||
        tail.runtimeStatus === 'unknown' ||
        tail.runtimeStatus === 'failed' ||
        tail.status === 'unknown' ||
        tail.status === 'failed' ||
        tail.error)
    ) {
      session.reply = undefined
      stop()
      return
    }
    if (session.speaking || session.releasePlayback) return
    const continuation = Boolean(session.reply.spoken)
    const delta = replyDelta(session.reply, conversation.messages, conversation.busy)
    if (delta) speak(delta, session.reply.userId, continuation)
  }, [conversation, speak, active, close, stop, status])

  const start = useCallback(() => {
    const target = latest.current.conversation
    if (!enabled || call.current || !target?.canSend || target.submitting || target.busy) return
    stopVoiceConversation()
    stopVoicePlayback()
    const controller = new AbortController()
    const { signal } = controller
    const session: Call = {
      scope,
      controller,
      close,
      speaking: false,
      pending: 0,
      recognized: [],
      segment: 0,
      requests: Promise.resolve(),
    }
    currentCall = call.current = session
    setCallScope(scope)
    setFailure(null)
    setStatus('starting')
    const fail = (reason: VoiceError) => {
      if (signal.aborted) return
      if (session.recognized.length) latest.current.preserve(session.recognized.join(' '))
      close()
      setFailure({ scope: latest.current.scope, reason })
    }
    const hide = () => {
      if (document.hidden) close()
    }
    document.addEventListener('visibilitychange', hide, { signal })
    window.addEventListener('pagehide', close, { signal })
    let meter = 0
    let pendingAudioMs = 0
    let utterance = new AbortController()
    let emptyRejections = 0
    const transcribe = createTranscriber(signal, language)

    // A local onset only holds this call's audio. A transcript that survives
    // the pause check may cancel the exact turn still owned by this caller.
    const interruptReply = (target: VoiceConversation | undefined) => {
      const reply = session.reply
      if (!reply) return
      session.reply = undefined
      session.releasePlayback = undefined
      stop()
      if (reply.settled || !target?.busy || !ownsTurn(target.messages, reply.userId)) return
      const pending = { userId: reply.userId, failed: !target.interrupt }
      session.interruption = pending
      const rejected = () => {
        if (signal.aborted || session.interruption !== pending) return
        pending.failed = true
        session.resumeAfterStop?.()
      }
      try {
        void Promise.resolve(target.interrupt?.()).catch(rejected)
      } catch {
        rejected()
      }
    }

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

    // A partial caption is disposable. Give it a separate cancellation scope
    // so even an upstream that ignores cancellation cannot block final audio.
    let preview: AbortController | undefined
    const cancelPreview = () => {
      preview?.abort()
      preview = undefined
    }
    const showPreview = async (frames: Float32Array[]) => {
      if (preview || session.pending || utterance.signal.aborted || !session.speaking) return
      const request = new AbortController()
      preview = request
      const previewSignal = AbortSignal.any([signal, request.signal])
      try {
        const phrase = await transcribeVoice(encodeWav(frames), language, previewSignal)
        if (!previewSignal.aborted && preview === request && session.speaking && speechText(phrase))
          setCaption([...session.recognized, phrase].join(' '))
      } catch {
        // A failed caption leaves the final transcription in charge of errors.
      } finally {
        if (preview === request) preview = undefined
      }
    }

    const recognize = (
      frames: Float32Array[],
      final: boolean,
      confirmPause?: () => Promise<void>
    ) => {
      cancelPreview()
      const segment = session.segment
      const batch = utterance
      if (batch.signal.aborted && !final) return
      const duration = frames.length * speechFrameMs
      if (pendingAudioMs + duration > maxPendingAudioMs) return fail('busy')
      pendingAudioMs += duration
      const upload = frames.length && !batch.signal.aborted ? transcribe(frames, batch) : undefined
      session.pending++
      session.requests = session.requests.then(async () => {
        try {
          if (signal.aborted) return
          const result = await upload
          if (signal.aborted) return
          if (result && 'error' in result) throw result.error
          if (batch.signal.aborted) {
            // A gap invalidates all unsubmitted pieces. Do not turn an
            // incomplete command into a draft that would block the next turn.
            session.recognized.length = 0
            if (final) {
              emptyRejections = batch.signal.reason === 'asr-no-result' ? emptyRejections + 1 : 0
            }
            if (segment === session.segment) {
              setCaption('')
              if (final) {
                session.interruption = undefined
                setNotice(emptyRejections > 1 ? 'asr-no-result' : 'unheard')
              }
            }
            return
          }
          if (result) {
            emptyRejections = 0
            session.recognized.push(result.text)
          }
          if (!session.recognized.length) {
            if (final && segment === session.segment) setCaption('')
            return
          }
          if (confirmPause && segment === session.segment) await confirmPause()
          if (signal.aborted) return
          // Only a real pause on the latest utterance may submit accumulated
          // chunks. A quiet tail needs to flush, but needs no ASR request.
          if (!final || segment !== session.segment) {
            setCaption(session.recognized.join(' '))
            return
          }
          const previous = latest.current.conversation
          const command = /^[/!]/.test(session.recognized[0])
          if (!command) interruptReply(previous)
          const interrupted = session.interruption
          if (
            interrupted &&
            !interrupted.failed &&
            (previous?.busy || previous?.submitting) &&
            ownsTurn(previous.messages, interrupted.userId)
          ) {
            await waitForStop()
            if (signal.aborted || segment !== session.segment) return
          }
          const text = session.recognized.join(' ')
          session.recognized = []
          const target = latest.current.conversation
          const changedTurn =
            interrupted && target && !ownsTurn(target.messages, interrupted.userId)
          session.interruption = undefined
          setCaption(text)
          if (changedTurn || !target?.canSend || target.submitting || target.busy || command) {
            latest.current.preserve(text)
            close()
            if (interrupted && (changedTurn || target?.busy || target?.submitting))
              setFailure({ scope: latest.current.scope, reason: 'interrupt-unconfirmed' })
            return
          }
          // A text match cannot distinguish an identical message from another client.
          let boundId: string | undefined
          const bind: BindVoiceInput = (clientMessageId, blocked) => {
            if (signal.aborted || segment !== session.segment || session.reply) return false
            const current = latest.current.conversation
            if (blocked || !current?.canSend || current.busy || current.submitting) {
              latest.current.preserve(text)
              close()
              setFailure({ scope: latest.current.scope, reason: 'send-blocked' })
              return false
            }
            boundId = clientMessageId
            session.reply = { userId: clientMessageId, spoken: '' }
            return true
          }
          if (target.address === null) {
            target.send(text, bind, address => {
              if (
                !signal.aborted &&
                call.current === session &&
                boundId &&
                session.reply?.userId === boundId
              )
                session.destination = address
            })
          } else {
            target.send(text, bind)
          }
        } catch (cause) {
          const error = voiceError(cause)
          if (!signal.aborted) fail(error)
        } finally {
          pendingAudioMs -= duration
          session.pending--
          if (!signal.aborted && !session.speaking && !session.pending) {
            session.releasePlayback?.()
            session.releasePlayback = undefined
            setStatus('listening')
          }
        }
      })
    }

    void captureDuplex(
      signal,
      seconds,
      (event, confirmPause) => {
        if (signal.aborted) return
        if (++meter % 4 === 0) setLevels(previous => [...previous.slice(-19), event.level])
        if (event.kind === 'start') {
          setNotice(null)
          session.segment++
          utterance = new AbortController()
          session.resumeAfterStop?.()
          cancelPreview()
          session.speaking = true
          setCaption(session.recognized.join(' '))
          setStatus('speaking')
          if (session.reply) session.releasePlayback ??= holdPlayback(session.reply.userId)
        } else if (event.kind === 'preview') {
          void showPreview(event.frames)
        } else if (event.kind === 'chunk') {
          recognize(event.frames, false)
        } else if (event.kind === 'end') {
          session.speaking = false
          setStatus('transcribing')
          recognize(event.frames, true, confirmPause)
        }
      },
      () => fail('audio-capture'),
      () =>
        Boolean(
          latest.current.conversation?.busy ||
          (session.reply && (!session.reply.settled || hasPlayback(session.reply.userId)))
        )
    )
      .then(() => {
        if (!signal.aborted && !session.speaking && !session.pending) setStatus('listening')
      })
      .catch(cause => fail(voiceError(cause)))
  }, [close, enabled, language, seconds, scope, hasPlayback, holdPlayback, stop])

  return {
    active,
    status,
    levels,
    caption,
    notice,
    error: failure?.reason ?? output.error,
    output,
    start,
    close,
    dismiss: () => setFailure(null),
  }
}
