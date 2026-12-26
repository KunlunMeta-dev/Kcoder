import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FileAudio, Play, Speech, Square } from 'lucide-react'
import { PreviewSaveAs } from '@/components/common/PreviewSaveAs'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'
import { navigateTo } from '@/lib/navigation'
import { useVoicePreferences } from './preferences'
import { buildSpeechFile, createSpeechCache } from './speechFile'
import { firstSpeechSegmentLimit, speechSegmentLimit, splitSpeech } from './speechSegments'
import { isVoiceConversationActive } from './useDuplexVoice'
import { stopDictation } from './useVoiceInput'
import { useVoiceOutput } from './useVoiceOutput'
import { voiceError, type VoiceError } from './voiceService'

function selectedDraft(button: HTMLButtonElement) {
  const editor = button
    .closest('form, [data-testid="project-chat-composer"]')
    ?.querySelector('[data-testid="chat-message-input"]')
  if (!editor) return ''
  if (editor instanceof HTMLTextAreaElement) {
    return editor.value.slice(editor.selectionStart, editor.selectionEnd).trim()
  }
  const selection = document.getSelection()
  if (
    !selection ||
    selection.isCollapsed ||
    !editor.contains(selection.anchorNode) ||
    !editor.contains(selection.focusNode)
  )
    return ''
  return selection.toString().trim()
}

export function SpeechReaderButton({
  configured,
  initialText = '',
  compact = false,
  className,
}: {
  configured: boolean
  initialText?: string
  compact?: boolean
  className?: string
}) {
  const { t } = useTranslation('chat')
  const [draft, setDraft] = useState<string | null>(null)
  const label = t(configured ? 'voice.reader.title' : 'voice.reader.setup')
  return (
    <>
      <button
        type="button"
        data-testid="open-speech-reader"
        aria-label={label}
        title={label}
        className={className}
        onMouseDown={event => {
          if (compact) event.preventDefault()
        }}
        onClick={event =>
          configured
            ? setDraft((compact && selectedDraft(event.currentTarget)) || initialText)
            : navigateTo('/settings?voice=open')
        }
      >
        <Speech className="size-4" aria-hidden />
        {!compact && label}
      </button>
      {configured && draft !== null && (
        <SpeechReader initialText={draft} onClose={() => setDraft(null)} />
      )}
    </>
  )
}

export function SpeechReader({
  initialText,
  startOnOpen = false,
  onClose,
}: {
  initialText: string
  startOnOpen?: boolean
  onClose: () => void
}) {
  const { t } = useTranslation('chat')
  const { tts, voice, speed } = useVoicePreferences()
  const [text, setText] = useState(initialText)
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const source = selected ?? text
  const selection = () => {
    const field = fieldRef.current
    if (!field || field.selectionStart === field.selectionEnd) return null
    return field.value.slice(field.selectionStart, field.selectionEnd).trim()
  }
  const [generatingCount, setGeneratingCount] = useState(0)
  const parts = useMemo(() => splitSpeech(source), [source])
  const settings = JSON.stringify([tts, voice, speed])
  const [synthesis] = useState(createSpeechCache)
  const [file, setFile] = useState<Blob | null>(null)
  const [progress, setProgress] = useState(0)
  const [failure, setFailure] = useState<VoiceError | null>(null)
  const generation = useRef<AbortController | null>(null)
  const [initialSettings] = useState(settings)
  const output = useVoiceOutput({
    enabled: initialSettings === settings,
    ownerKey: settings,
    synthesize: synthesis,
  })
  const { speak, stop } = output
  const playing = output.status !== 'idle'
  const ready = output.status === 'ready'
  const active = playing || progress > 0
  const error = failure ?? output.error
  const stopExport = () => {
    generation.current?.abort()
    generation.current = null
    setProgress(0)
  }
  useLayoutEffect(() => () => generation.current?.abort(), [])
  useLayoutEffect(() => {
    if (initialSettings !== settings) {
      generation.current?.abort()
      onClose()
    }
  }, [initialSettings, settings, onClose])
  useEffect(
    () =>
      listenAccountContextChanges(() => {
        generation.current?.abort()
        stop()
        onClose()
      }),
    [onClose, stop]
  )
  const start = () => {
    if (isVoiceConversationActive()) {
      setFailure('busy')
      return
    }
    stopDictation()
    setFailure(null)
    const current = selection() ?? text
    if (current.trim()) speak(current, 'manual')
  }
  // Only the explicit selection action requests immediate speech. A cancelled
  // mount (including a StrictMode probe) must not submit a second paid request.
  const startOnce = useRef(startOnOpen)
  useEffect(() => {
    if (!startOnce.current) return
    let retired = false
    queueMicrotask(() => {
      if (retired || !startOnce.current) return
      startOnce.current = false
      start()
    })
    return () => {
      retired = true
    }
  })
  const generate = async () => {
    const selectedNow = selection()
    const current = splitSpeech(selectedNow ?? text)
    if (active || generation.current || !current.length) return
    setSelected(selectedNow)
    setGeneratingCount(current.length)
    stop()
    const controller = new AbortController()
    generation.current = controller
    setFailure(null)
    setProgress(1)
    try {
      const result = await buildSpeechFile(current, synthesis, controller.signal, setProgress)
      if (!controller.signal.aborted && selection() === selectedNow) setFile(result)
    } catch (error) {
      if (!controller.signal.aborted) setFailure(voiceError(error))
    } finally {
      if (generation.current === controller) {
        generation.current = null
        setProgress(0)
      }
    }
  }

  return (
    <ModalDialog
      title={t('voice.reader.title')}
      testId="speech-reader"
      onClose={() => {
        if (text !== initialText && !window.confirm(t('voice.reader.discard'))) return
        stopExport()
        stop()
        onClose()
      }}
      closeLabel={t('voice.dismiss')}
      className="max-w-2xl"
    >
      <div className="mt-3 space-y-3 text-sm">
        <p className="text-text-secondary">{t('voice.reader.privacy')}</p>
        <textarea
          ref={fieldRef}
          rows={7}
          aria-label={t('voice.reader.text')}
          placeholder={t('voice.reader.placeholder')}
          className="block w-full resize-y rounded-xl border border-border bg-background p-3 text-sm leading-relaxed text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
          value={text}
          readOnly={progress > 0}
          onSelect={() => {
            const part = selection()
            if (part !== selected) {
              setSelected(part)
              setFile(null)
              setFailure(null)
            }
          }}
          onKeyDown={event => {
            if (event.key !== 'Escape') event.stopPropagation()
          }}
          onChange={event => {
            stop()
            setSelected(null)
            setText(event.target.value)
            setFile(null)
            setFailure(null)
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
          <span>
            {selected && t('voice.reader.selected')}
            {t('voice.reader.segments', {
              count: parts.length,
              first: firstSpeechSegmentLimit,
              limit: speechSegmentLimit,
            })}
          </span>
          <span>
            {voice || t('voice.reader.defaultVoice')} · {speed}×
          </span>
        </div>
        {error && (
          <p role="alert" className="text-destructive">
            {t('voice.errors.' + error)}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span role="status" className="mr-auto text-text-secondary">
            {active
              ? t(
                  progress
                    ? 'voice.reader.generating'
                    : ready
                      ? 'voice.playAudio'
                      : output.status === 'loading'
                        ? 'voice.reader.loading'
                        : 'voice.reader.playing',
                  { part: progress || output.part, total: progress ? generatingCount : output.total }
                )
              : file
                ? t('voice.reader.complete')
                : ''}
          </span>
          {file ? (
            <PreviewSaveAs name={parts.length === 1 ? 'speech.mp3' : 'speech.wav'} content={file} />
          ) : (
            !active && (
              <Button
                type="button"
                variant="outline"
                disabled={!parts.length}
                onClick={() => void generate()}
              >
                <FileAudio />
                {t('voice.reader.generate')}
              </Button>
            )
          )}
          {ready && (
            <Button type="button" variant="outline" onClick={output.play}>
              <Play />
              {t('voice.playAudio')}
            </Button>
          )}
          <Button
            type="button"
            disabled={!parts.length}
            onClick={progress ? stopExport : playing ? output.stop : start}
          >
            {active ? <Square /> : <Play />}
            {t(
              progress ? 'voice.reader.cancel' : playing ? 'voice.stopReading' : 'voice.reader.read'
            )}
          </Button>
        </div>
      </div>
    </ModalDialog>
  )
}
