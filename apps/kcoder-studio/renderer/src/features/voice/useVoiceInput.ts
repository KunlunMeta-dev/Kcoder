import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { stopVoiceConversation } from './useDuplexVoice'
import { stopVoicePlayback } from './useVoiceOutput'
import { pcmRecording, transcribeVoice, voiceError, type VoiceError } from './voiceService'

type VoiceInputStatus = 'idle' | 'starting' | 'listening' | 'stopping' | 'transcribing'

interface VoiceInputOptions {
  enabled: boolean
  ownerKey: string | null
  language?: string
  maxRecordingSeconds?: number
  pcm?: boolean
  onTranscript: (text: string) => void
}

interface Capture {
  stop: () => void
  cancel: (report: boolean, error?: VoiceError) => void
}

const audioFormats = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
const maxAudioBytes = 16 * 1024 * 1024
const maxRecordingMs = 55_000
let activeCapture: Capture | null = null

export function stopDictation() {
  activeCapture?.cancel(true)
}

function captureFormat() {
  if (
    typeof window === 'undefined' ||
    window.isSecureContext === false ||
    !window.navigator.mediaDevices?.getUserMedia ||
    typeof window.MediaRecorder?.isTypeSupported !== 'function'
  )
    return null
  return audioFormats.find(format => window.MediaRecorder.isTypeSupported(format)) ?? null
}

export function canRecordVoice(): boolean {
  return captureFormat() !== null
}

function stopTracks(stream: MediaStream | null) {
  stream?.getTracks().forEach(track => track.stop())
}

export function useVoiceInput({
  enabled,
  ownerKey,
  language,
  maxRecordingSeconds,
  pcm,
  onTranscript,
}: VoiceInputOptions) {
  const scope = enabled ? ownerKey : null
  const [state, setState] = useState<{
    scope: string | null
    status: VoiceInputStatus
    error: VoiceError | null
  }>({ scope, status: 'idle', error: null })
  const [elapsed, setElapsed] = useState(0)
  const [level, setLevel] = useState(0)
  const [retry, setRetry] = useState<Blob | null>(null)
  const capture = useRef<Capture | null>(null)
  const committedScope = useRef<string | null>(null)
  const transcriptCallback = useRef(onTranscript)

  if (state.scope !== scope) {
    setState({ scope, status: 'idle', error: null })
    setRetry(null)
  }

  useLayoutEffect(() => {
    transcriptCallback.current = onTranscript
  }, [onTranscript])

  useLayoutEffect(() => {
    committedScope.current = scope
    return () => {
      committedScope.current = null
      capture.current?.cancel(false)
    }
  }, [scope])

  const begin = useCallback(
    (saved?: Blob) => {
      if (scope === null || committedScope.current !== scope || capture.current) return
      const mimeType = captureFormat()
      if (!mimeType) {
        setState({ scope, status: 'idle', error: 'unavailable' })
        return
      }
      stopDictation()
      stopVoiceConversation()
      stopVoicePlayback()
      setRetry(null)
      setElapsed(0)
      setLevel(0)
      const controller = new AbortController()
      const chunks: Blob[] = []
      let byteCount = 0
      let stream: MediaStream | null = null
      let recorder: MediaRecorder | null = null
      let context: AudioContext | undefined
      let meter: ReturnType<typeof setInterval> | undefined
      let timeout: ReturnType<typeof setTimeout> | undefined
      const ownsCapture = () => capture.current === session
      const stopMicrophone = () => {
        clearInterval(meter)
        void context?.close().catch(() => {})
        context = undefined
        clearTimeout(timeout)
        if (recorder) {
          recorder.ondataavailable = null
          recorder.onstop = null
          recorder.onerror = null
          if (recorder.state === 'recording') {
            try {
              recorder.stop()
            } catch {
              // The track still has to be released if the recorder already ended.
            }
          }
          recorder = null
        }
        stopTracks(stream)
        stream = null
      }
      const session: Capture = {
        stop() {
          if (recorder?.state !== 'recording') return
          clearTimeout(timeout)
          setState({ scope, status: 'stopping', error: null })
          try {
            recorder.stop()
          } catch (error) {
            session.cancel(true, voiceError(error))
          }
        },
        cancel(report, error) {
          if (!ownsCapture()) return
          capture.current = null
          if (activeCapture === session) activeCapture = null
          controller.abort()
          stopMicrophone()
          if (report) setState({ scope, status: 'idle', error: error ?? null })
        },
      }

      capture.current = session
      activeCapture = session
      window.addEventListener('pagehide', () => session.cancel(true), { signal: controller.signal })
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.hidden) session.cancel(true)
        },
        { signal: controller.signal }
      )
      const recognize = async (blob: Blob) => {
        setState({ scope, status: 'transcribing', error: null })
        try {
          const audio = pcm && blob.type !== 'audio/wav' ? await pcmRecording(blob) : blob
          if (!ownsCapture()) return
          const text = await transcribeVoice(audio, language, controller.signal)
          if (!ownsCapture()) return
          session.cancel(true)
          transcriptCallback.current(text)
        } catch (cause) {
          if (!ownsCapture()) return
          const error = voiceError(cause)
          if (['network', 'timeout', 'busy', 'failed'].includes(error)) setRetry(blob)
          session.cancel(true, error)
        }
      }
      if (saved) {
        void recognize(saved)
        return
      }
      setState({ scope, status: 'starting', error: null })
      void (async () => {
        try {
          const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true })
          if (!ownsCapture()) {
            stopTracks(audioStream)
            return
          }
          stream = audioStream
          recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 })
          recorder.ondataavailable = ({ data }) => {
            if (!ownsCapture() || !data.size) return
            byteCount += data.size
            if (byteCount > maxAudioBytes) {
              session.cancel(true, 'too-large')
              return
            }
            chunks.push(data)
          }
          recorder.onerror = () => session.cancel(true, 'audio-capture')
          recorder.onstop = () => {
            if (!ownsCapture()) return
            const audio = new Blob(chunks, { type: recorder?.mimeType || mimeType })
            stopMicrophone()
            if (!audio.size) {
              session.cancel(true, 'no-speech')
              return
            }
            void recognize(audio)
          }
          const started = Date.now()
          let analyser: AnalyserNode | undefined
          if (window.AudioContext) {
            try {
              context = new AudioContext()
              analyser = context.createAnalyser()
              context.createMediaStreamSource(stream).connect(analyser)
            } catch {
              // A level meter is optional when the browser can still record.
            }
          }
          const samples = new Uint8Array(256)
          meter = setInterval(() => {
            setElapsed(Math.floor((Date.now() - started) / 1000))
            if (!analyser) return
            analyser.getByteTimeDomainData(samples)
            setLevel(Math.min(1, Math.max(...samples.map(sample => Math.abs(sample - 128))) / 64))
          }, 100)
          recorder.start(250)
          const configuredLimit =
            maxRecordingSeconds === undefined ? maxRecordingMs : maxRecordingSeconds * 1000
          timeout = setTimeout(session.stop, Math.min(configuredLimit, maxRecordingMs))
          setState({ scope, status: 'listening', error: null })
        } catch (error) {
          session.cancel(true, voiceError(error))
        }
      })()
    },
    [language, maxRecordingSeconds, pcm, scope]
  )

  const start = useCallback(() => begin(), [begin])
  const retryRecording = () => {
    if (retry) begin(retry)
  }
  const stop = useCallback(() => capture.current?.stop(), [])
  const cancel = useCallback(() => {
    setRetry(null)
    capture.current?.cancel(true)
    setState({ scope, status: 'idle', error: null })
  }, [scope])
  return {
    status: state.status,
    error: state.error,
    start,
    stop,
    cancel,
    elapsed,
    level,
    retryRecording,
    canRetry: !!retry,
  }
}
