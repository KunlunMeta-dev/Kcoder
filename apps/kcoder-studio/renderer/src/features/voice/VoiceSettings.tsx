import { useEffect, useMemo, useRef, useState } from 'react'
import { AudioLines, Gauge, Languages, Mic, Server, Volume2 } from 'lucide-react'
import {
  IconSelect,
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
} from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { needsPcmSpeech } from '../../../../shared/cloudSpeech.mjs'
import { SpeechReaderButton } from './SpeechReader'
import { VoiceServiceEditor } from './VoiceServiceEditor'
import { desktopHost } from '@/kcoder/desktopHost'
import { stopVoiceConversation } from './useDuplexVoice'
import { canRecordVoice, stopDictation, useVoiceInput } from './useVoiceInput'
import {
  checkVoice,
  voiceOptions,
  type VoiceConfig,
  type VoiceKind,
  type VoiceProvider,
} from './voiceService'
import {
  saveVoicePreferences,
  useVoicePreferences,
  type VoicePreferences,
  type VoiceLanguage,
} from './preferences'
import { useVoiceOutput } from './useVoiceOutput'

type Health = { asr: string; tts: string }
const action =
  'rounded-lg bg-surface px-3 py-2 text-sm text-text-primary hover:bg-muted disabled:opacity-50'

function MicrophoneAccess({ recording }: { recording: boolean }) {
  const { t } = useTranslation('chat')
  const microphone = desktopHost()?.microphone
  const [remembered, setRemembered] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!microphone) return
    let active = true
    const refresh = () => {
      void microphone.remembered().then(
        value => {
          if (active) setRemembered(value)
        },
        () => {}
      )
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
    }
  }, [microphone, recording])
  if (!microphone || !remembered) return null
  const forget = async () => {
    if (busy) return
    setBusy(true)
    try {
      if (!(await microphone.forget())) throw new Error('Microphone preference unavailable')
      stopDictation()
      stopVoiceConversation()
      setRemembered(false)
      setFailed(false)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsRow
      label={t('voice.microphoneAccess')}
      description={t(failed ? 'voice.forgetFailed' : 'voice.remembered')}
      control={
        <button type="button" className={action} disabled={busy} onClick={() => void forget()}>
          {t('voice.forget')}
        </button>
      }
    />
  )
}

export function VoiceSettings() {
  const { t } = useTranslation('chat')
  const prefs = useVoicePreferences()
  const [editor, setEditor] = useState<{ kind: VoiceKind; initial?: VoiceConfig }>()
  const [notice, setNotice] = useState('')
  const [transcript, setTranscript] = useState('')
  const section = useRef<HTMLElement>(null)
  const [catalog, setCatalog] = useState<{
    asr: VoiceProvider[]
    tts: VoiceProvider[]
    manage?: boolean
  }>({
    asr: [],
    tts: [],
  })
  const [failure, setFailure] = useState(false)
  const [loading, setLoading] = useState(true)
  const selection = useMemo(
    () => ({ asr: prefs.asr, model: prefs.model, tts: prefs.tts }),
    [prefs.asr, prefs.model, prefs.tts]
  )
  const [check, setCheck] = useState<{
    selection: typeof selection
    result: 'pending' | 'failed' | Health
  } | null>(null)
  const current = check?.selection === selection ? check.result : undefined
  const health = typeof current === 'object' ? current : undefined
  const checking = loading || current === 'pending'
  const probe = useRef<AbortController | null>(null)
  const selectedAsr = catalog.asr.find(item => item.id === (prefs.asr || 'default'))
  const selectedTts = catalog.tts.find(item => item.id === (prefs.tts || 'default'))
  const input = useVoiceInput({
    enabled: Boolean(selectedAsr) && !editor,
    ownerKey: JSON.stringify(['voice-settings', prefs.asr, prefs.model, prefs.language]),
    language:
      prefs.language === 'auto'
        ? undefined
        : prefs.language === 'ui'
          ? navigator.language
          : prefs.language,
    pcm: needsPcmSpeech(selectedAsr?.protocol),
    maxRecordingSeconds: 10,
    onTranscript: setTranscript,
  })
  const canTestVoice = !!selectedTts && (!prefs.voice || selectedTts.choices.includes(prefs.voice))
  const output = useVoiceOutput({
    enabled: canTestVoice,
    ownerKey: JSON.stringify(['settings', prefs.tts, prefs.voice, prefs.speed]),
  })
  const refresh = async () => {
    probe.current?.abort()
    const controller = new AbortController()
    probe.current = controller
    setCheck({ selection, result: 'pending' })
    setFailure(false)
    try {
      const options = await voiceOptions(controller.signal)
      if (controller.signal.aborted) return
      setCatalog(options)
      const result = await checkVoice(controller.signal, selection)
      if (!controller.signal.aborted) setCheck({ selection, result })
    } catch {
      if (!controller.signal.aborted) setCheck({ selection, result: 'failed' })
    } finally {
      if (probe.current === controller) probe.current = null
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    if (new URLSearchParams(window.location.search).get('voice') === 'open') {
      section.current?.scrollIntoView?.({ block: 'start' })
    }
    void voiceOptions(controller.signal)
      .then(options => {
        if (!controller.signal.aborted) setCatalog(options)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailure(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [])
  useEffect(
    () => () => {
      probe.current?.abort()
      probe.current = null
    },
    [selection]
  )
  const update = (patch: Partial<VoicePreferences>) => {
    try {
      saveVoicePreferences(patch)
      setFailure(false)
    } catch {
      setFailure(true)
    }
  }
  const saved = (kind: VoiceKind, id: string) => {
    output.stop()
    setEditor(undefined)
    setTranscript('')
    setNotice(id ? 'saved' : 'deleted')
    update(kind === 'asr' ? { asr: id, model: '' } : { tts: id, voice: '' })
    window.dispatchEvent(new Event('kcoder:voice-updated'))
  }
  const checkAfterSave = useRef(false)
  useEffect(() => {
    if (checkAfterSave.current) {
      checkAfterSave.current = false
      void refresh()
    }
  })
  const provider = (kind: 'asr' | 'tts') => {
    const entries = catalog[kind]
    const selected = kind === 'asr' ? selectedAsr : selectedTts
    const field = kind === 'asr' ? 'model' : 'voice'
    const label = t('voice.' + kind)
    const active = prefs[field] || selected?.choices[0]
    return (
      <>
        {catalog.manage && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
            <span className="text-sm font-medium">{t('voice.editor.' + kind)}</span>
            <div className="flex gap-2">
              {selected?.config && (
                <button
                  type="button"
                  className={action}
                  onClick={() => setEditor({ kind, initial: selected.config })}
                >
                  {t('voice.editor.edit')}
                </button>
              )}
              <button type="button" className={action} onClick={() => setEditor({ kind })}>
                {t('voice.editor.add')}
              </button>
            </div>
          </div>
        )}
        <SettingsRow
          label={label}
          description={health ? t('voice.health.' + health[kind]) : undefined}
          control={
            entries.length ? (
              <IconSelect
                icon={<Server />}
                aria-label={label}
                value={selected?.id ?? ''}
                onChange={event => {
                  const item = entries.find(entry => entry.id === event.target.value)
                  if (item)
                    update(
                      kind === 'asr' ? { asr: item.id, model: '' } : { tts: item.id, voice: '' }
                    )
                }}
              >
                {!selected && (
                  <option value="" disabled>
                    {t(prefs[kind] ? 'voice.errors.unavailable' : 'voice.selectProvider')}
                  </option>
                )}
                {entries.map(entry => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label === 'default' ? entry.choices[0] : entry.label}
                  </option>
                ))}
              </IconSelect>
            ) : (
              <span className="text-sm text-text-muted">
                {t(checking ? 'voice.checking' : 'voice.health.disabled')}
              </span>
            )
          }
        />
        {selected && (
          <SettingsRow
            label={t('voice.' + field)}
            control={
              <IconSelect
                icon={kind === 'asr' ? <Mic /> : <AudioLines />}
                value={active}
                aria-label={t('voice.' + field)}
                onChange={event => update({ [field]: event.target.value })}
              >
                {active && !selected.choices.includes(active) && (
                  <option value={active} disabled>
                    {t('voice.errors.unavailable')}
                  </option>
                )}
                {selected.choices.map(item => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </IconSelect>
            }
          />
        )}
      </>
    )
  }
  const playing = output.status !== 'idle'
  const sampleLabel =
    output.status === 'ready' ? 'playAudio' : playing ? 'stopReading' : 'testVoice'
  return (
    <section
      ref={section}
      id="voice-settings"
      className="mt-5 scroll-mt-4"
      aria-label={t('voice.settings')}
    >
      <h2 className="mb-2 text-sm font-semibold text-text-primary">{t('voice.settings')}</h2>
      <p className="mb-3 text-sm text-text-secondary">{t('voice.editor.guide')}</p>
      {!loading && !catalog.manage && !failure && (
        <p className="mb-2 text-sm text-text-secondary">{t('voice.editor.readonly')}</p>
      )}
      {editor && (
        <VoiceServiceEditor
          {...editor}
          close={() => setEditor(undefined)}
          saved={(kind, id) => {
            checkAfterSave.current = true
            saved(kind, id)
          }}
        />
      )}
      {notice && (
        <p className="mb-2 text-sm text-text-secondary" role="status">
          {t('voice.editor.' + notice)}
        </p>
      )}
      <SettingsGroup>
        {provider('asr')}
        <MicrophoneAccess recording={input.status === 'listening'} />
        {selectedAsr && (
          <SettingsRow
            label={t('voice.editor.record')}
            description={
              input.error
                ? t('voice.errors.' + input.error)
                : transcript || t('voice.editor.recordHint')
            }
            control={
              <button
                type="button"
                className={action}
                disabled={!canRecordVoice() || !['idle', 'listening'].includes(input.status)}
                onClick={() => {
                  if (input.status === 'listening') input.stop()
                  else {
                    setTranscript('')
                    void input.start()
                  }
                }}
              >
                {t(
                  input.status === 'idle'
                    ? 'voice.editor.record'
                    : input.status === 'listening'
                      ? 'voice.finishDictation'
                      : 'voice.checking'
                )}
              </button>
            }
          />
        )}
        <SettingsRow
          label={t('voice.language')}
          control={
            <IconSelect
              icon={<Languages />}
              aria-label={t('voice.language')}
              value={prefs.language}
              onChange={event => update({ language: event.target.value as VoiceLanguage })}
            >
              {['auto', 'ui', 'zh', 'en'].map(item => (
                <option key={item} value={item}>
                  {t('voice.languages.' + item)}
                </option>
              ))}
            </IconSelect>
          }
        />
        {provider('tts')}
        <SettingsRow
          label={t('voice.reader.title')}
          description={t(canTestVoice ? 'voice.reader.hint' : 'voice.reader.missing')}
          control={
            canTestVoice ? (
              <SpeechReaderButton
                configured
                className={action + ' inline-flex items-center gap-1.5'}
              />
            ) : undefined
          }
        />
        <SettingsRow
          label={t('voice.speed')}
          control={
            <IconSelect
              icon={<Gauge />}
              aria-label={t('voice.speed')}
              value={prefs.speed}
              onChange={event => update({ speed: Number(event.target.value) })}
            >
              {[0.75, 1, 1.25, 1.5, 2].map(speed => (
                <option key={speed} value={speed}>
                  {speed}×
                </option>
              ))}
            </IconSelect>
          }
        />
        <SettingsRow
          label={t('voice.autoRead')}
          description={t('voice.autoReadHint')}
          control={
            <SettingsSwitch
              aria-label={t('voice.autoRead')}
              checked={prefs.autoRead}
              onCheckedChange={autoRead => update({ autoRead })}
            />
          }
        />
        <SettingsRow
          label={t('voice.check')}
          description={t('voice.serviceHint')}
          control={
            <>
              <button
                type="button"
                className={action}
                disabled={checking}
                onClick={() => void refresh()}
              >
                {t(checking ? 'voice.checking' : 'voice.check')}
              </button>
              <button
                type="button"
                className={action}
                disabled={!canTestVoice}
                onClick={() => {
                  if (output.status === 'ready') output.play()
                  else if (playing) output.stop()
                  else output.speak(t('voice.sample'), 'sample')
                }}
              >
                <Volume2 className="mr-1 inline size-4" />
                {t('voice.' + sampleLabel)}
              </button>
            </>
          }
        />
      </SettingsGroup>
      {(failure || current === 'failed' || output.error) && (
        <p role="alert" className="mt-2 text-sm text-text-secondary">
          {t('voice.errors.' + (output.error ?? 'failed'))}
        </p>
      )}
    </section>
  )
}
