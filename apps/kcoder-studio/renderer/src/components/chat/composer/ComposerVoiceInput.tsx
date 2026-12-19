import { Headphones, Loader2, Mic, PhoneOff, Play, Square, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { canRecordVoice, stopDictation, useVoiceInput } from '@/features/voice/useVoiceInput'
import { useVoiceAvailability } from '@/features/voice/voiceService'
import { useDuplexVoice, type VoiceConversation } from '@/features/voice/useDuplexVoice'
import { supportsDuplex } from '@/features/voice/duplexAudio'
import { useVoicePreferences } from '@/features/voice/preferences'
import { useTranslation } from '@/hooks/useTranslation'

interface ComposerVoiceInputProps {
  disabled: boolean
  scope: string
  value: string
  onChange: (value: string) => void
  targetId?: string
  conversation?: VoiceConversation
}

const iconButton =
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 aria-pressed:bg-muted aria-pressed:text-text-primary disabled:opacity-50 max-md:h-11 max-md:w-11'

export function ComposerVoiceInput(props: ComposerVoiceInputProps) {
  // Discovery belongs to the Gateway. A draft change only retires the capture.
  const supported = canRecordVoice() || supportsDuplex()
  const services = useVoiceAvailability(supported)
  if (!supported || !services.asr) return null
  return <ComposerVoiceControl key={props.scope} {...props} services={services} />
}

function ComposerVoiceControl({
  disabled,
  scope,
  value,
  onChange,
  conversation,
  targetId,
  services,
}: ComposerVoiceInputProps & { services: ReturnType<typeof useVoiceAvailability> }) {
  const { t, i18n } = useTranslation('chat')
  const hintId = useId()
  const root = useRef<HTMLDivElement>(null)
  const [confirm, setConfirm] = useState(false)
  const { tts, asrPcm, asrMaxRecordingSeconds = 55 } = services
  const prefs = useVoicePreferences()
  const language =
    prefs.language === 'ui'
      ? i18n?.resolvedLanguage
      : prefs.language === 'auto'
        ? undefined
        : prefs.language
  const owner = JSON.stringify([scope, prefs.asr, prefs.model, prefs.tts, prefs.voice, language])
  const append = (text: string) => {
    const separator = value && !/\s$/.test(value) ? ' ' : ''
    onChange(value + separator + text)
  }
  const voice = useVoiceInput({
    enabled: !disabled,
    ownerKey: owner,
    language,
    pcm: asrPcm,
    maxRecordingSeconds: asrMaxRecordingSeconds,
    onTranscript: append,
  })
  const duplex = useDuplexVoice({
    enabled: tts && !disabled && !!conversation,
    scope: owner,
    language,
    seconds: asrMaxRecordingSeconds,
    conversation,
    preserve: append,
  })
  const cancelDictation = voice.cancel
  const closeCall = duplex.close
  useEffect(
    () =>
      listenAccountContextChanges(id => {
        if (!targetId || targetId === id) {
          cancelDictation()
          closeCall()
          setConfirm(false)
        }
      }),
    [targetId, cancelDictation, closeCall]
  )
  const active = voice.status !== 'idle'
  const cancellable = voice.status === 'starting' || voice.status === 'transcribing'
  const toggle = () => {
    duplex.dismiss()
    setConfirm(false)
    if (!active) voice.start()
    else if (cancellable) voice.cancel()
    else voice.stop()
  }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if (event.key === 'Escape' && (active || confirm || duplex.active)) {
        event.preventDefault()
        voice.cancel()
        duplex.close()
        setConfirm(false)
      }
      if (
        event.code === 'Space' &&
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        !disabled &&
        !duplex.active &&
        canRecordVoice() &&
        root.current
          ?.closest('form, [data-testid="project-chat-composer"]')
          ?.contains(document.activeElement)
      ) {
        event.preventDefault()
        toggle()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  })
  const label = t(
    !active
      ? 'voice.startDictation'
      : cancellable
        ? 'voice.cancelDictation'
        : 'voice.finishDictation'
  )
  const error = voice.error ?? duplex.error
  const pending = duplex.output.status === 'loading'
  const playing = duplex.output.status === 'playing'
  const ready = duplex.output.status === 'ready'
  const status =
    duplex.status === 'speaking' || duplex.status === 'transcribing'
      ? duplex.status
      : playing
        ? 'playing'
        : pending
          ? 'synthesizing'
          : duplex.status

  return (
    <div ref={root} className="relative flex shrink-0 items-center">
      {canRecordVoice() && !duplex.active && (
        <button
          type="button"
          data-testid="composer-voice-input"
          aria-label={label}
          aria-describedby={hintId}
          aria-keyshortcuts="Control+Shift+Space Meta+Shift+Space"
          aria-pressed={active}
          title={active ? label : label + ' · Ctrl+Shift+Space'}
          disabled={disabled || voice.status === 'stopping'}
          onClick={toggle}
          className={iconButton}
        >
          {cancellable ? (
            <Loader2 className="size-4 animate-spin" />
          ) : active ? (
            <Square className="size-4" />
          ) : (
            <Mic className="size-4" />
          )}
        </button>
      )}
      <span id={hintId} className="sr-only">
        {t('voice.recognitionService')}
      </span>
      {conversation && tts && supportsDuplex() && !active && (
        <button
          type="button"
          data-testid="voice-duplex-toggle"
          className={iconButton}
          aria-label={t(duplex.active ? 'voice.endCall' : 'voice.startCall')}
          aria-pressed={duplex.active}
          title={t(duplex.active ? 'voice.endCall' : 'voice.startCall')}
          disabled={disabled}
          onClick={() => {
            voice.cancel()
            duplex.dismiss()
            if (duplex.active) duplex.close()
            else setConfirm(!confirm)
          }}
        >
          {duplex.active ? <PhoneOff className="size-4" /> : <Headphones className="size-4" />}
        </button>
      )}
      {(active || error || confirm || duplex.active) &&
        createPortal(
          <div
            data-testid="voice-live-panel"
            className="fixed inset-x-3 bottom-5 z-50 mx-auto w-fit max-w-[calc(100vw-1.5rem)] rounded-2xl border border-border bg-surface p-3 text-sm text-text-primary shadow-lg"
          >
            {confirm && !duplex.active && (
              <div className="max-w-sm">
                <p className="font-medium">{t('voice.startCall')}</p>
                <p className="my-2 text-text-secondary">
                  {t(conversation?.canSend ? 'voice.confirm' : 'voice.draftFirst')}
                </p>
                <div className="flex justify-end gap-3">
                  <button type="button" onClick={() => setConfirm(false)} className="min-h-11 px-2">
                    {t('voice.dismiss')}
                  </button>
                  <button
                    type="button"
                    disabled={
                      !conversation?.canSend ||
                      disabled ||
                      conversation.busy ||
                      conversation.submitting
                    }
                    onClick={() => {
                      setConfirm(false)
                      stopDictation()
                      voice.cancel()
                      duplex.start()
                    }}
                    className="min-h-11 rounded-lg bg-text-primary px-3 text-background disabled:opacity-50"
                  >
                    {t('voice.connect')}
                  </button>
                </div>
              </div>
            )}
            {duplex.active && (
              <div className="max-w-md">
                <div className="flex items-center gap-3">
                  <span
                    className="flex h-7 w-20 items-center justify-center gap-0.5"
                    aria-hidden="true"
                  >
                    {duplex.levels.map((level, i) => (
                      <span
                        key={i}
                        className="w-0.5 rounded-full bg-text-primary"
                        style={{ height: 12 + level * 88 + '%' }}
                      />
                    ))}
                  </span>
                  <span role="status">{t('voice.' + status)}</span>
                  {ready && (
                    <button
                      className={iconButton}
                      type="button"
                      aria-label={t('voice.playAudio')}
                      onClick={duplex.output.play}
                    >
                      <Play className="size-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="ml-auto flex min-h-11 items-center gap-1 rounded-lg bg-muted px-3"
                    onClick={duplex.close}
                  >
                    <PhoneOff className="size-4" />
                    {t('voice.endCall')}
                  </button>
                </div>
                {duplex.caption && (
                  <p className="mt-1 max-h-24 overflow-auto break-words text-text-secondary">
                    {duplex.caption}
                  </p>
                )}
              </div>
            )}
            {active && (
              <div className="flex items-center gap-2">
                {voice.status === 'listening' && (
                  <>
                    <meter
                      min="0"
                      max="1"
                      value={voice.level}
                      className="w-14"
                      aria-label={t('voice.volume')}
                    />
                    <span className="tabular-nums">
                      {voice.elapsed} / {asrMaxRecordingSeconds} s
                    </span>
                  </>
                )}
                {voice.status === 'listening' ? (
                  <button
                    type="button"
                    className="min-h-11 rounded-lg bg-muted px-3"
                    onClick={voice.stop}
                  >
                    {t('voice.insert')}
                  </button>
                ) : (
                  <span role="status">{t('voice.' + voice.status)}</span>
                )}
                <button
                  type="button"
                  className={iconButton}
                  aria-label={t('voice.discard')}
                  onClick={voice.cancel}
                >
                  <X className="size-4" />
                </button>
              </div>
            )}
            {error && (
              <div className="flex max-w-sm items-center gap-2">
                <span role="status">{t('voice.errors.' + error)}</span>
                {voice.canRetry && (
                  <button
                    className="min-h-11 shrink-0 rounded-lg bg-muted px-2"
                    type="button"
                    onClick={voice.retryRecording}
                  >
                    {t('voice.retry')}
                  </button>
                )}
                <button
                  className={iconButton}
                  type="button"
                  aria-label={t('voice.dismiss')}
                  onClick={() => {
                    voice.cancel()
                    duplex.close()
                    duplex.dismiss()
                  }}
                >
                  <X className="size-4" />
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  )
}
