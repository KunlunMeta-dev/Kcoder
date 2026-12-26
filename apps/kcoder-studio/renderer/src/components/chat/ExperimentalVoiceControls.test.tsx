import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef, useState } from 'react'
import { saveVoicePreferences } from '@/features/voice/preferences'
import { RetainedPageActive } from '@/components/layout/retainedPageState'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  APP_PREFERENCES_CHANGED_EVENT,
  defaultAppPreferences,
  getAppPreferences,
} from '@/host/appPreferences'
import { AssistantVoiceOutput, ConversationVoiceOutput } from './AssistantVoiceOutput'
import { ChatInput } from './ChatInput'
import { ComposerVoiceInput } from './composer/ComposerVoiceInput'

vi.mock('@/host/appPreferences', async importOriginal => ({
  ...(await importOriginal<typeof import('@/host/appPreferences')>()),
  getAppPreferences: vi.fn(),
}))

const translate = vi.hoisted(() => vi.fn((key: string) => key))
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: translate, i18n: { resolvedLanguage: 'zh-CN' } }),
}))

class Recorder {
  static isTypeSupported(type: string) {
    return type === 'audio/webm;codecs=opus'
  }
  state = 'inactive'
  mimeType = 'audio/webm;codecs=opus'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null

  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])]) })
      this.onstop?.()
    })
  }
}

const mediaDevices = Object.getOwnPropertyDescriptor(window.navigator, 'mediaDevices')
const fetchVoice = vi.fn<(url: string, request?: RequestInit) => Promise<Response>>()

function useMicrophone() {
  const stop = vi.fn()
  const request = vi.fn<() => Promise<unknown>>().mockResolvedValue({ getTracks: () => [{ stop }] })
  vi.stubGlobal('MediaRecorder', Recorder)
  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: request },
  })
  return { stop, request }
}

function useAudio() {
  const play = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const pause = vi.fn()
  const revoke = vi.fn()
  vi.stubGlobal(
    'Audio',
    class {
      play = play
      pause = pause
      removeAttribute = vi.fn()
    }
  )
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:local-speech'
      static revokeObjectURL = revoke
    }
  )
  return { play, pause, revoke }
}

function allowVoice(asr = true, tts = true, asrMaxRecordingSeconds?: number) {
  fetchVoice.mockImplementation(async path => {
    if (path.endsWith('/capabilities')) return Response.json({ asr, tts, asrMaxRecordingSeconds })
    if (path.endsWith('/transcribe')) return Response.json({ text: ' 补充内容 ' })
    if (path.endsWith('/speech'))
      return new Response('mp3', { headers: { 'content-type': 'audio/mpeg' } })
    throw new Error('Unexpected voice route')
  })
}

function selectExperimentalFeatures(enabled: boolean) {
  act(() =>
    window.dispatchEvent(
      new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, {
        detail: { ...defaultAppPreferences, experimentalFeaturesEnabled: enabled },
      })
    )
  )
}

function DraftComposer({ onSubmit }: { onSubmit: () => void }) {
  const [value, setValue] = useState('已有草稿')
  return (
    <ChatInput
      value={value}
      onChange={setValue}
      onSubmit={onSubmit}
      disabled={false}
      variant="desktop"
    />
  )
}

function Reply({
  owner = 'task',
  fullText = ' **源 Markdown** ',
}: {
  owner?: string
  fullText?: string
}) {
  return (
    <ConversationVoiceOutput enabled ownerKey={owner}>
      <AssistantVoiceOutput
        messageKey="answer"
        text={fullText}
        contentRef={createRef<HTMLDivElement>()}
      />
    </ConversationVoiceOutput>
  )
}

beforeEach(() => {
  const marker = document.createElement('meta')
  marker.name = 'kcoder-rpc-token'
  marker.content = 'owned-voice-gateway'
  document.head.appendChild(marker)
  vi.mocked(getAppPreferences).mockResolvedValue(defaultAppPreferences)
  fetchVoice.mockReset()
  vi.stubGlobal('fetch', fetchVoice)
  allowVoice()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  saveVoicePreferences({ autoRead: false, asr: '', tts: '', model: '' })
  document.querySelector('meta[content="owned-voice-gateway"]')?.remove()
  vi.unstubAllGlobals()
  if (mediaDevices) Object.defineProperty(window.navigator, 'mediaDevices', mediaDevices)
  else Reflect.deleteProperty(window.navigator, 'mediaDevices')
})

it.each([true, false])('avoids refreshing historical speech controls on each streamed token (auto-read %s)', async autoRead => {
  useAudio()
  saveVoicePreferences({ autoRead })
  const row = <AssistantVoiceOutput messageKey="previous" text="History" contentRef={createRef()} />
  const renderList = (token: number) => (
    <ConversationVoiceOutput enabled ownerKey="task" streamingId="current">
      {row}
      <span>{token}</span>
    </ConversationVoiceOutput>
  )
  const view = render(renderList(0))
  await screen.findByTestId('read-aloud-message-button')
  expect(translate).toHaveBeenCalledWith('voice.readResponse')
  translate.mockClear()
  for (let token = 1; token <= 5; token++) view.rerender(renderList(token))
  expect(translate).not.toHaveBeenCalledWith('voice.readResponse')
  fireEvent.click(screen.getByTestId('read-aloud-message-button'))
  await waitFor(() => expect(translate).toHaveBeenCalledWith('voice.stopReading'))
})

it('makes no voice requests outside the Studio Gateway, including for completed replies', async () => {
  document.querySelector('meta[content="owned-voice-gateway"]')?.remove()
  useMicrophone()
  useAudio()
  render(<><DraftComposer onSubmit={vi.fn()} /><Reply /></>)
  await act(async () => {})
  expect(fetchVoice).not.toHaveBeenCalled()
  expect(screen.queryByTestId('composer-voice-input')).not.toBeInTheDocument()
  expect(screen.queryByTestId('read-aloud-message-button')).not.toBeInTheDocument()
})

it('shares discovery per selected provider pair and ignores the retired pair’s late response', async () => {
  useMicrophone()
  useAudio()
  let finish!: (response: Response) => void
  fetchVoice.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  render(<><DraftComposer onSubmit={vi.fn()} /><Reply /></>)
  await waitFor(() => expect(fetchVoice).toHaveBeenCalledTimes(1))
  act(() => saveVoicePreferences({ asr: 'MY_ASR', tts: 'MY_TTS' }))
  await waitFor(() => expect(fetchVoice).toHaveBeenCalledTimes(2))
  expect(fetchVoice.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(fetchVoice.mock.calls[1][1]?.headers).toMatchObject({
    'X-KCoder-ASR-Provider': 'MY_ASR',
    'X-KCoder-TTS-Provider': 'MY_TTS',
  })
  await screen.findByTestId('composer-voice-input')
  await act(async () => finish(Response.json({ asr: false, tts: false })))
  expect(screen.getByTestId('composer-voice-input')).toBeInTheDocument()
  expect(screen.getByTestId('read-aloud-message-button')).toBeInTheDocument()
})

it('records audio only after a gesture and appends the Gateway ASR result without sending', async () => {
  const microphone = useMicrophone()
  const onSubmit = vi.fn()
  render(<DraftComposer onSubmit={onSubmit} />)
  expect(microphone.request).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: 'voice.startDictation' }))
  const finish = await screen.findByRole('button', { name: 'voice.finishDictation' })
  expect(microphone.request).toHaveBeenCalledExactlyOnceWith({ audio: true })
  expect(fetchVoice.mock.calls.some(([path]) => path.endsWith('/transcribe'))).toBe(false)

  fireEvent.click(finish)
  await waitFor(() =>
    expect(screen.getByTestId('chat-message-input')).toHaveValue('已有草稿 补充内容')
  )
  expect(microphone.stop).toHaveBeenCalledOnce()
  expect(onSubmit).not.toHaveBeenCalled()
  const call = fetchVoice.mock.calls.find(([path]) => path.endsWith('/transcribe'))
  expect(call?.[1]).toMatchObject({
    credentials: 'same-origin',
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm;codecs=opus' },
  })
  expect((call?.[1]?.body as Blob).size).toBe(4)
})

it('keeps the worker composer text-only when dictation is enabled', async () => {
  const microphone = useMicrophone()
  const props = {
    value: '',
    onChange: vi.fn(),
    onSubmit: vi.fn(),
    disabled: false,
    variant: 'desktop' as const,
    toolbarLeadingContext: <span>Worker instructions</span>,
  }
  const { rerender } = render(<ChatInput {...props} />)
  selectExperimentalFeatures(true)
  expect(await screen.findByRole('button', { name: 'voice.startDictation' })).toBeInTheDocument()

  rerender(<ChatInput {...props} textOnly />)
  expect(screen.queryByRole('button', { name: 'voice.startDictation' })).not.toBeInTheDocument()
  expect(screen.getByText('Worker instructions')).toBeInTheDocument()
  expect(microphone.request).not.toHaveBeenCalled()
})

it('hides dictation when the Gateway has no ASR service', async () => {
  const microphone = useMicrophone()
  allowVoice(false, true)
  render(<ComposerVoiceInput disabled={false} scope="task" value="" onChange={vi.fn()} />)
  selectExperimentalFeatures(true)
  await waitFor(() => expect(fetchVoice).toHaveBeenCalledOnce())
  expect(screen.queryByTestId('composer-voice-input')).not.toBeInTheDocument()
  expect(microphone.request).not.toHaveBeenCalled()
})

it('opens standalone speech on TTS-only targets without sending the draft, then exports the cached clip', async () => {
  allowVoice(false, true)
  const audio = useAudio()
  const update = vi.fn()
  render(<ComposerVoiceInput disabled={false} scope="speech" value="只在这里试听" onChange={update} />)
  fireEvent.click(await screen.findByTestId('open-speech-reader'))
  expect(screen.getByTestId('speech-reader').querySelector('textarea')).toHaveValue('只在这里试听')
  expect(audio.play).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'voice.reader.read' }))
  await waitFor(() => expect(audio.play).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByRole('button', { name: 'voice.stopReading' }))
  fireEvent.click(screen.getByRole('button', { name: 'voice.reader.generate' }))
  await screen.findByTestId('preview-save-as')
  expect(fetchVoice.mock.calls.filter(([path]) => path.endsWith('/speech'))).toHaveLength(1)
  expect(update).not.toHaveBeenCalled()
})

it('keeps an edited reading draft when dismissal is cancelled', async () => {
  allowVoice(false, true)
  useAudio()
  const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
  try {
    render(<ComposerVoiceInput disabled={false} scope="draft" value="original" onChange={vi.fn()}/>)
    fireEvent.click(await screen.findByTestId('open-speech-reader'))
    const input=screen.getByTestId('speech-reader').querySelector('textarea')!
    fireEvent.change(input,{target:{value:'changed'}})
    fireEvent.keyDown(document,{key:'Escape'})
    expect(confirm).toHaveBeenCalledOnce()
    expect(input).toHaveValue('changed')
    expect(screen.getByTestId('speech-reader')).toBeInTheDocument()
  } finally {confirm.mockRestore()}
})

it('reads the current selection when retrying an interrupted synthesis', async () => {
  allowVoice(false, true)
  useAudio()
  vi.stubGlobal('OfflineAudioContext', class {})
  render(<ComposerVoiceInput disabled={false} scope="selection"  value={'可朗读'+'附录'.repeat(50)} onChange={vi.fn()} />)
  fireEvent.click(await screen.findByTestId('open-speech-reader'))
  const field = screen.getByTestId('speech-reader').querySelector('textarea')!
  const generate = () => fireEvent.click(screen.getByRole('button', { name:'voice.reader.generate' }))
  fetchVoice.mockImplementationOnce(async (_url,init)=>new Promise((_ok,reject)=>{
    init?.signal?.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')))
  }))
  generate()
  await waitFor(()=>expect(fetchVoice.mock.calls.some(([url])=>url.endsWith('/speech'))).toBe(true))
  field.focus()
  field.setSelectionRange(0,3)
  fireEvent.select(field)
  fireEvent.click(screen.getByRole('button',{name:'voice.reader.cancel'}))
  generate()
  await screen.findByTestId('preview-save-as')
  const calls=fetchVoice.mock.calls.filter(([url])=>url.endsWith('/speech'))
  expect(calls).toHaveLength(2)
  expect(calls[1][1]?.body).toContain('可朗读')
  expect(calls[1][1]?.body).not.toContain('附录')
})

it.each(['pause', 'silence', 'late start'])('ends ordinary dictation on %s with no stray uploads', async scenario => {
  const microphone = useMicrophone()
  const close = vi.fn(async () => {})
  let volume = 0
  vi.stubGlobal('AudioContext', class {
    state = 'running'
    close = close
    createMediaStreamSource = () => ({ connect: vi.fn() })
    createAnalyser = () => ({ getFloatTimeDomainData: (data: Float32Array) => data.fill(volume) })
  })
  const onChange = vi.fn()
  render(<ComposerVoiceInput disabled={false} scope="one" value="草稿" onChange={onChange} />)
  const button = await screen.findByTestId('composer-voice-input')
  vi.useFakeTimers()
  const feed = (level: number, ms: number) => act(async () => {
    volume = level
    await vi.advanceTimersByTimeAsync(ms)
  })
  const uploads = () => fetchVoice.mock.calls.filter(([path]) => path.endsWith('/transcribe'))
  await act(async () => fireEvent.click(button))
  if (scenario === 'silence') {
    await feed(0, 7900)
    expect(microphone.stop).not.toHaveBeenCalled()
    await feed(0, 100)
    expect(uploads()).toHaveLength(0)
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByText('voice.errors.no-speech')).toBeInTheDocument()
  } else {
    await feed(0, scenario === 'pause' ? 400 : 7940)
    await feed(0.09, 400)
    await feed(0, 440)
    await feed(0.05, 380)
    await feed(0, 820)
    expect(microphone.stop).not.toHaveBeenCalled()
    await feed(0, 20)
    expect(uploads()).toHaveLength(1)
    expect(onChange).toHaveBeenCalledExactlyOnceWith('草稿 补充内容')
  }
  await feed(0, 55_000)
  expect(microphone.stop).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(uploads()).toHaveLength(scenario === 'silence' ? 0 : 1)
})

it('submits the recording automatically at the Gateway recording limit', async () => {
  const microphone = useMicrophone()
  allowVoice(true, false, 1)
  const onChange = vi.fn()
  render(<ComposerVoiceInput disabled={false} scope="task" value="已有草稿" onChange={onChange} />)
  selectExperimentalFeatures(true)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.startDictation' }))
  await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith('已有草稿 补充内容'), {
    timeout: 2_500,
  })
  expect(microphone.stop).toHaveBeenCalledOnce()
})

it('releases a microphone permission request that resolves after the draft is retired', async () => {
  const microphone = useMicrophone()
  let grant!: (stream: unknown) => void
  microphone.request.mockImplementation(
    () =>
      new Promise(resolve => {
        grant = resolve
      })
  )
  const onChange = vi.fn()
  const { rerender } = render(
    <ComposerVoiceInput disabled={false} scope="old" value="" onChange={onChange} />
  )
  selectExperimentalFeatures(true)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.startDictation' }))
  rerender(<ComposerVoiceInput disabled={false} scope="new" value="" onChange={onChange} />)

  await act(async () => grant({ getTracks: () => [{ stop: microphone.stop }] }))
  expect(microphone.stop).toHaveBeenCalledOnce()
  expect(fetchVoice.mock.calls.some(([path]) => path.endsWith('/transcribe'))).toBe(false)
  expect(onChange).not.toHaveBeenCalled()
})

it('reports microphone denial without overwriting the draft', async () => {
  const microphone = useMicrophone()
  microphone.request.mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
  const onChange = vi.fn()
  render(<ComposerVoiceInput disabled={false} scope="task" value="已有草稿" onChange={onChange} />)
  selectExperimentalFeatures(true)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.startDictation' }))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('voice.errors.permission-denied'))
  expect(onChange).not.toHaveBeenCalled()
})

it('plays the Gateway TTS audio after a click and releases playback on stop', async () => {
  const audio = useAudio()
  const contentRef = createRef<HTMLDivElement>()
  render(
    <ConversationVoiceOutput enabled ownerKey="task">
      <div ref={contentRef}>屏幕里的文本</div>
      <AssistantVoiceOutput messageKey="answer" text="**源 Markdown**" contentRef={contentRef} />
    </ConversationVoiceOutput>
  )
  Object.defineProperty(contentRef.current, 'innerText', { value: ' 屏幕里的文本 ' })

  const read = await screen.findByRole('button', { name: 'voice.readResponse' })
  expect(audio.play).not.toHaveBeenCalled()
  fireEvent.click(read)
  await waitFor(() => expect(audio.play).toHaveBeenCalledOnce())
  const call = fetchVoice.mock.calls.find(([path]) => path.endsWith('/speech'))
  expect(JSON.parse(call?.[1]?.body as string)).toEqual({ text: '屏幕里的文本' })
  fireEvent.click(screen.getByRole('button', { name: 'voice.stopReading' }))
  expect(audio.pause).toHaveBeenCalledOnce()
  expect(audio.revoke).toHaveBeenCalledExactlyOnceWith('blob:local-speech')
})

it('offers explicit playback when the browser blocks the first playback attempt', async () => {
  const audio = useAudio()
  audio.play.mockRejectedValueOnce(new DOMException('gesture required', 'NotAllowedError'))
  render(<Reply />)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.readResponse' }))
  fireEvent.click(await screen.findByRole('button', { name: 'voice.playAudio' }))
  expect(audio.play).toHaveBeenCalledTimes(2)
})

it('aborts pending synthesis when the conversation changes', async () => {
  const audio = useAudio()
  let response!: (value: Response) => void
  fetchVoice.mockImplementation(path => {
    if (path.endsWith('/speech'))
      return new Promise(resolve => {
        response = resolve
      })
    return Promise.resolve(Response.json({ asr: true, tts: true }))
  })
  const { rerender } = render(<Reply owner="old" />)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.readResponse' }))
  const call = fetchVoice.mock.calls.find(([path]) => path.endsWith('/speech'))
  rerender(<Reply owner="new" />)
  expect(call?.[1]?.signal?.aborted).toBe(true)
  await act(async () =>
    response(new Response('mp3', { headers: { 'content-type': 'audio/mpeg' } }))
  )
  expect(audio.play).not.toHaveBeenCalled()
})

it('keeps draft edits on a failed dictation and retries only the same recording on request', async () => {
  const microphone = useMicrophone()
  const update = vi.fn()
  const { rerender } = render(<ComposerVoiceInput disabled={false} scope="a" value="before" onChange={update} />)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.startDictation' }))
  await screen.findByRole('button', { name: 'voice.finishDictation' })
  rerender(<ComposerVoiceInput disabled={false} scope="a" value="edited" onChange={update} />)
  fetchVoice.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'voice.finishDictation' }))
  const retry = await screen.findByRole('button', { name: 'voice.retry' })
  expect(update).not.toHaveBeenCalled()
  fireEvent.click(retry)
  await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith('edited 补充内容'))
  expect(microphone.request).toHaveBeenCalledOnce()
  expect(microphone.stop).toHaveBeenCalledOnce()
  const calls = fetchVoice.mock.calls.filter(([path]) => path.endsWith('transcribe'))
  expect(calls[1][1]?.body).toBe(calls[0][1]?.body)
})

it('discards audio on Escape even while listening', async () => {
  const microphone = useMicrophone()
  render(<ComposerVoiceInput disabled={false} scope="a" value="" onChange={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'voice.startDictation' }))
  await screen.findByRole('button', { name: 'voice.finishDictation' })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(microphone.stop).toHaveBeenCalledOnce()
  expect(fetchVoice.mock.calls.some(([path]) => path.endsWith('/transcribe'))).toBe(false)
})

it('retires microphone capture when the workbench is retained behind another page', async () => {
  const mic = useMicrophone()
  const onChange = vi.fn()
  const composer = (active: boolean) => (
    <RetainedPageActive.Provider value={active}>
      <ComposerVoiceInput disabled={false} scope="task" value="draft" onChange={onChange} />
    </RetainedPageActive.Provider>
  )
  const view = render(composer(true))
  fireEvent.click(await screen.findByTestId('composer-voice-input'))
  await screen.findByTestId('voice-live-panel')
  await screen.findByRole('button', { name: 'voice.finishDictation' })
  view.rerender(composer(false))
  expect(mic.stop).toHaveBeenCalledOnce()
  expect(screen.queryByTestId('voice-live-panel')).not.toBeInTheDocument()
  view.rerender(composer(true))
  await screen.findByTestId('composer-voice-input')
  expect(mic.request).toHaveBeenCalledOnce()
  expect(fetchVoice.mock.calls.some(([path]) => path.endsWith('/transcribe'))).toBe(false)
  expect(onChange).not.toHaveBeenCalled()
})

it('does not rediscover the same Gateway for every ordinary text submission', async () => {
  useMicrophone()
  const submit = vi.fn()
  render(<DraftComposer onSubmit={submit} />)
  await screen.findByTestId('composer-voice-input')
  for (let i = 0; i < 3; i++) {
    fireEvent.click(screen.getByTestId('send-message-button'))
    await screen.findByTestId('composer-voice-input')
  }
  expect(submit).toHaveBeenCalledTimes(3)
  expect(fetchVoice.mock.calls.filter(([path]) => path.endsWith('/capabilities'))).toHaveLength(1)
})
