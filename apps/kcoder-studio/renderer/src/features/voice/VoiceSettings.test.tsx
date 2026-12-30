import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { VoiceSettings } from './VoiceSettings'
import { saveVoicePreferences } from './preferences'
import {
  tokenPlanBase,
  tokenPlanModel,
  tokenPlanVoices,
} from '../../../../shared/voiceTokenPlan.mjs'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const catalog = {
  asr: [{ id: 'default', label: 'Qwen', protocol: 'openai', choices: ['one', 'two'] }],
  tts: [{ id: 'default', label: 'Local', protocol: 'openai', choices: ['voice'] }],
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  saveVoicePreferences({ speed: 1, model: '', asr: '', tts: '' })
})

it('revokes a remembered desktop microphone grant, retaining the button if removal fails', async () => {
  const forget = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  vi.stubGlobal('kcoderDesktopHost', {
    microphone: { remembered: async () => true, forget },
  })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(catalog)))
  render(<VoiceSettings />)
  const revoke = await screen.findByRole('button', { name: 'voice.forget' })
  fireEvent.click(revoke)
  await screen.findByText('voice.forgetFailed')
  await act(async () => fireEvent.click(revoke))
  expect(forget).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('voice.forget')).not.toBeInTheDocument()
})

it('keeps loading the provider catalog while the speaking rate changes', async () => {
  let finish!: (response: Response) => void
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    () =>
      new Promise<Response>(resolve => {
        finish = resolve
      })
  )
  vi.stubGlobal('fetch', request)
  render(<VoiceSettings />)
  fireEvent.change(screen.getByLabelText('voice.speed'), { target: { value: '1.25' } })
  expect(request.mock.calls[0][1].signal?.aborted).toBe(false)
  await act(async () => finish(Response.json(catalog)))
  expect(screen.getByLabelText('voice.model')).toHaveValue('one')
  expect(screen.getByLabelText('voice.speed')).toHaveValue('1.25')
  expect(request).toHaveBeenCalledTimes(1)
})

it('does not present a named service as selected without an explicit choice', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        asr: [{ ...catalog.asr[0], id: 'OTHER' }],
        tts: [{ ...catalog.tts[0], id: 'OTHER' }],
      })
    )
  )
  render(<VoiceSettings />)
  expect(await screen.findByLabelText('voice.asr')).toHaveValue('')
  expect(screen.getByLabelText('voice.tts')).toHaveValue('')
  expect(screen.queryByLabelText('voice.model')).not.toBeInTheDocument()
  expect(screen.getByText('voice.testVoice', { selector: 'button' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('voice.tts'), { target: { value: 'OTHER' } })
  expect(screen.getByText('voice.testVoice', { selector: 'button' })).toBeEnabled()
})

it('discards a late model check after the selection changes in another view', async () => {
  let finish!: (response: Response) => void
  let request!: RequestInit
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      if (url.endsWith('/options')) return Promise.resolve(Response.json(catalog))
      request = init
      return new Promise<Response>(resolve => {
        finish = resolve
      })
    })
  )
  render(<VoiceSettings />)
  await screen.findByLabelText('voice.model')
  await act(async () => fireEvent.click(screen.getByText('voice.check', { selector: 'button' })))
  act(() => saveVoicePreferences({ model: 'two' }))
  expect(request.signal?.aborted).toBe(true)
  await act(async () => finish(Response.json({ asr: 'ready', tts: 'unknown' })))
  expect(screen.getByLabelText('voice.model')).toHaveValue('two')
  expect(screen.queryByText('voice.health.ready')).not.toBeInTheDocument()
  expect(screen.getByText('voice.check', { selector: 'button' })).toBeEnabled()
})

it('adds a recognizer, discovers models on focus, selects it and checks the saved configuration', async () => {
  let saved = false
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/options'))
        return Response.json({
          manage: true,
          tts: [],
          asr: saved
            ? [{ id: 'user-one', label: 'Local', protocol: 'openai', choices: ['speech'] }]
            : [],
        })
      if (url.endsWith('/services')) {
        const payload = JSON.parse(String(init.body))
        calls.push(payload.action)
        if (payload.action === 'discover') return Response.json({ models: ['speech'] })
        saved = true
        return Response.json({ id: 'user-one' })
      }
      if (url.endsWith('/check')) {
        expect(new Headers(init.headers).get('X-KCoder-ASR-Provider')).toBe('user-one')
        calls.push('check')
        return Response.json({ asr: 'ready', tts: 'disabled' })
      }
      throw new Error('unexpected route')
    })
  )
  render(<VoiceSettings />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'voice.editor.add' }))[0])
  fireEvent.change(screen.getByLabelText('voice.editor.label'), { target: { value: 'Local' } })
  fireEvent.change(screen.getByLabelText('voice.editor.base'), {
    target: { value: 'http://localhost:8100/v1' },
  })
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'private-voice-fixture' } })
  const model = screen.getByPlaceholderText('whisper-1')
  fireEvent.focus(model)
  await screen.findByText('voice.editor.fetched')
  fireEvent.change(model, { target: { value: 'speech' } })
  fireEvent.click(screen.getByRole('button', { name: 'voice.editor.save' }))
  expect(await screen.findByText('voice.health.ready')).toBeVisible()
  expect(calls).toEqual(['discover', 'save', 'check'])
  expect(screen.getByLabelText('voice.asr')).toHaveValue('user-one')
  expect(JSON.stringify(localStorage)).not.toContain('private-voice-fixture')
})

it.each(['asr', 'tts'] as const)(
  'prefills Token Plan %s from the exact base or protocol picker',
  async kind => {
    let config: Record<string, unknown> | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith('/options')) return Response.json({ manage: true, asr: [], tts: [] })
        if (url.endsWith('/services')) {
          config = JSON.parse(String(init.body))
          return Response.json({ id: 'user-plan' })
        }
        return Response.json({ asr: 'ready', tts: 'ready' })
      })
    )
    render(<VoiceSettings />)
    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'voice.editor.add' }))[kind === 'asr' ? 0 : 1]
    )
    if (kind === 'asr') {
      fireEvent.change(screen.getByLabelText('voice.editor.base'), {
        target: { value: tokenPlanBase + '/' },
      })
    } else {
      fireEvent.change(screen.getByLabelText('voice.editor.protocol'), {
        target: { value: 'token-plan' },
      })
    }
    expect(screen.getByLabelText('voice.editor.base')).toHaveValue(tokenPlanBase)
    expect(screen.getByLabelText('voice.editor.model')).toHaveValue(tokenPlanModel[kind])
    expect(screen.getByLabelText('voice.editor.model')).toHaveAttribute('readonly')
    expect(screen.getByLabelText('API Key')).toBeRequired()
    if (kind === 'tts') {
      expect(screen.getByLabelText('voice.editor.voice')).toHaveValue(tokenPlanVoices[0])
      fireEvent.change(screen.getByLabelText('voice.editor.voice'), { target: { value: '' } })
      fireEvent.change(screen.getByLabelText('voice.editor.customVoice'), {
        target: { value: 'custom-example' },
      })
    }
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'token-plan-fixture' } })
    fireEvent.click(screen.getByRole('button', { name: 'voice.editor.save' }))
    await screen.findByText('voice.editor.saved')
    expect(config).toMatchObject({
      kind,
      action: 'save',
      model: tokenPlanModel[kind],
      protocol: 'token-plan',
      base: tokenPlanBase,
    })
    if (kind === 'tts') expect(config).toMatchObject({ voice: 'custom-example' })
    expect(JSON.stringify(localStorage)).not.toContain('token-plan-fixture')
  }
)

it.each([
  ['volcengine', 'asr', 'volc.bigasr.auc_turbo', ''],
  ['volcengine', 'tts', 'seed-tts-2.0', 'zh_female_vv_uranus_bigtts'],
  ['tencent', 'asr', '16k_zh', ''],
  ['tencent', 'tts', 'TextToVoice', '101001'],
  ['minimax', 'asr', 'asr-1.0', ''],
  ['minimax', 'tts', 'speech-2.8-turbo', 'male-qn-qingse'],
])(
  'sets up %s %s with vendor-specific fields, without persisting credentials in the browser',
  async (protocol, kind, model, voice) => {
    const requests: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith('/options')) return Response.json({ manage: true, asr: [], tts: [] })
        if (url.endsWith('/services')) {
          const payload = JSON.parse(String(init.body))
          requests.push(payload)
          if (payload.action === 'discover')
            return Response.json({
              models: [model],
              voices: Array.from({ length: 327 }, (_, i) => 'id-' + i),
              voiceNames: { 'id-320': '专属音色' },
            })
          return Response.json({ id: 'user-cloud' })
        }
        return Response.json({ asr: 'manual', tts: 'manual' })
      })
    )
    render(<VoiceSettings />)
    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'voice.editor.add' }))[kind === 'tts' ? 1 : 0]
    )
    const set = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } })
    set('voice.editor.protocol', protocol)
    expect(
      screen.getByLabelText(
        protocol === 'volcengine' ? 'voice.editor.resourceId' : 'voice.editor.model'
      )
    ).toHaveValue(model)
    if (kind === 'tts') expect(screen.getByLabelText('voice.editor.voice')).toHaveValue(voice)
    const secret = protocol === 'tencent' ? 'SecretKey' : 'API Key'
    expect(screen.getByLabelText(secret)).toBeRequired()
    if (protocol === 'tencent') set('SecretId', 'test-credential-id')
    set(secret, 'test-voice-secret')
    if (protocol === 'volcengine' && kind === 'tts') {
      set(
        protocol === 'volcengine' ? 'voice.editor.resourceId' : 'voice.editor.model',
        'seed-tts-1.0'
      )
      expect(screen.getByLabelText('voice.editor.voice')).toHaveValue(
        'zh_female_tianmeixiaoyuan_moon_bigtts'
      )
      set(protocol === 'volcengine' ? 'voice.editor.resourceId' : 'voice.editor.model', model)
    }
    if (protocol === 'minimax' && kind === 'tts') {
      fireEvent.click(screen.getByRole('button', { name: 'voice.editor.loadVoices' }))
      const filter = await screen.findByLabelText('voice.editor.filter')
      fireEvent.change(filter, { target: { value: '专属' } })
      expect(screen.getByLabelText('voice.editor.voice').querySelectorAll('option')).toHaveLength(3)
      set('voice.editor.voice', 'id-320')
    }
    fireEvent.click(screen.getByRole('button', { name: 'voice.editor.save' }))
    await screen.findByText('voice.editor.saved')
    expect(requests.at(-1)).toMatchObject({
      protocol,
      kind,
      model,
      key: 'test-voice-secret',
      voice: protocol === 'minimax' && kind === 'tts' ? 'id-320' : voice,
    })
    if (protocol === 'tencent') expect(requests.at(-1)?.credentialId).toBe('test-credential-id')
    expect(JSON.stringify(localStorage)).not.toMatch(/test-voice-secret|test-credential-id/)
  }
)

it('clears all credential fields when switching providers or MiniMax sites', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ manage: true, asr: [], tts: [] }))
  )
  render(<VoiceSettings />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'voice.editor.add' }))[1])
  const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
  set('voice.editor.protocol', 'volcengine')
  set('API Key', 'old-key')
  fireEvent.click(screen.getByLabelText('voice.editor.legacyVolc'))
  expect(screen.getByLabelText('Access Token')).toHaveValue('')
  set('Access Token', 'legacy-key')
  set('App ID', 'old-app')
  set('voice.editor.protocol', 'tencent')
  expect(screen.getByLabelText('SecretKey')).toHaveValue('')
  expect(screen.getByLabelText('SecretId')).toHaveValue('')
  set('voice.editor.protocol', 'minimax')
  set('API Key', 'site-key')
  set('voice.editor.site', 'https://api.minimax.io/v1')
  expect(screen.getByLabelText('API Key')).toHaveValue('')
  expect(screen.getByLabelText('API Key')).toBeRequired()
})
