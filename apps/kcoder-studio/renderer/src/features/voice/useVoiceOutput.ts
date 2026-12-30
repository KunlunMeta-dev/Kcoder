import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { matchesSpeechSource, splitSpeech, streamingSpeechLead } from './speechSegments'
import { synthesizeVoice, voiceError, type VoiceError } from './voiceService'

type VoiceOutputStatus = 'idle' | 'loading' | 'ready' | 'playing'

interface VoiceOutputOptions {
  enabled: boolean
  ownerKey: string | null
  synthesize?: typeof synthesizeVoice
}

interface Playback {
  key: string
  readonly active: boolean
  append: (text: string) => void
  play: () => void
  hold: () => () => void
  cancel: (report: boolean, error?: VoiceError) => void
}

type Clip = Promise<{ blob: Blob } | { error: unknown }>

function requestClip(synthesize: typeof synthesizeVoice, part: string, signal: AbortSignal): Clip {
  return synthesize(part, signal).then(
    blob => ({ blob }),
    error => ({ error })
  )
}

let activePlayback: Playback | null = null
export function stopVoicePlayback() {
  activePlayback?.cancel(true)
}

export function canPlayVoice(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.Audio === 'function' &&
    typeof window.URL.createObjectURL === 'function'
  )
}

function idleState(
  scope: string | null,
  error: VoiceError | null = null,
  errorKey: string | null = null
) {
  return {
    scope,
    status: 'idle' as VoiceOutputStatus,
    activeKey: null,
    error,
    errorKey,
    part: 0,
    total: 0,
  }
}

export function useVoiceOutput({
  enabled,
  ownerKey,
  synthesize = synthesizeVoice,
}: VoiceOutputOptions) {
  const scope = enabled ? ownerKey : null
  const [state, setState] = useState<{
    scope: string | null
    status: VoiceOutputStatus
    activeKey: string | null
    error: VoiceError | null
    errorKey: string | null
    part: number
    total: number
  }>(idleState(scope))
  const ownPlayback = useRef<Playback | null>(null)
  const committedScope = useRef<string | null>(null)
  const preparedAttempt = useRef<string | null>(null)
  const finishedKey = useRef<string | null>(null)
  const lead = useRef<{
    key: string
    part: string
    controller: AbortController
    clip: Clip
  } | null>(null)
  const discardLead = useCallback(() => {
    lead.current?.controller.abort()
    lead.current = null
  }, [])

  const prepare = useCallback(
    (text: string, key: string, attempt = key, source = text) => {
      if (scope === null || committedScope.current !== scope || !canPlayVoice()) return false
      const existing = lead.current
      if (
        existing?.key === key &&
        text.trimStart().startsWith(existing.part) &&
        matchesSpeechSource(existing.part, source)
      )
        return true
      discardLead()
      // A rewritten, cancelled or failed preview has already spent its one
      // speculative request. Wait for the authoritative answer before retrying.
      if (preparedAttempt.current === attempt) return true
      const part = streamingSpeechLead(text)
      if (!part || !matchesSpeechSource(part, source)) return false
      preparedAttempt.current = attempt
      const controller = new AbortController()
      lead.current = {
        key,
        part,
        controller,
        clip: requestClip(synthesize, part, controller.signal),
      }
      return true
    },
    [scope, synthesize, discardLead]
  )

  if (state.scope !== scope) setState(idleState(scope))

  useLayoutEffect(() => {
    committedScope.current = scope
    return () => {
      committedScope.current = null
      finishedKey.current = null
      discardLead()
      ownPlayback.current?.cancel(false)
    }
  }, [scope, discardLead])

  const startPlayback = useCallback(
    (text: string, key: string, mode: 'read' | 'append' | 'confirmed') => {
      if (scope === null || committedScope.current !== scope || !text.trim() || !canPlayVoice())
        return

      if (mode === 'append' && ownPlayback.current?.key === key) {
        ownPlayback.current.append(text)
        return
      }
      stopVoicePlayback()
      const confirmed = mode === 'confirmed'
      // Transfer an exact, still-current prefix (even if its request is in flight)
      // to playback. The terminal render remains authoritative for the suffix.
      // An append flag alone cannot prove that this player handled the
      // first segment. Only a matching, completed clip may resume at 100.
      const continuing = mode === 'append' && finishedKey.current === key
      finishedKey.current = null
      const parts = splitSpeech(text, continuing)
      const prepared =
        confirmed && lead.current?.key === key && parts[0] === lead.current.part
          ? lead.current
          : null
      if (prepared) lead.current = null
      else discardLead()
      const controller = prepared?.controller ?? new AbortController()
      let position = 0
      let playing = false
      let playAttempt: symbol | undefined
      let needsGesture = false
      let holds = 0
      // A prefetched error is consumed at its turn, never over the current audio.
      const request = (part: string) => requestClip(synthesize, part, controller.signal)
      let nextRequest = prepared?.clip
      const prefetch = () => {
        if (playing && !nextRequest && position < parts.length && ownsPlayback())
          nextRequest = request(parts[position])
      }
      let audio: HTMLAudioElement | null = null
      let url: string | null = null
      const ownsPlayback = () => ownPlayback.current === playback
      const show = (status: VoiceOutputStatus) =>
        setState({
          scope,
          status,
          activeKey: key,
          error: null,
          errorKey: null,
          part: position,
          total: parts.length,
        })
      const releaseAudio = () => {
        if (audio) {
          audio.onerror = null
          audio.onended = null
          audio.pause()
          audio.removeAttribute('src')
          audio = null
        }
        if (url) {
          URL.revokeObjectURL(url)
          url = null
        }
      }
      const loadNext = async () => {
        releaseAudio()
        playing = false
        playAttempt = undefined
        const next = parts[position++]
        if (!next) {
          finishedKey.current = key
          playback.cancel(true)
          return
        }
        show('loading')
        try {
          const pending = nextRequest ?? request(next)
          nextRequest = undefined
          // A confirmed answer can start its second clip immediately. Consume
          // the first promise first, even when the second clip finishes sooner.
          if (confirmed && position === 1 && parts.length > 1) nextRequest = request(parts[1])
          const result = await pending
          if (!ownsPlayback()) return
          if ('error' in result) throw result.error
          url = URL.createObjectURL(result.blob)
          const clip = new Audio(url)
          audio = clip
          clip.onended = () => {
            if (ownsPlayback() && audio === clip) void loadNext()
          }
          clip.onerror = () => {
            if (audio === clip) playback.cancel(true, 'failed')
          }
          playback.play()
        } catch (error) {
          if (!controller.signal.aborted) playback.cancel(true, voiceError(error))
        }
      }
      const playback: Playback = {
        key,
        get active() {
          return !needsGesture
        },
        append(text) {
          for (const part of splitSpeech(text, true)) parts.push(part)
          prefetch()
        },
        hold() {
          if (++holds === 1 && playAttempt) {
            // A pending play() may reject after this very clip has resumed.
            playAttempt = undefined
            playing = false
            audio?.pause()
          }
          let released = false
          return () => {
            if (released) return
            released = true
            if (--holds === 0 && !needsGesture) playback.play()
          }
        },
        play() {
          const current = audio
          // Leave an already finished clip to its queued ended event.
          if (!ownsPlayback() || !current || current.ended || playAttempt || holds) return
          needsGesture = false
          const attempt = Symbol()
          playAttempt = attempt
          const isCurrent = () => ownsPlayback() && audio === current && playAttempt === attempt
          void current
            .play()
            .then(() => {
              if (isCurrent()) {
                playing = true
                show('playing')
                prefetch()
              }
            })
            .catch(error => {
              if (!isCurrent()) return
              if (error instanceof DOMException && error.name === 'NotAllowedError') {
                playAttempt = undefined
                needsGesture = true
                show('ready')
              } else {
                playback.cancel(true, voiceError(error))
              }
            })
        },
        cancel(report, error) {
          if (!ownsPlayback()) return
          ownPlayback.current = null
          if (activePlayback === playback) activePlayback = null
          controller.abort()
          releaseAudio()
          if (report) setState(idleState(scope, error, error ? key : null))
        },
      }
      activePlayback = playback
      ownPlayback.current = playback
      void loadNext()
    },
    [scope, synthesize, discardLead]
  )

  const speak = useCallback(
    (text: string, key: string, append = false) =>
      startPlayback(text, key, append ? 'append' : 'read'),
    [startPlayback]
  )
  const speakConfirmed = useCallback(
    (text: string, key: string) => startPlayback(text, key, 'confirmed'),
    [startPlayback]
  )
  const play = useCallback(() => ownPlayback.current?.play(), [])
  const hasPlayback = useCallback((key: string) => {
    const current = ownPlayback.current
    return current?.key === key && current.active
  }, [])
  const holdPlayback = useCallback((key: string) => {
    const current = ownPlayback.current
    return current?.key === key ? current.hold() : () => {}
  }, [])
  const stop = useCallback(() => {
    finishedKey.current = null
    discardLead()
    if (ownPlayback.current) ownPlayback.current.cancel(true)
    else setState(previous => (previous.error ? idleState(previous.scope) : previous))
  }, [discardLead])

  return useMemo(
    () => ({
      status: state.status,
      part: state.part,
      total: state.total,
      activeKey: state.activeKey,
      error: state.error,
      errorKey: state.errorKey,
      prepare,
      discardLead,
      speak,
      speakConfirmed,
      play,
      hasPlayback,
      holdPlayback,
      stop,
    }),
    [state, speak, speakConfirmed, play, hasPlayback, holdPlayback, stop, prepare, discardLead]
  )
}
