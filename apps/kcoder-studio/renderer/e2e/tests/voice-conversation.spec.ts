import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { coughBurst } from '../fixtures/coughBurst'

// First 700 ms of "Hello assistant please stop now" (FFmpeg flite, slt,
// mono signed 16-bit PCM at 16 kHz). A sine wave must not count as speech.
const phrase = readFileSync(new URL('../fixtures/voice-hello.s16le', import.meta.url)).toString(
  'base64'
)

type VoiceTestWindow = typeof window & {
  voiceTest: {
    audio?: HTMLMediaElement
    speak(seconds?: number, roomLevel?: number): void
    noise(impact?: boolean): Promise<void>
    background(): Promise<void>
    cough(samples: number[]): Promise<void>
    release(): MediaStreamTrackState
  }
}

function silentWav(seconds: number) {
  const audio = Buffer.alloc(44 + 16000 * 2 * seconds)
  audio.write('RIFF')
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.write('WAVEfmt ', 8)
  audio.writeUInt32LE(16, 16)
  audio.writeUInt16LE(1, 20)
  audio.writeUInt16LE(1, 22)
  audio.writeUInt32LE(16000, 24)
  audio.writeUInt32LE(32000, 28)
  audio.writeUInt16LE(2, 32)
  audio.writeUInt16LE(16, 34)
  audio.write('data', 36)
  audio.writeUInt32LE(audio.length - 44, 40)
  return audio
}

test('dictation respects a short pause and transcribes once after speech without submitting', async ({
  page,
}) => {
  const verifyModel = await duplexMicrophone(page)
  let requests = 0
  await page.route('**/api/voice/capabilities', route =>
    route.fulfill({ json: { asr: true, tts: false, asrMaxRecordingSeconds: 55 } })
  )
  await page.route('**/api/voice/transcribe', route => {
    requests++
    expect(route.request().postDataBuffer()?.length).toBeGreaterThan(0)
    return route.fulfill({ json: { text: 'Dictated text' } })
  })
  await page.goto('/e2e/fixtures/reference-panels.html?panel=composer-actions&voice=true&locale=en')
  await page.getByTestId('composer-voice-input').click()
  const panel = page.getByTestId('voice-live-panel')
  await expect(panel).toContainText('Pause for 1s')
  await expect(panel).toContainText('55s max')
  const start = Date.now()
  await page.evaluate(() => {
    const mic = (window as VoiceTestWindow).voiceTest
    mic.speak(0.4)
    setTimeout(() => mic.speak(0.4), 700)
  })
  await expect(page.getByTestId('chat-message-input')).toContainText('Dictated text', {
    timeout: 5000,
  })
  expect(Date.now() - start).toBeGreaterThan(1550)
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('ended')
  await expect(panel).not.toBeVisible()
  await expect(page.getByTestId('voice-turns')).toHaveText('0')
  expect(requests).toBe(1)
  verifyModel()
})

async function duplexMicrophone(page: Page, seconds = 55) {
  const errors: string[] = []
  page.on('console', message => {
    if (message.text().includes('TEN VAD')) errors.push(message.text())
  })
  const models: number[] = []
  page.on('response', response => {
    if (
      response.url().includes('ten_vad.wasm') &&
      response.headers()['content-type']?.includes('application/wasm')
    )
      models.push(response.status())
  })

  await page.addInitScript(encoded => {
    const pcm = new Int16Array(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)).buffer)
    let input: AudioContext
    let gain: GainNode
    let track: MediaStreamTrack
    let destination: MediaStreamAudioDestinationNode
    const playBuffer = (buffer: AudioBuffer) => {
      const source = input.createBufferSource()
      source.buffer = buffer
      source.connect(destination)
      return new Promise<void>(resolve => {
        source.onended = () => resolve()
        source.start()
      })
    }
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async (constraints: MediaStreamConstraints) => {
        if (typeof constraints.audio === 'object') {
          document.body.dataset.gain = String(constraints.audio.autoGainControl)
        }
        document.body.dataset.microphones = String(
          Number(document.body.dataset.microphones ?? 0) + 1
        )
        input = new AudioContext()
        destination = input.createMediaStreamDestination()
        gain = input.createGain()
        gain.gain.value = 0
        const tone = input.createOscillator()
        tone.connect(gain).connect(destination)
        tone.start()
        track = destination.stream.getAudioTracks()[0]
        return destination.stream
      },
    })
    Object.assign(window, {
      voiceTest: {
        background() {
          const rate = input.sampleRate
          const buffer = input.createBuffer(1, rate * 3, rate)
          const samples = buffer.getChannelData(0)
          for (let i = 0; i < rate * 2; i++) {
            const t = i / rate
            const wave = (hz: number) => Math.sin(2 * Math.PI * hz * t)
            samples[i] =
              t < 0.8
                ? (0.05 * wave(140) + 0.01 * wave(280)) * (0.8 + 0.17 * wave(3))
                : 0.04 * wave(750) * Math.min(1, (t - 0.8) / 0.08)
          }
          return playBuffer(buffer)
        },
        cough(samples: number[]) {
          // Two different frame alignments, then enough silence for a false onset to reach ASR.
          const buffer = input.createBuffer(1, 32000, 16000)
          buffer.getChannelData(0).set(samples)
          buffer.getChannelData(0).set(samples, 6530)
          return playBuffer(buffer)
        },
        noise(impact = false) {
          const buffer = input.createBuffer(1, Math.floor(input.sampleRate * 1.5), input.sampleRate)
          const samples = buffer.getChannelData(0)
          let seed = 8517
          for (let i = 0; i < input.sampleRate * (impact ? 1.3 : 0.32); i++) {
            seed = (1664525 * seed + 1013904223) >>> 0
            const random = (seed / 4294967296) * 2 - 1
            const time = i / input.sampleRate
            // A close impact followed by a pitched, decaying room resonance.
            samples[i] = impact
              ? 0.6 * random * Math.exp(-time / 0.02) +
                0.8 * Math.sin(2 * Math.PI * 165 * time) * Math.exp(-time / 0.17)
              : random * 0.065
          }
          return playBuffer(buffer)
        },
        speak(duration = 0.5, roomLevel = 0) {
          const now = input.currentTime
          const source = input.createBufferSource()
          const buffer = input.createBuffer(1, pcm.length, 16000)
          buffer.copyToChannel(
            Float32Array.from(pcm, sample => sample / 32768),
            0
          )
          source.buffer = buffer
          source.loop = true
          source.connect(destination)
          source.start(now)
          source.stop(now + duration)
          gain.gain.setValueAtTime(roomLevel, now + duration)
        },
        release() {
          return track.readyState
        },
      },
    })
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = async function () {
      const mic = (window as VoiceTestWindow).voiceTest
      const from = this.currentTime
      await play.call(this)
      if (this === mic.audio) document.body.dataset.resumedAt = String(from)
      mic.audio = this
      document.body.dataset.playing = 'yes'
      this.addEventListener(
        'pause',
        () => {
          document.body.dataset.paused = 'yes'
        },
        { once: true }
      )
    }
  }, phrase)
  await page.route('**/api/voice/capabilities', route =>
    route.fulfill({ json: { asr: true, tts: true, asrMaxRecordingSeconds: seconds } })
  )
  const audio = silentWav(8)
  await page.route('**/api/voice/speech', route => {
    expect(route.request().postDataJSON().text).toBe('First sentence. '.repeat(4).trim())
    return route.fulfill({ body: audio, contentType: 'audio/wav' })
  })
  return () => {
    expect(models).toEqual([200])
    expect(errors).toEqual([])
  }
}

async function startDuplex(page: Page, fresh = false, splitReply = false) {
  await page.goto(
    '/e2e/fixtures/reference-panels.html?panel=composer-actions&voice=true&locale=en&fresh=' +
      fresh +
      (splitReply ? '&splitReply' : '')
  )
  await page.getByTestId('voice-duplex-toggle').click()
  await page.getByRole('button', { name: 'Start call' }).click()
  const panel = page.getByTestId('voice-live-panel')
  await expect(panel).toContainText('Listening')
  return panel
}

test('a missing TEN model leaves microphone capture usable and releasable', async ({ page }) => {
  await duplexMicrophone(page)
  let blocked = 0
  await page.route('**/ten_vad.wasm*', route => {
    if (route.request().resourceType() !== 'fetch') return route.continue()
    blocked++
    return route.abort()
  })
  let uploads = 0
  await page.route('**/api/voice/transcribe', route =>
    route.fulfill({ json: { text: 'Fallback ' + ++uploads } })
  )
  const panel = await startDuplex(page)
  expect(blocked).toBe(1)
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak(0.7))
  await expect(page.getByTestId('voice-text')).toHaveText('Fallback 1')
  await panel.getByRole('button', { name: 'End call' }).click()
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('ended')
  expect(uploads).toBe(1)
})

test('the first voice question opens a task without typing, keeps the microphone and reads 64 then 100 characters', async ({
  page,
}) => {
  await duplexMicrophone(page)
  let uploads = 0
  const clips: number[] = []
  await page.route('**/api/voice/transcribe', route =>
    route.fulfill({ json: { text: 'Speech ' + ++uploads } })
  )
  await page.route('**/api/voice/speech', route => {
    clips.push(Array.from(route.request().postDataJSON().text).length)
    return route.fulfill({ body: silentWav(4), contentType: 'audio/wav' })
  })
  const panel = await startDuplex(page, true)
  const talk = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await talk()
  await expect(page.getByTestId('voice-text')).toHaveText('Speech 1')
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  await expect.poll(() => clips).toEqual([64, 100])
  await page.getByTestId('voice-resolve-thread').click()
  await expect(page.locator('body')).toHaveAttribute('data-gain', 'false')
  await expect(panel).toBeVisible()
  await talk()
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  await expect(page.getByTestId('voice-text')).toHaveText('Speech 2')
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  await expect(page.locator('body')).toHaveAttribute('data-microphones', '1')
  await panel.getByRole('button', { name: 'End call' }).click()
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('ended')
})

test('each clip plays once when history splits the reply during the middle clip', async ({
  page,
}) => {
  await duplexMicrophone(page)
  const parts = ['甲'.repeat(64), '乙'.repeat(100), '丙']
  const requests: string[] = []
  await page.route('**/api/voice/transcribe', route => route.fulfill({ json: { text: 'Test' } }))
  await page.route('**/api/voice/speech', route => {
    const text = route.request().postDataJSON().text
    requests.push(text)
    const seconds = [0.25, 1, 0.5][parts.indexOf(text)]
    return route.fulfill({ body: silentWav(seconds), contentType: 'audio/wav' })
  })
  const panel = await startDuplex(page, false, true)
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      const record = (name: string) => {
        const data = document.body.dataset
        data.clipTrace = (data.clipTrace ?? '') + name
      }
      this.addEventListener(
        'playing',
        () => {
          const duration = this.duration
          record('p' + duration)
          this.addEventListener('ended', () => record('e' + duration), { once: true })
        },
        { once: true }
      )
      return play.call(this)
    }
    ;(window as VoiceTestWindow).voiceTest.speak()
  })
  const body = page.locator('body')
  await expect(body).toHaveAttribute('data-clip-trace', 'p0.25e0.25p1')
  await page.getByTestId('voice-split-reply').click()
  await expect(body).toHaveAttribute('data-clip-trace', 'p0.25e0.25p1e1p0.5e0.5')
  expect(requests).toEqual(parts)
  await panel.getByRole('button', { name: 'End call' }).click()
})

test('a gap in a long utterance clears its queue without editing the composer', async ({
  page,
}) => {
  await duplexMicrophone(page, 1)
  let uploads = 0
  let next = false
  await page.route('**/api/voice/transcribe', route => {
    uploads++
    return uploads === 2
      ? route.fulfill({ status: 502, json: { code: 'VOICE_ASR_NO_RESULT' } })
      : route.fulfill({ json: { text: next ? 'Only this' : 'Do not send' } })
  })
  const panel = await startDuplex(page)
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak(2.45))
  await expect(panel).toContainText('The call is still active')
  await expect(page.getByTestId('voice-turns')).toHaveText('0')
  await expect(page.getByTestId('chat-message-input')).toHaveText('')
  expect(uploads).toBe(2)
  next = true
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak(0.4))
  await expect(page.getByTestId('voice-text')).toHaveText('Only this')
  await expect(page.getByTestId('voice-turns')).toHaveText('1')
  await panel.getByRole('button', { name: 'End call' }).click()
})

test('duplex captures a second utterance during actual playback, interrupts and releases the microphone', async ({
  page,
}) => {
  await duplexMicrophone(page)
  let utterances = 0
  await page.route('**/api/voice/transcribe', route => {
    const bytes = route.request().postDataBuffer()!
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
    expect(bytes.readUInt32LE(24)).toBe(16000)
    return route.fulfill({ json: { text: 'Speech ' + ++utterances } })
  })
  const panel = await startDuplex(page)
  const caption = panel.getByRole('log', { name: 'Live captions' })
  await expect(caption).toBeVisible()
  await expect(panel).toHaveCSS('background-color', /^rgba\(.+, 0\.6\)$/)
  await expect(panel).toHaveCSS('opacity', '1')
  const field = await page.getByTestId('project-chat-composer').boundingBox()
  const live = await panel.boundingBox()
  expect(live!.width).toBeCloseTo(field!.width, 0)
  expect(live!.x).toBeCloseTo(field!.x, 0)
  expect(live!.y + live!.height).toBeLessThan(field!.y)
  const talk = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await talk()
  await expect(page.getByTestId('voice-turns')).toHaveText('1')
  await expect(caption).toHaveText('Speech 1')
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  await talk()
  await expect(page.locator('body')).toHaveAttribute('data-paused', 'yes')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  await expect(caption).toHaveText('Speech 2')
  await panel.getByRole('button', { name: 'End call' }).click()
  await expect(panel).not.toBeVisible()
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('ended')
  expect(utterances).toBe(2)
})

test('an empty ASR transcript resumes the same clip and only the next question interrupts the turn', async ({
  page,
}) => {
  const verifyModel = await duplexMicrophone(page)
  const decision = Promise.withResolvers<void>()
  let uploads = 0
  let clips = 0
  page.on('request', request => {
    if (request.url().endsWith('/api/voice/speech')) clips++
  })
  await page.route('**/api/voice/transcribe', async route => {
    if (++uploads === 2) {
      await decision.promise
      return route.fulfill({ json: { text: '' } })
    }
    return route.fulfill({ json: { text: uploads === 1 ? 'Question' : 'Follow-up' } })
  })
  const panel = await startDuplex(page)
  const speak = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await speak()
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  const clip = await page.evaluateHandle(() => (window as VoiceTestWindow).voiceTest.audio!)
  await speak()
  let pausedAt: number
  try {
    await expect.poll(() => uploads).toBe(2)
    await expect(page.getByTestId('voice-interrupts')).toHaveText('0')
    expect(await clip.evaluate(audio => audio.paused)).toBe(true)
    pausedAt = await clip.evaluate(audio => audio.currentTime)
    expect(pausedAt).toBeGreaterThan(0)
  } finally {
    decision.resolve()
  }
  await expect(page.locator('body')).toHaveAttribute('data-resumed-at', String(pausedAt))
  await expect.poll(() => clip.evaluate(audio => audio.currentTime)).toBeGreaterThan(pausedAt)
  expect(await clip.evaluate(audio => !audio.paused)).toBe(true)
  await clip.dispose()
  expect(clips).toBe(1)
  await expect(page.getByTestId('voice-turns')).toHaveText('1')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('0')
  await speak()
  await expect(page.getByTestId('voice-text')).toHaveText('Follow-up')
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  expect(uploads).toBe(3)
  await panel.getByRole('button', { name: 'End call' }).click()
  verifyModel()
})

test('synthetic cough-like bursts do not pause playback, upload audio or interrupt a reply', async ({
  page,
}) => {
  const verifyModel = await duplexMicrophone(page)
  let uploads = 0
  await page.route('**/api/voice/transcribe', route =>
    route.fulfill({ json: { text: 'Question ' + ++uploads } })
  )
  const panel = await startDuplex(page)
  const speak = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await speak()
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  await page.evaluate(
    samples => (window as VoiceTestWindow).voiceTest.cough(samples),
    Array.from(coughBurst(0.19, 155, 1))
  )
  await expect(page.locator('body')).not.toHaveAttribute('data-paused', 'yes')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('0')
  expect(uploads).toBe(1)
  await speak()
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  expect(uploads).toBe(2)
  await panel.getByRole('button', { name: 'End call' }).click()
  verifyModel()
})

test('background machinery and a notification tone do not interrupt an active reply', async ({
  page,
}) => {
  await duplexMicrophone(page)
  let uploads = 0
  await page.route('**/api/voice/transcribe', route =>
    route.fulfill({ json: { text: 'Question ' + ++uploads } })
  )
  const panel = await startDuplex(page)
  const speak = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await speak()
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.background())
  await expect(page.locator('body')).not.toHaveAttribute('data-paused', 'yes')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('0')
  expect(uploads).toBe(1)
  await speak()
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  await panel.getByRole('button', { name: 'End call' }).click()
})

test('duplex uploads bounded chunks of continuous speech and submits once after a pause', async ({
  page,
}) => {
  await duplexMicrophone(page, 1)
  const uploads: number[] = []
  await page.route('**/api/voice/transcribe', route => {
    const audio = route.request().postDataBuffer()!
    uploads.push(audio.readUInt32LE(40))
    return route.fulfill({ json: { text: 'part' + uploads.length } })
  })
  const panel = await startDuplex(page)
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak(3.3))
  await expect(page.getByTestId('voice-turns')).toHaveText('1', { timeout: 8000 })
  expect(uploads).toEqual([32000, 32000, 32000, 32000])
  await expect(panel).toContainText('part1 part2 part3 part4')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('0')
  await panel.getByRole('button', { name: 'End call' }).click()
})

test('duplex survives an empty ASR response and noise does not interrupt playback', async ({
  page,
}) => {
  const verifyModel = await duplexMicrophone(page)
  let uploads = 0
  await page.route('**/api/voice/transcribe', route => {
    uploads++
    return uploads === 1
      ? route.fulfill({ status: 502, json: { code: 'VOICE_ASR_NO_RESULT' } })
      : route.fulfill({ json: { text: 'A real phrase' } })
  })
  const panel = await startDuplex(page)
  const speak = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  const noise = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.noise())
  await noise()
  expect(uploads).toBe(0)
  await speak()
  await expect(panel).toContainText('The call is still active')
  await expect(page.getByTestId('voice-turns')).toHaveText('0')
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('live')
  await speak()
  await expect(panel).toContainText('A real phrase')
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.noise(true))
  expect(uploads).toBe(2)
  await expect(page.getByTestId('voice-interrupts')).toHaveText('0')
  await expect(page.locator('body')).not.toHaveAttribute('data-paused', 'yes')
  await speak()
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  expect(uploads).toBe(3)
  verifyModel()
  await panel.getByRole('button', { name: 'End call' }).click()
})

test('duplex cancels stalled captions and recognizes speech over a low constant background', async ({
  page,
}) => {
  await duplexMicrophone(page)
  await page.addInitScript(() => {
    const request = window.fetch
    window.fetch = (url, init) => {
      if (
        String(url).endsWith('/voice/transcribe') &&
        init?.body instanceof Blob &&
        init.body.size === 96044
      ) {
        document.body.dataset.preview = 'requested'
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => {
              document.body.dataset.preview = 'aborted'
              reject(new DOMException('cancelled', 'AbortError'))
            },
            { once: true }
          )
        })
      }
      return request(url, init)
    }
  })
  let uploads = 0
  await page.route('**/api/voice/transcribe', route => {
    uploads++
    return route.fulfill({ json: { text: 'final answer' } })
  })
  const panel = await startDuplex(page)
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak(3.6, 0.011))
  await expect(page.locator('body')).toHaveAttribute('data-preview', 'aborted', { timeout: 8000 })
  await expect(page.getByTestId('voice-turns')).toHaveText('1')
  await expect(panel).toContainText('final answer')
  expect(uploads).toBe(1)
  await panel.getByRole('button', { name: 'End call' }).click()
})

test('Escape stops duplex capture and cancels final ASR before a global shortcut can consume it', async ({
  page,
}) => {
  await duplexMicrophone(page)
  await page.addInitScript(() => {
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') event.preventDefault()
    })
    const request = window.fetch
    window.fetch = (url, init) => {
      if (String(url).endsWith('/voice/transcribe')) {
        document.body.dataset.asr = 'pending'
        return new Promise<Response>(resolve => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              document.body.dataset.asr = 'aborted'
              resolve(Response.json({ text: 'late transcript' }))
            },
            { once: true }
          )
        })
      }
      return request(url, init)
    }
  })
  const panel = await startDuplex(page)
  await page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await expect(page.locator('body')).toHaveAttribute('data-asr', 'pending')
  await page.keyboard.press('Escape')
  await expect(panel).not.toBeVisible()
  await expect(page.locator('body')).toHaveAttribute('data-asr', 'aborted')
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('ended')
  await expect(page.getByTestId('voice-turns')).toHaveText('0')
})

test('voice settings remember different recognition and playback providers', async ({ page }) => {
  const options = {
    asr: [
      { id: 'default', label: 'Qwen', protocol: 'openai', choices: ['Qwen3-ASR-1.7B'] },
      { id: 'OTHER', label: 'Other', protocol: 'openai', choices: ['model-a', 'model-b'] },
    ],
    tts: [
      { id: 'default', label: 'Kokoro', protocol: 'openai', choices: ['zf_001'] },
      { id: 'MS', label: 'Azure', protocol: 'azure', choices: ['en-US-JennyNeural'] },
    ],
  }
  await page.route('**/api/voice/options', route => route.fulfill({ json: options }))
  await page.route('**/api/voice/check', route =>
    route.fulfill({ json: { asr: 'ready', tts: 'unknown' } })
  )
  await page.goto(
    '/e2e/fixtures/reference-panels.html?panel=composer-actions&voice=settings&locale=en'
  )
  await page.getByLabel('Speech recognition provider').selectOption('OTHER')
  await page.getByLabel('Recognition model').selectOption('model-b')
  await page.getByLabel('Speech synthesis provider').selectOption('MS')
  await page.getByLabel('Speaking rate').selectOption('1.25')
  await page.reload()
  await expect(page.getByLabel('Recognition model')).toHaveValue('model-b')
  await expect(page.getByLabel('Speech synthesis provider')).toHaveValue('MS')
  await expect(page.getByLabel('Speaking rate')).toHaveValue('1.25')
  const probe = page.waitForRequest('**/api/voice/check')
  await page.getByRole('button', { name: 'Check services' }).click()
  expect((await probe).headers()).toMatchObject({
    'x-kcoder-asr-provider': 'OTHER',
    'x-kcoder-voice-model': 'model-b',
    'x-kcoder-tts-provider': 'MS',
  })
  await expect(page.getByText('Model available')).toBeVisible()
  await expect(page.getByText('No model catalog available')).toBeVisible()
})

test('standalone speech starts the next request during playback and exports all segments without a second synthesis', async ({
  page,
}) => {
  const requests: string[] = []
  const audio = silentWav(1)
  await page.route('**/api/voice/capabilities', route =>
    route.fulfill({ json: { asr: false, tts: true } })
  )
  await page.route('**/api/voice/speech', route => {
    requests.push(route.request().postDataJSON().text)
    return route.fulfill({ body: audio, contentType: 'audio/wav' })
  })
  await page.addInitScript(() => {
    const record = (kind: string) => {
      document.body.dataset.speechTrace = (document.body.dataset.speechTrace ?? '') + kind
    }
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener('playing', () => record('P'), { once: true })
      this.addEventListener('ended', () => record('E'), { once: true })
      return play.call(this)
    }
    const send = window.fetch
    window.fetch = (...args) => {
      if (String(args[0]).endsWith('/voice/speech')) record('R')
      return send(...args)
    }
  })
  await page.goto('/e2e/fixtures/reference-panels.html?panel=composer-actions&voice=true&locale=en')
  await page.getByTestId('open-speech-reader').click()
  const reader = page.getByTestId('speech-reader')
  const parts = ['短句。'.repeat(21), '后文。'.repeat(33), '末尾']
  await reader.getByRole('textbox').fill(parts.join(''))
  await expect(reader).toContainText('3 segments · Up to 64 characters first, then 100 per segment')
  expect(requests).toEqual([])
  await reader.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect(page.locator('body')).toHaveAttribute('data-speech-trace', 'RPREPREPE')
  expect(requests).toEqual(parts)
  await reader.getByRole('button', { name: 'Create audio file' }).click()
  await expect(reader.getByTestId('preview-save-as')).toBeVisible()
  expect(requests).toEqual(parts)
  await expect(page.getByTestId('voice-turns')).toHaveText('0')
})
