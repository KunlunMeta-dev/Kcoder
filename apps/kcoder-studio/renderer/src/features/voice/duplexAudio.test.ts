import { describe, expect, it, vi } from 'vitest'
import { SpeechActivity, SpeechDetector, encodeWav } from './duplexAudio'

describe('dictation speech detector', () => {
  it('recognizes a quiet short word over stable noise without making calls easier to interrupt', () => {
    const levels = [
      ...Array<number>(50).fill(0.012),
      0.029,
      0.041,
      0.038,
      0.035,
      0.041,
      0.038,
      0.036,
      0.041,
      0.04,
      ...Array<number>(42).fill(0.012),
    ]
    const dictation = new SpeechActivity('dictation')
    const call = new SpeechActivity()
    expect(levels.map(level => dictation.push(level)).filter(event => event !== 'level')).toEqual([
      'start',
      'end',
    ])
    expect(levels.some(level => call.push(level) !== 'level')).toBe(false)
  })

  it.each(['dictation', 'duplex'] as const)(
    'ends %s on a low steady hum but keeps changing soft speech',
    mode => {
      const detector = new SpeechActivity(mode)
      for (let i = 0; i < 30; i++) detector.push(i % 2 ? 0.07 : 0.045)
      for (let i = 0; i < 100; i++) expect(detector.push(i % 2 ? 0.007 : 0.014)).toBe('level')
      for (let i = 0; i < 41; i++) expect(detector.push(0.011 + 0.001 * Math.sin(i))).toBe('level')
      expect(detector.push(0.011)).toBe('end')
    }
  )
})

// A periodic frame with the requested RMS. Constant sample buffers represent
// a DC offset, which must not count as a spoken syllable.
function voicedFrame(rms: number, frequency = 250) {
  return Float32Array.from({ length: 320 }, (_, index) => {
    const phase = (2 * Math.PI * frequency * index) / 16000
    return rms * (Math.cos(phase) + Math.sin(phase))
  })
}

describe('duplex speech detector', () => {
  it.each(['fan', 'motor', 'keys', 'bell', 'beep', 'desk'] as const)(
    'does not trigger for %s but accepts speech immediately afterwards',
    kind => {
      const detector = new SpeechDetector(55)
      let seed = 1174
      const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 31 - 1
      const events: string[] = []
      let previous = 0
      for (let frame = 0; frame < 64; frame++) {
        const samples = Float32Array.from({ length: 320 }, (_, i) => {
          const t = (frame * 320 + i) / 16000
          const tone = (hz: number) => Math.sin(2 * Math.PI * hz * t)
          const noise = random()
          previous = previous * 0.97 + 0.16 * noise
          switch (kind) {
            case 'fan':
              return (
                (0.04 * tone(98) +
                  0.023 * tone(196) +
                  0.013 * tone(294) +
                  0.014 * noise +
                  0.012 * previous) *
                (0.8 + 0.25 * tone(2))
              )
            case 'motor':
              return (
                (0.055 * tone(140) + 0.012 * tone(280) + 0.006 * tone(420)) *
                Math.min(1, t / 0.14) *
                (0.8 + 0.16 * tone(3))
              )
            case 'keys':
              return (
                (0.05 * tone(1200) +
                  0.03 * tone(440) +
                  0.025 * tone(2512) +
                  0.056 * noise * Math.exp(-(t % 0.136) / 0.009)) *
                Math.exp(-(t % 0.136) / 0.039)
              )
            case 'bell':
              return (
                (0.05 * tone(854) + 0.02 * tone(1520)) *
                Math.exp(-(t % 0.25) / 0.15) *
                Math.min(1, (t % 0.25) / 0.03)
              )
            case 'beep':
              return 0.04 * tone(750) * Math.min(1, t / 0.08)
            case 'desk':
              return (
                (0.032 * tone(220) + 0.012 * tone(512) + 0.008 * noise) *
                Math.exp(-(t % 0.25) / 0.06)
              )
          }
        })
        events.push(detector.push(samples).kind)
      }
      expect(events.filter(kind => kind !== 'level')).toEqual([])
      const speech = [0.012, 0.025, 0.044, 0.033, 0.027, 0.018, 0.009]
      const words = speech.map((level, i) => detector.push(voicedFrame(level, 270 + i * 10)).kind)
      expect(words).toContain('start')
    }
  )

  it('allows a gain-compressed word after a strike without lowering the normal onset threshold', () => {
    const events = (recovering: boolean) => {
      const gate = new SpeechActivity()
      return [0.021, 0.023, 0.025, 0.024, 0.023].map(level => gate.push(level, true, recovering))
    }
    expect(events(false)).not.toContain('start')
    expect(events(true)).toContain('start')
  })

  it('rejects a low mechanical tone even when the level rises inside the frame', () => {
    for (const hz of [145, 175, 211, 232, 238]) {
      const detector = new SpeechDetector(55)
      let seed = 211
      let previous = 0
      const wave = Float32Array.from({ length: 320 * 63 }, (_, i) => {
        const t = i / 16000
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        previous = 0.72 * previous + 0.54 * (seed / 2 ** 31 - 1)
        const tone = (frequency: number) => Math.sin(2 * Math.PI * frequency * t)
        const sound = tone(hz) + 0.22 * tone(hz * 2.94) + 0.1 * previous
        return 0.034 * sound * Math.min(t / 0.4, 1) * (0.83 - 0.17 * tone(3))
      })
      for (let i = 0; i < wave.length; i += 320)
        expect(detector.push(wave.subarray(i, i + 320)).kind).toBe('level')
    }
  })

  it('ends speech over a continuous motor sound and confirms the pause', async () => {
    const detector = new SpeechDetector(55)
    const events = [0.012, 0.022, 0.038, 0.031, 0.023].map(
      level => detector.push(voicedFrame(level)).kind
    )
    expect(events).toContain('start')
    const resolved = vi.fn()
    for (let i = 0; i < 95; i++) {
      const noise = voicedFrame(0.04 + 0.008 * Math.sin(i / 3), 135)
      const event = detector.push(noise)
      if (event.kind === 'end')
        void detector.confirmPause(new AbortController().signal).then(resolved)
      expect(event.kind).not.toBe('start')
    }
    await Promise.resolve()
    expect(resolved).toHaveBeenCalledOnce()
  })

  it('recognizes a sustained voice after a short dip in the initial capture', () => {
    const detector = new SpeechDetector(55)
    const levels = [0.098, 0.14, 0.105, 0.139, 0.14, 0.143, 0.141, 0.142, 0.142, 0.141, 0.143]
    const events = [...levels, ...Array<number>(165).fill(0.14), ...Array<number>(45).fill(0.007)]
      .map(level => detector.push(voicedFrame(level, 450)).kind)
      .filter(event => event !== 'level')
    expect(events).toEqual(['start', 'preview', 'end'])
  })

  it('waits for the decay when capture processing ramps up a ringing impact', () => {
    const detector = new SpeechDetector(55)
    // The first two frames are pitched and below the impact threshold.
    // They must not finish the speech attack before the delayed peak decays.
    for (const level of [0.015, 0.075, 0.322, 0.396, 0.31, 0.23, 0.17, 0.13, 0.085, 0.04, 0.015]) {
      const frame = Float32Array.from(
        { length: 320 },
        (_, i) => level * Math.SQRT2 * Math.sin((2 * Math.PI * 1000 * i) / 16000)
      )
      expect(detector.push(frame).kind).toBe('level')
    }
    const speech = [0.011, 0.009, 0.017, 0.024, 0.03, 0.026, 0.022, 0.015, 0.01]
    expect(speech.map(level => detector.push(voicedFrame(level, 350)).kind)).toContain('start')
  })

  it('hears a short word attenuated by automatic gain after a clipped strike', () => {
    const detector = new SpeechDetector(55)
    for (const level of [0.15, 0.77, 0.78, 0.78, 0.78, 0.77, 0.72, 0.5, 0.2, 0.06, 0, 0, 0]) {
      const frame = voicedFrame(level, 850).map(value => Math.max(-1, Math.min(value, 1)))
      expect(detector.push(frame).kind).toBe('level')
    }
    const speech = [0.007, 0.017, 0.02, 0.007]
    expect(speech.map(level => detector.push(voicedFrame(level, 700)).kind)).toContain('start')
  })

  it('distinguishes a single trough between reflections from a syllable over the tail', () => {
    const detector = new SpeechDetector(55)
    const tail = [
      0.35, 0.32, 0.25, 0.21, 0.18, 0.15, 0.12, 0.11, 0.1, 0.09, 0.08, 0.07, 0.06, 0.025, 0.055,
      0.051, 0.047, 0.042, 0.04, 0.038, 0.037,
    ]
    for (const level of tail) expect(detector.push(voicedFrame(level, 350)).kind).toBe('level')
    // A higher harmonic enters while total power continues to fall.
    const syllable = [0.032, 0.03, 0.027, 0.024, 0.02, 0.016, 0.012]
    const events = syllable.map(level => {
      const harmonic = voicedFrame(0.009, 2800)
      return detector.push(voicedFrame(level, 350).map((value, i) => value + harmonic[i])).kind
    })
    expect(events).toContain('start')
  })

  it('rejects a resonance that fades back in after a brief gap in the capture', () => {
    const detector = new SpeechDetector(55)
    const levels = [
      0.4, 0.39, 0.3, 0.2, 0.11, 0.05, 0.03, 0.011, 0, 0, 0, 0.004, 0.013, 0.013, 0.012, 0.007,
    ]
    for (const level of levels) expect(detector.push(voicedFrame(level, 1200)).kind).toBe('level')
    const speech = [0.007, 0.018, 0.029, 0.016, 0.008]
    expect(speech.map(level => detector.push(voicedFrame(level, 650)).kind)).toContain('start')
  })

  it('does not reclassify a loud vowel as a second impact when the gain rebounds', () => {
    const detector = new SpeechDetector(55)
    const impact = [
      0.6, 0.61, 0.58, 0.52, 0.44, 0.35, 0.3, 0.22, 0.19, 0.15, 0.1, 0.07, 0.05, 0.017, 0.008,
    ]
    for (const level of impact) expect(detector.push(voicedFrame(level, 200)).kind).toBe('level')
    const vowel = [0.132, 0.346, 0.35, 0.201, 0.06, 0.025]
    expect(vowel.map(level => detector.push(voicedFrame(level, 850)).kind)).toContain('start')
  })

  it('keeps an ongoing utterance together across a loud impact', () => {
    const detector = new SpeechDetector(55)
    const levels = [
      0.01, 0.02, 0.035, 0.027, 0.018, 0.6, 0.25, 0.14, 0.06, 0.03, 0.02, 0.035, 0.025,
    ]
    const events = [...levels, ...Array<number>(43).fill(0)].map(level =>
      detector.push(voicedFrame(level))
    )
    expect(events.filter(event => event.kind !== 'level').map(event => event.kind)).toEqual([
      'start',
      'end',
    ])
    const end = events.find(event => event.kind === 'end')
    expect(end?.frames[5]?.[0]).toBeCloseTo(0.6)
  })

  it.each([0, 64, 176, 304])('rejects a loud impact and its ringing at frame offset %i', offset => {
    const detector = new SpeechDetector(55)
    let seed = 2135
    for (let i = 0; i < 85; i++) {
      const frame = Float32Array.from({ length: 320 }, (_, j) => {
        const t = ((i - 5) * 320 + j - offset) / 16_000
        if (t < 0) return 0
        seed = (1664525 * seed + 1013904223) >>> 0
        const strike = ((seed / 4294967296) * 2 - 1) * Math.exp(-t / 0.016)
        const ring = Math.sin(2 * Math.PI * 165 * t) * Math.exp(-t / 0.15)
        return Math.max(-1, Math.min(1, 0.9 * (strike + ring)))
      })
      expect(detector.push(frame).kind).toBe('level')
    }
    const speech = Array.from(
      { length: 9 },
      (_, i) => detector.push(voicedFrame(i % 2 ? 0.018 : 0.01)).kind
    )
    expect(speech.filter(event => event === 'start')).toHaveLength(1)
  })

  it('rejects the short background noise burst that previously interrupted playback', () => {
    let seed = 8517
    const detector = new SpeechDetector(55)
    for (let f = 0; f < 60; f++) {
      const frame = Float32Array.from({ length: 320 }, () => {
        seed = (1664525 * seed + 1013904223) >>> 0
        return f >= 5 && f < 18 ? (((seed / 4294967296) * 2 - 1) * 1100) / 32768 : 0
      })
      expect(detector.push(frame).kind).toBe('level')
    }
    const speech = Array.from(
      { length: 5 },
      (_, i) => detector.push(voicedFrame(i % 2 ? 0.03 : 0.01)).kind
    )
    expect(speech.at(-1)).toBe('start')
  })

  it.each(['hum', 'hiss', 'dc'])('does not interrupt for a continuous %s', kind => {
    const detector = new SpeechDetector(55)
    for (let f = 0; f < 80; f++) {
      const frame = Float32Array.from({ length: 320 }, (_, i) => {
        if (kind === 'dc') return 0.12
        const hz = kind === 'hum' ? 60 : 5200
        return 0.045 * Math.sin((2 * Math.PI * hz * (f * 320 + i)) / 16000)
      })
      expect(detector.push(frame).kind).toBe('level')
    }
  })
  it('waits for actual microphone frames and a pending onset before committing a fast transcript', async () => {
    vi.useFakeTimers()
    try {
      const detector = new SpeechDetector(55)
      const feed = (level: number) => detector.push(voicedFrame(level)).kind
      for (let i = 0; i < 15; i++) feed(0.1)
      for (let i = 0; i < 41; i++) feed(0)
      expect(feed(0)).toBe('end')
      const settled = vi.fn()
      const ready = detector.confirmPause(new AbortController().signal).then(settled)
      await vi.advanceTimersByTimeAsync(250)
      expect(settled).not.toHaveBeenCalled()
      for (let i = 0; i < 5; i++) feed(0)
      for (let i = 0; i < 4; i++) feed(0.1)
      await Promise.resolve()
      expect(settled).not.toHaveBeenCalled()
      expect(feed(0.1)).toBe('start')
      await ready
      expect(settled).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not treat a stalled microphone as silence and releases a cancelled pause check', async () => {
    vi.useFakeTimers()
    try {
      const detector = new SpeechDetector(55)
      const controller = new AbortController()
      const stalled = expect(detector.confirmPause(controller.signal)).rejects.toMatchObject({
        name: 'NotReadableError',
      })
      await vi.advanceTimersByTimeAsync(1000)
      await stalled
      const pending = detector.confirmPause(controller.signal)
      controller.abort()
      await pending
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('detects a quiet, varying voice above a low noise floor and keeps its first syllable', () => {
    const detector = new SpeechDetector(55)
    const levels = [
      ...Array<number>(40).fill(0.0003),
      0.0048,
      0.0079,
      0.0083,
      0.0085,
      0.0082,
      0.0086,
      0.0096,
      ...Array<number>(60).fill(0.0038),
      ...Array<number>(60).fill(0.0003),
    ]
    const events = levels.map(level => detector.push(voicedFrame(level)))
    expect(events.filter(event => event.kind !== 'level').map(event => event.kind)).toEqual([
      'start',
      'end',
    ])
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
    expect(levels.some(level => detector.push(voicedFrame(level)).kind === 'start')).toBe(false)
  })

  it('does not treat elevated room noise after a pause as an immediate interruption', () => {
    const detector = new SpeechDetector(55)
    const events: string[] = []
    for (let i = 0; i < 140; i++) {
      const event = detector.push(voicedFrame(i < 30 ? 0.11 : 0.018))
      if (event.kind !== 'level') events.push(event.kind)
    }
    expect(events).toEqual(['start', 'end'])
  })

  it('retains the start of speech, ignores clicks and ends after a pause', () => {
    const detector = new SpeechDetector(55)
    const events: string[] = []
    const feed = (level: number, count: number) => {
      for (let i = 0; i < count; i++) {
        const event = detector.push(voicedFrame(level))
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
  it('splits long speech into bounded uploads but emits only one start and one end', async () => {
    const detector = new SpeechDetector(1)
    const events = Array.from({ length: 152 }, (_, i) =>
      detector.push(voicedFrame(i < 110 ? 0.1 : 0))
    ).filter(event => event.kind !== 'level')
    expect(events.map(event => event.kind)).toEqual(['start', 'chunk', 'chunk', 'chunk', 'end'])
    const chunk = events[1]
    if (chunk.kind !== 'chunk') throw Error()
    expect(events.at(-1)).toMatchObject({ kind: 'end', frames: [] })
    expect(
      events.filter(event => event.kind === 'chunk').every(event => event.frames.length === 50)
    ).toBe(true)
    const wav = encodeWav(chunk.frames)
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
