import createModule from '../../../third_party/ten-vad/ten_vad.js'
import wasmUrl from '../../../third_party/ten-vad/ten_vad.wasm?url&no-inline'

const hop = 160

export interface VoiceClassifier {
  probability(frame: Float32Array): number
  close(): void
}

// Each capture owns an isolated model, including its recurrent state.
// Reuse one aligned allocation for the handle, two outputs and 10 ms of PCM.
export async function createTenVad(wasmBinary: ArrayBuffer): Promise<VoiceClassifier> {
  const vad = await createModule({ wasmBinary })
  const slot = vad._malloc(12 + hop * 2)
  if (!slot) throw new Error('TEN VAD allocation failed')
  const pcm = slot + 12
  if (vad._ten_vad_create(slot, hop, 0.5) !== 0) {
    vad._free(slot)
    throw new Error('TEN VAD initialization failed')
  }
  const handle = vad.HEAP32[slot / 4]
  let closed = false
  return {
    probability(frame) {
      if (closed || frame.length !== hop * 2) throw new Error('Invalid TEN VAD frame')
      let sum = 0
      for (let offset = 0; offset < frame.length; offset += hop) {
        for (let i = 0; i < hop; i++) {
          vad.HEAP16[pcm / 2 + i] = Math.min(32767, Math.max(-32768, frame[offset + i] * 32768))
        }
        if (vad._ten_vad_process(handle, pcm, hop, slot + 4, slot + 8) !== 0)
          throw new Error('TEN VAD inference failed')
        // The first hop can return -1 while the model warms up.
        const p = vad.HEAPF32[slot / 4 + 1]
        if (!Number.isFinite(p) || p > 1 || p < -1) throw new Error('Invalid TEN VAD probability')
        sum += Math.max(0, p)
      }
      return sum / 2
    },
    close() {
      if (closed) return
      closed = true
      vad._ten_vad_destroy(slot)
      vad._free(slot)
    },
  }
}

export async function loadTenVad(signal: AbortSignal): Promise<VoiceClassifier | undefined> {
  try {
    const response = await fetch(wasmUrl, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
      credentials: 'same-origin',
    })
    if (!response.ok) throw new Error('TEN VAD resource unavailable')
    const model = await createTenVad(await response.arrayBuffer())
    if (!signal.aborted) return model
    model.close()
  } catch {
    if (!signal.aborted) console.warn('TEN VAD unavailable, using local acoustic detection')
  }
}
