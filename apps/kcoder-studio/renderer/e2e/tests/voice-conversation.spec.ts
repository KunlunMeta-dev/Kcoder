import { expect, test } from '@playwright/test'

type VoiceTestWindow = typeof window & {
  voiceTest: { speak(): void; release(): MediaStreamTrackState }
}

test('duplex captures a second utterance during actual playback, interrupts and releases the microphone', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let input: AudioContext
    let gain: GainNode
    let track: MediaStreamTrack
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async () => {
        input = new AudioContext()
        const target = input.createMediaStreamDestination()
        gain = input.createGain()
        gain.gain.value = 0
        const tone = input.createOscillator()
        tone.connect(gain).connect(target)
        tone.start()
        track = target.stream.getAudioTracks()[0]
        return target.stream
      },
    })
    Object.assign(window, {
      voiceTest: {
        speak() {
          gain.gain.value = 0.2
          gain.gain.setValueAtTime(0, input.currentTime + 0.5)
        },
        release() {
          return track.readyState
        },
      },
    })
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = async function () {
      await play.call(this)
      document.body.dataset.playing = 'yes'
      this.addEventListener(
        'pause',
        () => {
          document.body.dataset.paused = 'yes'
        },
        { once: true }
      )
    }
  })
  const audio = Buffer.alloc(44 + 16000 * 2 * 8)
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
  let utterances = 0
  await page.route('**/api/voice/capabilities', route =>
    route.fulfill({ json: { asr: true, tts: true } })
  )
  await page.route('**/api/voice/transcribe', route => {
    const bytes = route.request().postDataBuffer()!
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
    expect(bytes.readUInt32LE(24)).toBe(16000)
    return route.fulfill({ json: { text: 'Speech ' + ++utterances } })
  })
  await page.route('**/api/voice/speech', route =>
    route.fulfill({ body: audio, contentType: 'audio/wav' })
  )
  await page.goto('/e2e/fixtures/reference-panels.html?panel=composer-actions&voice=true&locale=en')
  await page.getByTestId('voice-duplex-toggle').click()
  await page.getByRole('button', { name: 'Start call' }).click()
  const panel = page.getByTestId('voice-live-panel')
  await expect(panel).toContainText('Listening')
  const talk = () => page.evaluate(() => (window as VoiceTestWindow).voiceTest.speak())
  await talk()
  await expect(page.getByTestId('voice-turns')).toHaveText('1')
  await expect(page.locator('body')).toHaveAttribute('data-playing', 'yes')
  await talk()
  await expect(page.locator('body')).toHaveAttribute('data-paused', 'yes')
  await expect(page.getByTestId('voice-interrupts')).toHaveText('1')
  await expect(page.getByTestId('voice-turns')).toHaveText('2')
  await panel.getByRole('button', { name: 'End call' }).click()
  expect(await page.evaluate(() => (window as VoiceTestWindow).voiceTest.release())).toBe('ended')
  expect(utterances).toBe(2)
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
