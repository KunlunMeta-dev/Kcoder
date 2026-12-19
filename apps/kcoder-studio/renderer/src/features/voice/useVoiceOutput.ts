import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { synthesizeVoice, voiceError, type VoiceError } from './voiceService'

type VoiceOutputStatus = 'idle' | 'loading' | 'ready' | 'playing'

interface VoiceOutputOptions {
  enabled: boolean
  ownerKey: string | null
}

interface Playback {
  key: string
  queue: string[]
  play: () => void
  cancel: (report: boolean, error?: VoiceError) => void
}

let activePlayback: Playback | null = null
export function stopVoicePlayback() {
  activePlayback?.cancel(true)
}

const maxChunkLength = 240
const naturalBreak = /[\s.!?。！？；;，、,]/u

export function canPlayVoice(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.Audio === 'function' &&
    typeof window.URL.createObjectURL === 'function'
  )
}

function* chunksOf(text: string) {
  const characters = Array.from(text.trim())
  for (let start = 0; start < characters.length;) {
    let end = Math.min(start + maxChunkLength, characters.length)
    if (end < characters.length) {
      for (let boundary = end; boundary > start + maxChunkLength / 2; boundary--) {
        if (naturalBreak.test(characters[boundary - 1])) {
          end = boundary
          break
        }
      }
    }
    const chunk = characters.slice(start, end).join('').trim()
    if (chunk) yield chunk
    start = end
  }
}

function idleState(
  scope: string | null,
  error: VoiceError | null = null,
  errorKey: string | null = null
) {
  return { scope, status: 'idle' as VoiceOutputStatus, activeKey: null, error, errorKey }
}

export function useVoiceOutput({ enabled, ownerKey }: VoiceOutputOptions) {
  const scope = enabled ? ownerKey : null
  const [state, setState] = useState<{
    scope: string | null
    status: VoiceOutputStatus
    activeKey: string | null
    error: VoiceError | null
    errorKey: string | null
  }>(idleState(scope))
  const ownPlayback = useRef<Playback | null>(null)
  const committedScope = useRef<string | null>(null)

  if (state.scope !== scope) setState(idleState(scope))

  useLayoutEffect(() => {
    committedScope.current = scope
    return () => {
      committedScope.current = null
      ownPlayback.current?.cancel(false)
    }
  }, [scope])

  const speak = useCallback(
    (text: string, key: string, append = false) => {
      if (scope === null || committedScope.current !== scope || !text.trim() || !canPlayVoice())
        return

      if (append && ownPlayback.current?.key === key) {
        ownPlayback.current.queue.push(...chunksOf(text))
        return
      }
      stopVoicePlayback()
      const controller = new AbortController()
      const parts = Array.from(chunksOf(text))
      let audio: HTMLAudioElement | null = null
      let url: string | null = null
      const ownsPlayback = () => ownPlayback.current === playback
      const show = (status: VoiceOutputStatus) =>
        setState({ scope, status, activeKey: key, error: null, errorKey: null })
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
        const next = parts.shift()
        if (!next) {
          playback.cancel(true)
          return
        }
        show('loading')
        try {
          const blob = await synthesizeVoice(next, controller.signal)
          if (!ownsPlayback()) return
          url = URL.createObjectURL(blob)
          audio = new Audio(url)
          audio.onended = () => {
            if (ownsPlayback()) void loadNext()
          }
          audio.onerror = () => playback.cancel(true, 'failed')
          playback.play()
        } catch (error) {
          if (!controller.signal.aborted) playback.cancel(true, voiceError(error))
        }
      }
      const playback: Playback = {
        key,
        queue: parts,
        play() {
          const current = audio
          if (!ownsPlayback() || !current) return
          void current
            .play()
            .then(() => {
              if (ownsPlayback() && audio === current) show('playing')
            })
            .catch(error => {
              if (!ownsPlayback() || audio !== current) return
              if (error instanceof DOMException && error.name === 'NotAllowedError') {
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
    [scope]
  )

  const play = useCallback(() => ownPlayback.current?.play(), [])
  const stop = useCallback(() => ownPlayback.current?.cancel(true), [])

  return useMemo(() => ({
    status: state.status,
    activeKey: state.activeKey,
    error: state.error,
    errorKey: state.errorKey,
    speak,
    play,
    stop,
  }), [state, speak, play, stop])
}
