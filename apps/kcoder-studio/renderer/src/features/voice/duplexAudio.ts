import processorUrl from './pcm-capture.js?url&no-inline'

const sampleRate = 16_000
const framesPerSecond = 50
export const speechFrameMs = 1000 / framesPerSecond
const lookback = 15
const dictationAttack = 7
const duplexAttack = 5
const lookaheadFrames = 7
const strongVoicing = 0.63
const lowRumble = 0.011
const hangover = 42

type Detection = { level: number } & (
  { kind: 'level' | 'start' } | { kind: 'preview' | 'chunk' | 'end'; frames: Float32Array[] }
)

// Both recorder types observe 20 ms frames. The gate owns only level history,
// so ordinary dictation can detect the end without retaining a second recording.
export class SpeechActivity {
  private readonly dictation: boolean
  private speaking = false
  private voiced = 0
  private quiet = 0
  private noise = 0.002
  private peak = 0
  private trough = Infinity
  private steadyLevel = 0
  private steadyFrames = 0

  constructor(mode: 'duplex' | 'dictation' = 'duplex') {
    this.dictation = mode === 'dictation'
  }

  get active() {
    return this.speaking
  }

  get hasSignal() {
    return this.speaking || this.voiced > 0
  }

  reset() {
    this.speaking = false
    this.voiced = this.quiet = this.steadyFrames = 0
  }

  push(rms: number, confirmed = true, recovering = false): 'level' | 'start' | 'end' {
    if (!this.speaking) {
      // User-initiated dictation has no playback to interrupt. A softer
      // syllable over room noise is enough, without a pitch check.
      const minimum = this.dictation ? 0.004 : 0.003
      if (rms <= Math.max(minimum, this.noise * (this.dictation ? 2.5 : 3.5))) {
        // Follow a falling noise floor faster so a quiet first word after
        // a loud background is not compared with stale room levels.
        const adaptation = !this.dictation && rms < this.noise ? 0.07 : 0.03
        this.noise += (rms - this.noise) * adaptation
        this.voiced = 0
      } else {
        this.peak = this.voiced ? Math.max(this.peak, rms) : rms
        this.trough = this.voiced ? Math.min(this.trough, rms) : rms
        this.voiced++
        // Capture gain may briefly suppress all but 60 ms of the next word.
        // Only shorten the attack for a changing, strongly voiced syllable.
        const recovered = recovering && this.voiced >= 3 && this.peak > this.trough * 1.5
        if (recovered || this.voiced >= (this.dictation ? dictationAttack : duplexAttack)) {
          // Duplex interrupts a running turn, so even moderate signals need
          // a changing envelope. Keep manually started dictation more permissive.
          const moderate = this.trough > 0.016
          const steady = this.dictation ? moderate : this.trough > 0.08
          const change = this.dictation ? 1.5 : recovering && moderate ? 1.15 : 1.3
          if (confirmed && (steady || this.peak >= this.trough * change)) {
            this.speaking = true
            return 'start'
          }
          // Allow two more frames for a syllable over a rejected tone.
          // Bound this wait and never learn a rejected tone as room noise.
          if (!confirmed && this.voiced < duplexAttack + 2) return 'level'
          if (confirmed) this.noise = this.trough
          this.voiced = 0
        }
      }
    } else {
      const audible = rms > Math.max(0.002, this.noise * 2)
      this.quiet = audible ? 0 : this.quiet + 1
      this.peak = Math.max(this.peak, rms)
      if (this.dictation || this.peak > 0.016) {
        // Automatic gain control may raise a quiet room's noise floor as soon
        // as speech ends. Require a sustained, low and nearly flat signal.
        if (rms > 0.02 || rms * 2 > this.peak) this.steadyFrames = 0
        else if (!this.steadyFrames || Math.abs(rms - this.steadyLevel) > this.steadyLevel * 0.25) {
          this.steadyLevel = rms
          this.steadyFrames = 1
        } else this.steadyFrames++
      }
      if (this.quiet >= hangover || this.steadyFrames >= hangover) {
        // A stable post-speech noise floor must not immediately trigger
        // another speech start and interrupt the answer to this utterance.
        if (this.steadyFrames >= hangover) this.noise = Math.max(this.noise, this.steadyLevel)
        this.reset()
        return 'end'
      }
    }
    return 'level'
  }
}

export function audioRms(frame: Float32Array) {
  let power = 0
  for (const sample of frame) power += sample * sample
  return Math.sqrt(power / frame.length)
}

function waveformChange(frame: Float32Array, rms: number) {
  if (rms < 0.003) return 0
  let change = 0
  for (let i = 1; i < frame.length; i++) {
    const diff = frame[i] - frame[i - 1]
    change += diff * diff
  }
  return change / (rms * rms * frame.length)
}

// An energy spike alone is not enough to interrupt playback. Check for
// periodicity in a 20 ms mono frame without changing the samples sent to ASR.
function voicingScore(frame: Float32Array, roughness: number): number {
  // Exclude near-DC hum and broadband hiss before the more expensive search.
  if (roughness < 0.0015 || roughness > 1.25) return 0

  // At 16 kHz the lag interval covers approximately 76–444 Hz. A short
  // difference filter reduces the influence of stationary low-frequency fans.
  let best = 0
  for (let lag = 36; lag <= 210; lag += 2) {
    let dot = 0
    let power = 0
    for (let i = lag + 8; i < frame.length; i += 2) {
      const a = frame[i] - 0.6 * frame[i - 8]
      const b = frame[i - lag] - 0.6 * frame[i - lag - 8]
      dot += a * b
      power += a * a + b * b
    }
    if (power > 0) best = Math.max(best, (2 * dot) / power)
    if (best >= strongVoicing) break
  }
  return best
}

// A slammed door or dropped object can ring at a speech-like pitch. Track
// an abrupt onset and veto a decaying tail before it can trigger barge-in.
// Existing speech passes through, and renewed speech can end suppression.
class ImpactDetector {
  private previous = 0
  private age = 0
  private peak = 0
  private sustainedFrames = 0
  private floor = 0
  private trebleFloor = Infinity
  private impactShape = 0
  private previousTreble = Infinity
  private tailShape = 0
  private recovery = 0

  get recovering() {
    return this.age === 0 && this.recovery > 0
  }

  get started() {
    return this.age === 1
  }

  suppress(frame: Float32Array, rms: number, roughness: number, score: number, speaking: boolean) {
    if (this.recovery) this.recovery--
    const previous = this.previous
    this.previous = rms
    if (speaking || rms < 0.003) {
      this.age = 0
      return false
    }
    const lowFrequency = roughness < lowRumble
    // A strike landing near the end of a frame can have a high peak but
    // little average power. Check it before the ringing fills the next frame.
    const suddenPeak =
      previous < 0.006 && rms > 0.008 && frame.some(sample => Math.abs(sample) > 0.12)
    // Group early reflections with the original impact (12 x 20 ms).
    const afterReflections = this.age >= 12
    if (
      (!this.age || afterReflections) &&
      (suddenPeak || rms > 0.04) &&
      rms > previous * 2 &&
      (score < 0.55 || lowFrequency || (rms > 0.17 && rms > previous * 3) || previous < 0.006)
    ) {
      this.age = 1
      this.impactShape = roughness
      this.peak = rms
      this.tailShape = 0
      this.sustainedFrames = 0
      this.floor = Infinity
      this.trebleFloor = this.previousTreble = Infinity
    } else if (!this.age) {
      // Noise suppression can mute a ringing object for a few frames, then
      // bring back the same faint resonance. A new syllable changes shape.
      return (
        this.recovering &&
        rms < this.peak * 0.25 &&
        Math.abs(roughness - this.tailShape) < this.tailShape * 0.1
      )
    } else {
      this.age++
      // A dropped frame at onset must not veto the whole utterance. Look
      // for a fresh run of pitched frames close to the original peak.
      if (rms > this.peak * 1.02) this.sustainedFrames = 0
      this.peak = Math.max(this.peak, rms)
      this.sustainedFrames =
        rms >= this.peak * 0.98 && score >= strongVoicing ? this.sustainedFrames + 1 : 0
    }
    if (this.age < duplexAttack) return false
    // Clipping can make the top of a decaying strike look perfectly flat.
    const sustained = this.peak < 0.5 && this.sustainedFrames >= duplexAttack - 1
    // A syllable above a loud, low-frequency tail may add very little RMS.
    // A second difference isolates its higher frequencies during recovery.
    let power = 0
    for (let i = 2; i < frame.length; i++) {
      const delta = frame[i] - 2 * frame[i - 1] + frame[i - 2]
      power += delta * delta
    }
    const treble = Math.sqrt(power / frame.length)
    const rising = rms > this.floor * 1.5 || treble > Math.max(this.trebleFloor * 2, 0.006)
    const renewed = afterReflections && rising && score >= 0.58 && !lowFrequency
    // A quiet key strike may be followed immediately by a stronger vowel.
    // Release the tail only for a substantial change of both energy and shape.
    const returned =
      this.peak < 0.08 &&
      score >= strongVoicing &&
      rms > previous * 1.8 &&
      roughness > lowRumble &&
      roughness * 3 < this.impactShape
    if (sustained || renewed || returned) {
      this.age = 0
      this.tailShape = 0
      return false
    }
    if (this.age === duplexAttack && this.peak > 0.08) this.recovery = framesPerSecond
    if (score >= strongVoicing) this.tailShape = roughness
    // A single trough between two reflections is not a new noise floor.
    this.floor = Math.min(this.floor, Math.max(rms, previous))
    this.trebleFloor = Math.min(this.trebleFloor, Math.max(treble, this.previousTreble))
    this.previousTreble = treble
    return true
  }
}

// At 16 kHz, half- and one-millisecond differences measure how much
// energy is above the slow periodic background (motors, fans, traffic).
// A pure ringing tone also has a pitch, but almost no spectral spread:
// its squared first-difference ratio approaches its second-difference ratio.
function hasSpeechBand(frame: Float32Array, rms: number, roughness: number) {
  let halfMs = 0
  let oneMs = 0
  let halfEnergy = 0
  let fullEnergy = 0
  let curvature = 0
  for (let i = 16; i < frame.length; i++) {
    const short = frame[i] - frame[i - 8]
    const long = frame[i] - frame[i - 16]
    const second = frame[i] - 2 * frame[i - 1] + frame[i - 2]
    // Normalize each lag using the same sample pairs, including partial onsets.
    halfEnergy += frame[i] * frame[i] + frame[i - 8] * frame[i - 8]
    fullEnergy += frame[i] * frame[i] + frame[i - 16] * frame[i - 16]
    halfMs += short * short
    oneMs += long * long
    curvature += second * second
  }
  const power = rms * rms * (frame.length - 16)
  if (oneMs < fullEnergy * 0.98 && halfMs < halfEnergy * 0.58) return false
  return roughness < 0.037 || roughness * roughness * power < 0.6 * curvature
}

class SpeechEvidence {
  private recent = 0
  private lastLevel = 0
  private lastShape = 0
  private decay = 0

  push(frame: Float32Array, rms: number, roughness: number, voiced: boolean, recovering: boolean) {
    // A fading resonance can stay periodic for several frames. A change
    // in its spectral shape lets a new syllable over the tail through.
    const falling = rms < this.lastLevel * 0.94
    const similar = Math.abs(roughness - this.lastShape) < this.lastShape * 0.5
    this.decay = falling && similar ? this.decay + 1 : 0
    this.lastLevel = rms
    this.lastShape = roughness
    const candidate = voiced && hasSpeechBand(frame, rms, roughness)
    const mask = (1 << duplexAttack) - 1
    this.recent = ((this.recent << 1) | Number(candidate)) & mask
    // Two independent frames in the attack window, or a pitched recovery
    // right after the impact detector observed a new onset.
    const multiple = (this.recent & (this.recent - 1)) !== 0
    return {
      sustained: multiple || (recovering && roughness > lowRumble && roughness < 0.14),
      fading: !recovering && this.decay >= 3,
    }
  }
}

export class SpeechDetector {
  private frames: Float32Array[] = []
  private readonly activity = new SpeechActivity()
  private readonly impact = new ImpactDetector()
  private readonly evidence = new SpeechEvidence()
  private readonly limit: number
  private chunked = false
  private recentVoicing = false
  private strongFramesLeft = 0
  private resolvePause?: () => void

  constructor(seconds: number) {
    this.limit = Math.max(1, Math.min(seconds, 55)) * framesPerSecond
  }

  private get needsLookahead() {
    return (
      !this.activity.active && (this.frames.length < lookaheadFrames || this.activity.hasSignal)
    )
  }

  // The upload can start at once. Only its ordered commit waits for enough
  // actual samples to distinguish a resumed phrase from background noise.
  confirmPause(signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.needsLookahead) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        this.resolvePause = undefined
      }
      const finish = () => {
        cleanup()
        resolve()
      }
      // A stalled microphone is not evidence that the speaker has stopped.
      const timer = setTimeout(() => {
        cleanup()
        reject(new DOMException('Audio frames stopped', 'NotReadableError'))
      }, 1000)
      this.resolvePause = finish
      signal.addEventListener('abort', finish, { once: true })
    })
  }

  push(frame: Float32Array): Detection {
    const rms = audioRms(frame)
    const level = Math.min(1, rms * 9)
    this.frames.push(frame)
    if (!this.activity.active && this.frames.length > lookback) this.frames.shift()
    // Allow one unvoiced frame between syllables, but require at least one
    // strong match within the onset window before stopping an active reply.
    const roughness = waveformChange(frame, rms)
    const score = voicingScore(frame, roughness)
    const suppressed = this.impact.suppress(frame, rms, roughness, score, this.activity.active)
    // Capture processing can spread a strike over several rising frames.
    // Align the windows so the quiet lead-in cannot trigger an early interrupt.
    if (this.impact.started && (roughness < lowRumble || rms > 0.075)) this.activity.reset()
    this.strongFramesLeft =
      score >= strongVoicing ? duplexAttack : Math.max(0, this.strongFramesLeft - 1)
    const voiced = score >= 0.4
    const { sustained, fading } = this.evidence.push(
      frame,
      rms,
      roughness,
      !suppressed && voiced,
      this.impact.recovering
    )
    // A persistent background tone must not keep the microphone turn open.
    const audible =
      !suppressed && (voiced || this.recentVoicing) && (!this.activity.active || sustained)
    const kind = this.activity.push(
      audible ? rms : 0,
      this.strongFramesLeft > 0 && sustained && !fading,
      this.impact.recovering &&
        this.strongFramesLeft >= duplexAttack - 1 &&
        voiced &&
        roughness > lowRumble
    )
    this.recentVoicing = voiced
    if (this.resolvePause && !this.needsLookahead) this.resolvePause()
    if (kind === 'start') return { kind, level }
    if (kind === 'end' || (this.activity.active && this.frames.length >= this.limit)) {
      const frames = this.frames
      this.frames = []
      // A provider's duration limit splits audio, not the user's turn. Keep
      // the detector active until a pause, even across several full chunks.
      this.chunked = kind !== 'end'
      if (this.chunked) return { kind: 'chunk', frames, level }
      // A pause straddling the limit can leave a tail of pure silence.
      return { kind: 'end', frames: frames.length > hangover ? frames : [], level }
    }
    // Partial text is display-only. Limit speculative inference to short prefixes.
    if (
      !this.chunked &&
      this.activity.active &&
      (this.frames.length === 150 || this.frames.length === 450)
    )
      return { kind: 'preview', frames: this.frames.slice(), level }
    return { kind: 'level', level }
  }
}

export function encodeWav(frames: Float32Array[], rate = sampleRate) {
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
  data.setUint32(24, rate, true)
  data.setUint32(28, rate * 2, true)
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
  notify: (event: Detection, confirmPause?: () => Promise<void>) => void,
  failed: () => void
) {
  const context = new AudioContext({ sampleRate })
  let stream: MediaStream | undefined
  let node: AudioWorkletNode | undefined
  const release = () => {
    if (node) {
      node.onprocessorerror = null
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
        // Avoid raising background noise between phrases or during TTS.
        autoGainControl: false,
        channelCount: 1,
      },
    })
    signal.throwIfAborted()
    await context.audioWorklet.addModule(processorUrl)
    signal.throwIfAborted()
    if (!stream.getAudioTracks().some(track => track.readyState === 'live'))
      throw new DOMException('Microphone disconnected', 'NotReadableError')
    const detector = new SpeechDetector(seconds)
    const confirmPause = () => detector.confirmPause(signal)
    node = new AudioWorkletNode(context, 'kcoder-voice-frames', { numberOfOutputs: 0 })
    node.onprocessorerror = failed
    node.port.onmessage = ({ data }) => {
      if (signal.aborted) return
      const event = detector.push(data)
      notify(event, event.kind === 'end' ? confirmPause : undefined)
    }
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', failed, { signal }))
    context.createMediaStreamSource(stream).connect(node)
  } catch (error) {
    signal.removeEventListener('abort', release)
    release()
    throw error
  }
}
