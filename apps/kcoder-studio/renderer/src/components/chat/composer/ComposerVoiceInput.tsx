import { Headphones, Loader2, Mic, PhoneOff, Play, Square, X } from 'lucide-react'
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import { useWorkbenchPaneActive } from '@/components/layout/workbenchPaneStack'
import { canPlayVoice } from '@/features/voice/useVoiceOutput'
import { SpeechReaderButton } from '@/features/voice/SpeechReader'
import { useRetainedPageVisible } from '@/components/layout/retainedPageState'
import { navigateTo } from '@/lib/navigation'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { canRecordVoice, stopDictation, useVoiceInput } from '@/features/voice/useVoiceInput'
import { useVoiceAvailability } from '@/features/voice/voiceService'
import { useDuplexVoice, type VoiceConversation } from '@/features/voice/useDuplexVoice'
import { supportsDuplex } from '@/features/voice/duplexAudio'
import { useVoicePreferences } from '@/features/voice/preferences'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'

interface ComposerVoiceInputProps {
  disabled: boolean
  scope: string
  value: string
  onChange: (value: string) => void
  targetId?: string
  captionHost?: HTMLDivElement | null
  conversation?: VoiceConversation
}

function DuplexCaption({ text }: { text: string }) {
  const { t } = useTranslation('chat')
  const caption = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    if (!text) follow.current = true
    const node = caption.current
    if (node && follow.current) node.scrollTop = node.scrollHeight
  }, [text])
  useLayoutEffect(() => {
    const node = caption.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      ref={caption}
      data-testid="voice-live-caption"
      role="log"
      aria-label={t('voice.captions')}
      aria-live="polite"
      dir="auto"
      onScroll={event => {
        const node = event.currentTarget
        follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 4
      }}
      className="processing-preview-scrollbar max-h-[calc(3lh+0.25rem)] min-w-0 select-text overflow-y-auto overscroll-contain whitespace-pre-wrap px-1 py-0.5 text-chat text-text-primary [overflow-wrap:anywhere]"
    >
      {text || <span className="text-text-secondary">{t('voice.captions')}</span>}
    </div>
  )
}

const iconButton =
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 aria-pressed:bg-muted aria-pressed:text-text-primary disabled:opacity-50 max-md:h-11 max-md:w-11'

interface VoiceMount {
  anchor: HTMLDivElement
  props: ComposerVoiceInputProps
}

const VoiceSlot = createContext<Dispatch<SetStateAction<VoiceMount | null>> | null>(null)

// A first submission replaces the blank pane with a different React tree.
// Keep capture in the workbench and portal only the controls into the active pane.
export function WorkbenchVoiceHost({ children }: { children: ReactNode }) {
  const [mount, setMount] = useState<VoiceMount | null>(null)
  return (
    <VoiceSlot.Provider value={setMount}>
      {children}
      {mount && <VoiceSurface {...mount.props} anchor={mount.anchor} />}
    </VoiceSlot.Provider>
  )
}

export function ComposerVoiceInput(props: ComposerVoiceInputProps) {
  const register = useContext(VoiceSlot)
  const active = useWorkbenchPaneActive()
  const instance = useId()
  const visible = useRetainedPageVisible()
  const anchor = useRef<HTMLDivElement>(null)
  const hosted = !!register && !!props.conversation
  useLayoutEffect(() => {
    const element = anchor.current
    if (!register || !hosted || !visible || !active || !element) return
    // Separate even two blank panes with the same project and device.
    const next = {
      anchor: element,
      props: { ...props, scope: JSON.stringify([instance, props.scope]) },
    }
    register(next)
    return () => register(current => (current === next ? null : current))
  }, [active, hosted, instance, props, register, visible])

  if (!visible || !active) return null
  return hosted ? <div ref={anchor} className="contents" /> : <VoiceSurface {...props} />
}

function VoiceSurface(props: ComposerVoiceInputProps & { anchor?: HTMLDivElement }) {
  const inline = (node: ReactNode) => (props.anchor ? createPortal(node, props.anchor) : node)
  const supported = canRecordVoice() || supportsDuplex()
  const services = useVoiceAvailability(supported || canPlayVoice())
  const { t, i18n } = useTranslation('chat')
  const prefs = useVoicePreferences()
  const language =
    prefs.language === 'ui'
      ? i18n?.resolvedLanguage
      : prefs.language === 'auto'
        ? undefined
        : prefs.language
  const serviceKey = JSON.stringify([prefs.asr, prefs.model, prefs.tts, prefs.voice, language])
  const reader =
    canPlayVoice() && (services.tts || services.manage) ? (
      <SpeechReaderButton
        key={'speech-reader:' + props.scope}
        compact
        className={iconButton}
        configured={services.tts}
        initialText={props.value}
      />
    ) : null
  if (!supported) return inline(reader)
  if (!services.asr)
    return inline(
      services.manage ? (
        <>
          <button
            type="button"
            className={iconButton}
            aria-label={t('voice.editor.setup')}
            title={t('voice.editor.setup')}
            onClick={() => navigateTo('/settings?voice=open')}
          >
            <Mic className="size-4" />
          </button>
          {reader}
          {props.conversation && supportsDuplex() && (
            <button
              type="button"
              className={iconButton}
              aria-label={t('voice.editor.setupCall')}
              title={t('voice.editor.setupCall')}
              onClick={() => navigateTo('/settings?voice=open')}
            >
              <Headphones className="size-4" />
            </button>
          )}
        </>
      ) : (
        reader
      )
    )
  return (
    <>
      <ComposerVoiceControl
        key={props.anchor ? serviceKey : props.scope}
        {...props}
        language={language}
        serviceKey={serviceKey}
        services={services}
      />
      {inline(reader)}
    </>
  )
}

function ComposerVoiceControl({
  disabled,
  scope,
  value,
  onChange,
  conversation,
  targetId,
  captionHost,
  services,
  language,
  serviceKey,
  anchor,
}: ComposerVoiceInputProps & {
  services: ReturnType<typeof useVoiceAvailability>
  serviceKey: string
  language?: string
  anchor?: HTMLDivElement
}) {
  const { t } = useTranslation('chat')
  const hintId = useId()
  const root = useRef<HTMLDivElement>(null)
  const [confirmScope, setConfirmScope] = useState<string | null>(null)
  const confirm = confirmScope === scope
  if (confirmScope !== null && !confirm) setConfirmScope(null)
  const { tts, asrPcm, asrMaxRecordingSeconds = 55 } = services
  const owner = JSON.stringify([scope, serviceKey])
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
          setConfirmScope(null)
        }
      }),
    [targetId, cancelDictation, closeCall]
  )
  const active = voice.status !== 'idle'
  const cancellable = voice.status === 'starting' || voice.status === 'transcribing'
  const toggle = () => {
    duplex.dismiss()
    setConfirmScope(null)
    if (!active) voice.start()
    else if (cancellable) voice.cancel()
    else voice.stop()
  }
  useEffect(() => {
    if (!active && !confirm && !duplex.active) return
    // Claim Escape before the workbench's global shortcuts consume it or
    // interrupt an unrelated running turn.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.repeat) return
      event.preventDefault()
      event.stopPropagation()
      cancelDictation()
      closeCall()
      setConfirmScope(null)
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [active, confirm, duplex.active, cancelDictation, closeCall])
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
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

  const controls = (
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
      {conversation && !tts && services.manage && supportsDuplex() && !active && (
        <button
          type="button"
          className={iconButton}
          aria-label={t('voice.editor.setupCall')}
          title={t('voice.editor.setupCall')}
          onClick={() => navigateTo('/settings?voice=open')}
        >
          <Headphones className="size-4" />
        </button>
      )}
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
            else setConfirmScope(confirm ? null : scope)
          }}
        >
          {duplex.active ? <PhoneOff className="size-4" /> : <Headphones className="size-4" />}
        </button>
      )}
      {(active || error || confirm || duplex.active) &&
        createPortal(
          <div
            data-testid="voice-live-panel"
            className={cn(
              'text-sm text-text-primary',
              duplex.active
                ? 'min-w-0 rounded-dialog border border-border/60 bg-background/60 px-3 pb-2 pt-2.5 shadow-[0_3px_8px_rgba(0,0,0,0.04),0_0_20px_rgba(0,0,0,0.05)] backdrop-blur-md forced-colors:bg-background'
                : 'w-fit rounded-2xl border border-border bg-surface p-3 shadow-lg',
              duplex.active && captionHost
                ? 'relative mb-2 w-full'
                : 'fixed inset-x-3 bottom-5 z-50 mx-auto max-w-[calc(100vw-1.5rem)]'
            )}
          >
            {confirm && !duplex.active && (
              <div className="max-w-sm">
                <p className="font-medium">{t('voice.startCall')}</p>
                <p className="my-2 text-text-secondary">
                  {t(conversation?.canSend ? 'voice.confirm' : 'voice.draftFirst')}
                </p>
                <div className="flex justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setConfirmScope(null)}
                    className="min-h-11 px-2"
                  >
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
                      setConfirmScope(null)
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
              <>
                <DuplexCaption
                  text={duplex.notice ? t('voice.errors.' + duplex.notice) : duplex.caption}
                />
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  <span
                    className="flex h-5 shrink-0 items-center gap-0.5 pl-1 text-focus"
                    aria-hidden="true"
                  >
                    {Array.from({ length: 14 }, (_, i) => (
                      <span
                        key={i}
                        className="w-0.5 rounded-full bg-current"
                        style={{ height: 16 + (duplex.levels.at(i - 14) ?? 0) * 84 + '%' }}
                      />
                    ))}
                  </span>
                  <span role="status" className="min-w-0 text-xs text-text-secondary">
                    {t('voice.' + status)}
                  </span>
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
                    className="ml-auto flex min-h-8 shrink-0 items-center gap-1.5 rounded-full bg-destructive/10 px-3 text-destructive hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 max-md:min-h-11"
                    onClick={duplex.close}
                  >
                    <PhoneOff className="size-4" />
                    {t('voice.endCall')}
                  </button>
                </div>
              </>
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
                    <div className="min-w-0">
                      <div className="tabular-nums">
                        {t('voice.recordingTime', {
                          elapsed: voice.elapsed,
                          limit: asrMaxRecordingSeconds,
                        })}
                      </div>
                      {voice.autoStop && (
                        <div className="text-xs text-text-secondary">{t('voice.stopOnPause')}</div>
                      )}
                    </div>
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
          duplex.active && captionHost ? captionHost : document.body
        )}
    </div>
  )
  return anchor ? createPortal(controls, anchor) : controls
}
