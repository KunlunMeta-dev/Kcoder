import { encodeWav } from './duplexAudio'
import { synthesizeVoice, VoiceServiceError } from './voiceService'

// Local to one reader and one set of speech settings. Never persist selected text
// or replay an old voice after the provider, voice, or speed changes.
export function createSpeechCache() {
  const clips = new Map<string, Blob>()
  let bytes = 0
  return async (text: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    const previous = clips.get(text)
    if (previous) return previous
    const blob = await synthesizeVoice(text, signal)
    signal.throwIfAborted()
    if (bytes + blob.size <= 32 * 1024 * 1024) {
      clips.set(text, blob)
      bytes += blob.size
    }
    return blob
  }
}

// Independently encoded MP3 files may have separate headers and duration tags.
// Decode multi-part exports to a single PCM stream with one WAV header.
export async function buildSpeechFile(
  parts: string[],
  synthesize: typeof synthesizeVoice,
  signal: AbortSignal,
  progress: (part: number) => void
) {
  if (parts.length === 1) return synthesize(parts[0], signal)
  const rate = 24000
  const decoder = new OfflineAudioContext(1, 1, rate)
  const frames: Float32Array[] = []
  let samples = 0
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted()
    progress(index + 1)
    const audio = await synthesize(part, signal)
    signal.throwIfAborted()
    const buffer = await decoder.decodeAudioData(await audio.arrayBuffer())
    signal.throwIfAborted()
    samples += buffer.length
    if (samples * 2 > 64 * 1024 * 1024) throw new VoiceServiceError('too-large')
    const mono = buffer.getChannelData(0)
    if (buffer.numberOfChannels > 1) {
      for (let channel = 1; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel)
        for (let i = 0; i < mono.length; i++) mono[i] += data[i]
      }
      for (let i = 0; i < mono.length; i++) mono[i] /= buffer.numberOfChannels
    }
    frames.push(mono)
  }
  return encodeWav(frames, rate)
}
