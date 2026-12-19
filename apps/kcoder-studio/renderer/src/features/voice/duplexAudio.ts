import processorUrl from './pcm-capture.js?url&no-inline'

const sampleRate = 16_000
const framesPerSecond = 50
const lookback = 15
const attack = 7
const hangover = 42

type Detection = { level: number } & (
  { kind: 'level' | 'start' } | { kind: 'preview' | 'end'; frames: Float32Array[] }
)

export class SpeechDetector {
  private frames: Float32Array[] = []
  private speaking = false
  private voiced = 0
  private quiet = 0
  private noise = 0.002
  private peak = 0
  private trough = Infinity
  private readonly limit: number

  constructor(seconds: number) {
    this.limit = Math.max(1, Math.min(seconds, 55)) * framesPerSecond
  }

  push(frame: Float32Array): Detection {
    let power = 0
    for (const sample of frame) power += sample * sample
    const rms = Math.sqrt(power / frame.length)
    const level = Math.min(1, rms * 9)
    this.frames.push(frame)
    if (!this.speaking) {
      if (this.frames.length > lookback) this.frames.shift()
      if (rms <= Math.max(0.004, this.noise * 3.5)) {
        this.noise = this.noise * 0.97 + rms * 0.03
        this.voiced = 0
      } else {
        this.peak = this.voiced ? Math.max(this.peak, rms) : rms
        this.trough = this.voiced ? Math.min(this.trough, rms) : rms
        if (++this.voiced >= attack) {
          // Require a changing envelope for quiet speech so steady hum cannot interrupt playback.
          if (this.trough > 0.016 || this.peak >= this.trough * 1.5) {
            this.speaking = true
            return { kind: 'start', level }
          }
          this.noise = this.trough
          this.voiced = 0
        }
      }
    } else {
      const audible = rms > Math.max(0.002, this.noise * 2)
      this.quiet = audible ? 0 : this.quiet + 1
      if (this.quiet >= hangover || this.frames.length >= this.limit) {
        const frames = this.frames
        this.frames = []
        this.speaking = false
        this.voiced = this.quiet = 0
        return { kind: 'end', frames, level }
      }
      // Partial text is display-only. Limit speculative inference to short prefixes.
      if (this.frames.length === 150 || this.frames.length === 450)
        return { kind: 'preview', frames: this.frames.slice(), level }
    }
    return { kind: 'level', level }
  }
}

export function encodeWav(frames: Float32Array[]) {
  const bytes = frames.reduce((sum, frame) => sum + frame.length * 2, 0)
  const data = new DataView(new ArrayBuffer(44 + bytes))
  const put = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) data.setUint8(at + i, text.charCodeAt(i))
  }
  put(0, 'RIFF')
  data.setUint32(4, 36 + bytes, true)
  put(8, 'WAVEfmt ')
  data.setUint32(16, 16, true)
  data.setUint16(20, 1, true)
  data.setUint16(22, 1, true)
  data.setUint32(24, sampleRate, true)
  data.setUint32(28, sampleRate * 2, true)
  data.setUint16(32, 2, true)
  data.setUint16(34, 16, true)
  put(36, 'data')
  data.setUint32(40, bytes, true)
  let offset = 44
  for (const frame of frames) {
    for (const sample of frame) {
      data.setInt16(offset, Math.max(-1, Math.min(1, sample)) * 32767, true)
      offset += 2
    }
  }
  return new Blob([data.buffer], { type: 'audio/wav' })
}

export function supportsDuplex() {
  return (
    window.isSecureContext !== false &&
    !!navigator.mediaDevices?.getUserMedia &&
    !!window.AudioContext &&
    !!window.AudioWorkletNode
  )
}

export async function captureDuplex(
  signal: AbortSignal,
  seconds: number,
  notify: (event: Detection) => void,
  failed: () => void
) {
  const context = new AudioContext({ sampleRate })
  let stream: MediaStream | undefined
  let node: AudioWorkletNode | undefined
  const release = () => {
    if (node) {
      node.port.onmessage = null
      node.port.close()
      node.disconnect()
    }
    stream?.getTracks().forEach(track => track.stop())
    if (context.state !== 'closed') void context.close().catch(() => {})
  }
  signal.addEventListener('abort', release, { once: true })
  try {
    await context.resume()
    signal.throwIfAborted()
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    })
    signal.throwIfAborted()
    await context.audioWorklet.addModule(processorUrl)
    signal.throwIfAborted()
    const detector = new SpeechDetector(seconds)
    node = new AudioWorkletNode(context, 'kcoder-voice-frames', { numberOfOutputs: 0 })
    node.onprocessorerror = failed
    node.port.onmessage = ({ data }) => {
      if (!signal.aborted) notify(detector.push(data))
    }
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', failed, { signal }))
    context.createMediaStreamSource(stream).connect(node)
  } catch (error) {
    signal.removeEventListener('abort', release)
    release()
    throw error
  }
}
