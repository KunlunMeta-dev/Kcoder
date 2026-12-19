import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { VoiceSettings } from './VoiceSettings'
import { saveVoicePreferences } from './preferences'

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

it('keeps loading the provider catalog while the speaking rate changes', async () => {
  let finish!: (response: Response) => void
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
    new Promise<Response>(resolve => { finish = resolve })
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
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    asr: [{ ...catalog.asr[0], id: 'OTHER' }],
    tts: [{ ...catalog.tts[0], id: 'OTHER' }],
  })))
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
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (url.endsWith('/options')) return Promise.resolve(Response.json(catalog))
    request = init
    return new Promise<Response>(resolve => { finish = resolve })
  }))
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
