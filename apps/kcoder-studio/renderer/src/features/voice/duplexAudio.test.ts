import { describe, expect, it } from 'vitest'
import { SpeechDetector, encodeWav } from './duplexAudio'

describe('duplex speech detector', () => {
  it('detects a quiet, varying voice above a low noise floor and keeps its first syllable', () => {
    const detector = new SpeechDetector(55)
    const levels = [
      ...Array<number>(40).fill(0.0003),
      0.0048, 0.0079, 0.0083, 0.0085, 0.0082, 0.0086, 0.0096,
      ...Array<number>(60).fill(0.0038),
      ...Array<number>(60).fill(0.0003),
    ]
    const events = levels.map(level => detector.push(new Float32Array(320).fill(level)))
    expect(events.filter(event => event.kind !== 'level').map(event => event.kind)).toEqual(['start', 'end'])
    const end = events.find(event => event.kind === 'end')
    expect(end?.frames.length).toBeGreaterThan(100)
    expect(end?.frames.some(frame => Math.abs(frame[0] - 0.0048) < 0.00001)).toBe(true)
  })

  it('does not interrupt playback for steady low hum, a click or a brief pulse', () => {
    const detector = new SpeechDetector(55)
    const levels = [
      ...Array<number>(60).fill(0.0003),
      ...Array.from({ length: 150 }, (_, index) => 0.008 + (index % 3) * 0.0002),
      0.2,
      ...Array<number>(50).fill(0.008),
      ...Array<number>(4).fill(0.08),
      ...Array<number>(50).fill(0.008),
    ]
    expect(levels.some(level => detector.push(new Float32Array(320).fill(level)).kind === 'start')).toBe(false)
  })

  it('retains the start of speech, ignores clicks and ends after a pause', () => {
    const detector = new SpeechDetector(55)
    const events: string[] = []
    const feed = (level: number, count: number) => {
      for (let i = 0; i < count; i++) {
        const event = detector.push(new Float32Array(320).fill(level))
        if (event.kind !== 'level') events.push(event.kind)
      }
    }
    feed(0.002, 30)
    feed(0.2, 2)
    feed(0, 30)
    expect(events).toEqual([])
    feed(0.12, 24)
    feed(0.002, 20)
    expect(events).toEqual(['start'])
    feed(0.12, 10)
    feed(0, 60)
    expect(events).toEqual(['start', 'end'])
  })
  it('bounds continuous speech and starts a fresh segment', async () => {
    const detector = new SpeechDetector(1)
    const frames = Array.from({ length: 55 }, () => detector.push(new Float32Array(320).fill(0.1)))
    const end = frames.find(event => event.kind === 'end')
    expect(end?.kind).toBe('end')
    if (end?.kind !== 'end') throw Error()
    const wav = encodeWav(end.frames)
    expect(wav.type).toBe('audio/wav')
    expect(wav.size).toBe(32000 + 44)
    const bytes = await new Promise<DataView>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(new DataView(reader.result as ArrayBuffer))
      reader.onerror = reject
      reader.readAsArrayBuffer(wav)
    })
    expect(bytes.getUint32(24, true)).toBe(16000)
  })
})
