import { encodeWav } from './duplexAudio'
import { getVoicePreferences, useVoicePreferences, type VoicePreferences } from './preferences'
import { useEffect, useState } from 'react'
import { getRuntimeConfig, joinAppPath } from '@/config/runtime'
import { isKCoderGatewayPage } from '@/kcoder/gatewayRpc'

export type VoiceError =
  | 'unavailable'
  | 'permission-denied'
  | 'audio-capture'
  | 'no-speech'
  | 'too-large'
  | 'network'
  | 'busy'
  | 'timeout'
  | 'failed'

interface VoiceAvailability {
  asr: boolean
  tts: boolean
  asrPcm?: boolean
  asrMaxRecordingSeconds?: number
}

const unavailable: VoiceAvailability = { asr: false, tts: false }
interface Discovery {
  controller: AbortController
  request: Promise<VoiceAvailability>
  users: number
}
const discovery = new Map<string, Discovery>()

function voicePath(action: string) {
  return joinAppPath(getRuntimeConfig().appBasePath, `/api/voice/${action}`)
}

function providerHeaders(asr: string, tts: string) {
  const headers: Record<string, string> = {}
  if (asr) headers['X-KCoder-ASR-Provider'] = asr
  if (tts) headers['X-KCoder-TTS-Provider'] = tts
  return headers
}

function discoverVoice(asr: string, tts: string) {
  const path = voicePath('capabilities')
  const key = JSON.stringify([path, asr, tts])
  const pending = discovery.get(key)
  if (pending) return { key, pending }
  const controller = new AbortController()
  const request = fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: providerHeaders(asr, tts),
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  })
    .then(async response => {
      if (!response.ok) return unavailable
      const data = await response.json()
      const asr = data?.asr === true
      const tts = data?.tts === true
      const asrPcm = data?.asrPcm === true
      const recordingSeconds = data?.asrMaxRecordingSeconds
      if (
        asr &&
        typeof recordingSeconds === 'number' &&
        Number.isInteger(recordingSeconds) &&
        recordingSeconds >= 1
      ) {
        return { asr, tts, asrPcm, asrMaxRecordingSeconds: recordingSeconds }
      }
      return { asr, tts, asrPcm }
    })
    .catch(() => unavailable)
    .finally(() => {
      if (discovery.get(key)?.controller === controller) discovery.delete(key)
    })
  const current = { controller, request, users: 0 }
  discovery.set(key, current)
  return { key, pending: current }
}

export function useVoiceAvailability(enabled: boolean): VoiceAvailability {
  const { asr, tts } = useVoicePreferences()
  const [result, setResult] = useState<{ asr: string; tts: string; value: VoiceAvailability }>()
  useEffect(() => {
    if (!enabled || !isKCoderGatewayPage()) return
    const { key, pending } = discoverVoice(asr, tts)
    pending.users++
    let active = true
    void pending.request.then(value => {
      if (active) setResult({ asr, tts, value })
    })
    return () => {
      active = false
      setResult(undefined)
      if (--pending.users === 0 && discovery.get(key) === pending) {
        discovery.delete(key)
        pending.controller.abort()
      }
    }
  }, [enabled, asr, tts])
  return enabled && result?.asr === asr && result.tts === tts ? result.value : unavailable
}

export class VoiceServiceError extends Error {
  readonly code: VoiceError

  constructor(code: VoiceError) {
    super(code)
    this.code = code
  }
}

export function voiceError(error: unknown): VoiceError {
  if (error instanceof VoiceServiceError) return error.code
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError')
      return 'permission-denied'
    if (error.name === 'NotFoundError' || error.name === 'NotReadableError') return 'audio-capture'
  }
  return 'failed'
}

async function sendVoice(
  action: string,
  body: BodyInit,
  headers: Record<string, string>,
  signal: AbortSignal
) {
  let response: Response
  try {
    response = await fetch(voicePath(action), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      body,
      headers,
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new VoiceServiceError('network')
  }
  if (response.status === 429) throw new VoiceServiceError('busy')
  if (response.status === 504) throw new VoiceServiceError('timeout')
  if (response.status === 413) throw new VoiceServiceError('too-large')
  if ([401, 403, 404, 503].includes(response.status)) throw new VoiceServiceError('unavailable')
  if (!response.ok) throw new VoiceServiceError('failed')
  return response
}

export async function transcribeVoice(
  audio: Blob,
  language: string | undefined,
  signal: AbortSignal
) {
  const headers: Record<string, string> = { 'Content-Type': audio.type }
  const { model, asr } = getVoicePreferences()
  if (asr) headers['X-KCoder-ASR-Provider'] = asr
  if (model) headers['X-KCoder-Voice-Model'] = model
  if (language) headers['X-KCoder-Voice-Language'] = language
  const response = await sendVoice('transcribe', audio, headers, signal)
  const result = await response.json()
  const text = typeof result?.text === 'string' ? result.text.trim() : ''
  if (!text) throw new VoiceServiceError('no-speech')
  return text
}

export async function synthesizeVoice(text: string, signal: AbortSignal) {
  const { voice, speed, tts } = getVoicePreferences()
  const response = await sendVoice(
    'speech',
    JSON.stringify({ text, voice: voice || undefined, speed: speed === 1 ? undefined : speed }),
    { 'Content-Type': 'application/json', ...(tts ? { 'X-KCoder-TTS-Provider': tts } : {}) },
    signal
  )
  const audio = await response.blob()
  if (!audio.type.startsWith('audio/') || !audio.size) throw new VoiceServiceError('failed')
  return audio
}

export interface VoiceProvider {
  id: string
  label: string
  protocol: 'openai' | 'azure'
  choices: string[]
}

export async function voiceOptions(signal: AbortSignal) {
  const response = await fetch(voicePath('options'), {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new VoiceServiceError('unavailable')
  const data = await response.json()
  const list = (value: unknown): VoiceProvider[] =>
    Array.isArray(value)
      ? value
          .filter(
            item =>
              typeof item?.id === 'string' &&
              typeof item.label === 'string' &&
              ['openai', 'azure'].includes(item.protocol) &&
              Array.isArray(item.choices) &&
              item.choices.every((choice: unknown) => typeof choice === 'string')
          )
          .slice(0, 17)
      : []
  return { asr: list(data.asr), tts: list(data.tts) }
}

export async function checkVoice(
  signal: AbortSignal,
  { asr, model, tts }: Pick<VoicePreferences, 'asr' | 'model' | 'tts'>
) {
  const headers = providerHeaders(asr, tts)
  if (model) headers['X-KCoder-Voice-Model'] = model
  const response = await fetch(voicePath('check'), {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    signal,
  })
  if (!response.ok) throw new VoiceServiceError('unavailable')
  const data = await response.json()
  const status = (value: string) =>
    ['ready', 'missing', 'disabled', 'unreachable'].includes(value) ? value : 'unknown'
  return { asr: status(data.asr), tts: status(data.tts) }
}

export async function pcmRecording(blob: Blob) {
  const context = new OfflineAudioContext(1, 1, 16000)
  const buffer = await context.decodeAudioData(await blob.arrayBuffer())
  return encodeWav([buffer.getChannelData(0)])
}
