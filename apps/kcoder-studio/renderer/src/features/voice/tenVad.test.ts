import { coughBurst } from '../../../e2e/fixtures/coughBurst'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SpeechDetector } from './duplexAudio'
import { createTenVad } from './tenVad'

const wasm = readFileSync('third_party/ten-vad/ten_vad.wasm')
const phrase = readFileSync('e2e/fixtures/voice-hello.s16le')

it.each(['model', 'fallback'] as const)(
  'keeps a reply through cough-like bursts with %s and accepts the next word',
  async mode => {
    for (const [decay, pitch, gain] of [
      [0.11, 180, 1],
      [0.18, 220, 0.3],
      [0.27, 140, 0.1],
      [0.25, 155, 0.0625],
    ]) {
      const vad = mode === 'model' ? await createTenVad(Uint8Array.from(wasm).buffer) : undefined
      try {
        const detector = new SpeechDetector(55)
        const pcm = new Float32Array(16000 * 3)
        const burst = coughBurst(decay, pitch, gain)
        pcm.set(burst, 6400)
        pcm.set(burst, 12800 + 130)
        const onset = 19200
        for (let i = 0; i < phrase.length / 2; i++)
          pcm[onset + i] = phrase.readInt16LE(i * 2) / 32768
        const events: string[] = []
        for (let i = 0; i < pcm.length; i += 320) {
          const frame = pcm.subarray(i, i + 320)
          const event = detector.push(frame, vad?.probability(frame), true)
          if (i < onset) expect(event.kind).toBe('level')
          if (event.kind !== 'level') events.push(event.kind)
        }
        expect(events).toEqual(['start', 'end'])
      } finally {
        vad?.close()
      }
    }
  }
)

describe('bundled TEN VAD', () => {
  it('uses the pinned offline Web build and ships its notices', () => {
    const inventory = readFileSync('public/licenses/ten-vad/UPSTREAM.txt', 'utf8')
    for (const name of ['ten_vad.js', 'ten_vad.wasm']) {
      const hash = createHash('sha256')
        .update(readFileSync('third_party/ten-vad/' + name))
        .digest('hex')
      expect(inventory).toContain(hash + '  ' + name)
    }
    for (const name of ['LICENSE', 'NOTICES'])
      expect(readFileSync('public/licenses/ten-vad/' + name + '.txt').length).toBeGreaterThan(100)
  })

  it('recognizes a short interruption across microphone frame boundaries', async () => {
    for (const offset of [0, 16, 128, 192, 304]) {
      const vad = await createTenVad(Uint8Array.from(wasm).buffer)
      const detector = new SpeechDetector(55)
      try {
        const pcm = new Float32Array(16000 * 4)
        for (const onset of [1600, 26000]) {
          for (let i = 0; i < 6400; i++) pcm[onset + offset + i] = phrase.readInt16LE(i * 2) / 32768
        }
        const events: string[] = []
        for (let i = 0; i < pcm.length; i += 320) {
          const frame = pcm.subarray(i, i + 320)
          const event = detector.push(frame, vad.probability(frame), i > 22000)
          if (event.kind !== 'level') events.push(event.kind)
        }
        expect(events).toEqual(['start', 'end', 'start', 'end'])
      } finally {
        vad.close()
      }
    }
  })

  it.each(['impact', 'motor', 'bell', 'drill', 'clicks', 'steady', 'hiss'])(
    'ignores %s during a reply and retains the following short phrase',
    async kind => {
      const vad = await createTenVad(Uint8Array.from(wasm).buffer)
      const detector = new SpeechDetector(55)
      const feed = (frame: Float32Array) => detector.push(frame, vad.probability(frame), true)
      let seed = 43
      const silence = new Float32Array(320)
      try {
        for (let frame = 0; frame < 110; frame++) {
          const samples = Float32Array.from({ length: 320 }, (_, i) => {
            const t = (frame * 320 + i) / 16000 - 0.36
            if (t < 0) return 0
            const tone = (hz: number) => Math.sin(2 * Math.PI * hz * t)
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
            const n = seed / 2 ** 31 - 1
            switch (kind) {
              case 'impact':
                return (
                  0.6 * n * Math.exp(-t / 0.02) +
                  (0.5 * tone(250) + 0.26 * tone(285.75) + 0.07 * tone(675)) * Math.exp(-t / 0.21)
                )
              case 'motor':
                return 0.1 * tone(301) + 0.06 * n
              case 'bell':
                return (
                  (0.16 * tone(350) + 0.1 * tone(740) + 0.05 * tone(1260)) *
                  Math.exp(-(t % 0.52) / 0.21)
                )
              case 'drill':
                return (
                  (0.12 * tone(250) + 0.09 * tone(500) + 0.06 * tone(1000) + 0.01 * n) *
                  (0.7 + 0.3 * tone(7))
                )
              case 'clicks':
                return (0.16 * n + 0.23 * tone(173)) * Math.exp(-(t % 0.14) / 0.018)
              case 'steady':
                return 0.2 * tone(350)
              default:
                return 0.14 * n
            }
          })
          expect(feed(samples).kind).toBe('level')
        }
        const frames = Array.from({ length: 35 }, (_, i) =>
          Float32Array.from(
            { length: 320 },
            (_, j) => phrase.readInt16LE(2 * (i * 320 + j)) / 32768
          )
        )
        const events = [...frames, ...Array<Float32Array>(65).fill(silence)].map(feed)
        expect(events.filter(e => e.kind !== 'level').map(e => e.kind)).toEqual(['start', 'end'])
        const end = events.find(e => e.kind === 'end')
        expect(end?.kind === 'end' && end.frames.includes(frames[0])).toBe(true)
      } finally {
        vad.close()
      }
      vad.close()
      expect(() => vad.probability(silence)).toThrow()
    }
  )
})
