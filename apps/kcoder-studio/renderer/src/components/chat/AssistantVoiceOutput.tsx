import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useLayoutEffect,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { Square, Volume2 } from 'lucide-react'
import { createPortal } from 'react-dom'
import { SpeechReader } from '@/features/voice/SpeechReader'
import { navigateTo } from '@/lib/navigation'
import { canPlayVoice, useVoiceOutput } from '@/features/voice/useVoiceOutput'
import { useVoiceAvailability } from '@/features/voice/voiceService'
import { useTranslation } from '@/hooks/useTranslation'

import { useVoicePreferences } from '@/features/voice/preferences'
import { AutoReadContext, useAutoReadTarget } from './useAutoReadTarget'

const ReadSelectionContext = createContext<((text: string) => void) | null>(null)

export function MessageSelectionActions({
  left,
  top,
  apply,
  add,
  ask,
}: {
  left: number
  top: number
  apply: (action: (text: string) => void) => void
  add?: (text: string) => void
  ask?: (text: string) => void
}) {
  const { t } = useTranslation('common')
  const { t: chat } = useTranslation('chat')
  const read = useContext(ReadSelectionContext)
  const configured = useContext(VoiceOutputContext) !== null
  const toolbar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = toolbar.current
    if (!node) return
    const place = () => {
      const bounds = node.getBoundingClientRect()
      const margin = 6
      node.style.left =
        Math.max(
          margin,
          Math.min(left - bounds.width / 2, window.innerWidth - bounds.width - margin)
        ) + 'px'
      node.style.top =
        Math.max(
          margin,
          Math.min(top - bounds.height, window.innerHeight - bounds.height - margin)
        ) + 'px'
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [left, top, read, add, ask])
  if (!read && !add && !ask) return null
  const action =
    'inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-xs text-text-secondary hover:bg-muted hover:text-text-primary max-md:min-h-11'
  return createPortal(
    <div
      ref={toolbar}
      data-testid="message-selection-actions"
      className="fixed z-critical flex max-w-[calc(100vw-12px)] flex-wrap items-center gap-1 rounded-lg border border-border bg-base p-1 shadow-lg"
      onPointerDown={event => event.preventDefault()}
    >
      {read && (
        <button
          type="button"
          data-testid="read-selection-button"
          className={action}
          title={chat(configured ? 'voice.reader.selection' : 'voice.reader.setup')}
          aria-label={chat(configured ? 'voice.reader.selection' : 'voice.reader.setup')}
          onClick={() => apply(read)}
        >
          <Volume2 className="size-4" aria-hidden />
          {chat(configured ? 'voice.reader.read' : 'voice.reader.configure')}
        </button>
      )}
      {add && (
        <button
          type="button"
          data-testid="add-selection-to-conversation-button"
          className={action}
          onClick={() => apply(add)}
        >
          {t('workbench.add_selection_to_conversation')}
        </button>
      )}
      {ask && (
        <button
          type="button"
          data-testid="ask-selection-in-sidebar-button"
          className={action}
          onClick={() => apply(ask)}
        >
          {t('workbench.ask_selection_in_sidebar')}
        </button>
      )}
    </div>,
    document.body
  )
}

const VoiceOutputContext = createContext<ReturnType<typeof useVoiceOutput> | null>(null)

interface ConversationVoiceOutputProps {
  enabled: boolean
  ownerKey: string
  streamingId?: string
  settledId?: string
  awaitingId?: string
  attempt?: string
  children: ReactNode
}

export function ConversationVoiceOutput(props: ConversationVoiceOutputProps) {
  const { enabled, ownerKey, children } = props
  const { autoRead, tts: provider, voice: voiceId, speed } = useVoicePreferences()
  const { tts, manage } = useVoiceAvailability(enabled && canPlayVoice())
  const [selection, setSelection] = useState<{ owner: string; text: string } | null>(null)
  const readSelection = useCallback(
    (text: string) => {
      if (tts) setSelection({ owner: ownerKey, text })
      else navigateTo('/settings?voice=open')
    },
    [tts, ownerKey]
  )
  if (selection && (selection.owner !== ownerKey || !enabled || !tts)) setSelection(null)
  const voice = useVoiceOutput({
    enabled: enabled && tts,
    ownerKey: JSON.stringify([ownerKey, provider, voiceId, speed]),
  })
  const target = useAutoReadTarget(props, voice, autoRead && !selection, tts)
  return (
    <AutoReadContext.Provider value={target}>
      <VoiceOutputContext.Provider value={tts ? voice : null}>
        <ReadSelectionContext.Provider value={tts || manage ? readSelection : null}>
          {children}
        </ReadSelectionContext.Provider>
        {selection && (
          <SpeechReader
            initialText={selection.text}
            startOnOpen
            onClose={() => setSelection(null)}
          />
        )}
      </VoiceOutputContext.Provider>
    </AutoReadContext.Provider>
  )
}

interface AssistantVoiceOutputProps {
  messageKey: string
  text: string
  contentRef: RefObject<HTMLDivElement | null>
}

export function AssistantVoiceOutput({ messageKey, text, contentRef }: AssistantVoiceOutputProps) {
  const voice = useContext(VoiceOutputContext)
  const { t } = useTranslation('chat')
  if (!voice) return null

  const active = voice.activeKey === messageKey
  const ready = active && voice.status === 'ready'
  const label = t(ready ? 'voice.playAudio' : active ? 'voice.stopReading' : 'voice.readResponse')
  const Icon = active && !ready ? Square : Volume2
  return (
    <span className="relative flex shrink-0 items-center">
      <button
        type="button"
        data-testid="read-aloud-message-button"
        aria-label={label}
        aria-pressed={active}
        aria-busy={active && voice.status === 'loading'}
        title={label}
        onClick={() => {
          if (ready) {
            voice.play()
          } else if (active) {
            voice.stop()
          } else {
            const visibleText = contentRef.current?.innerText?.trim() || text
            voice.speak(visibleText, messageKey)
          }
        }}
        className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 aria-pressed:bg-muted aria-pressed:text-text-primary max-md:h-11 max-md:w-11"
      >
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {voice.error && voice.errorKey === messageKey && (
        <span
          role="status"
          className="absolute bottom-full left-0 z-10 mb-1 w-max max-w-56 rounded-md border border-border bg-base px-2 py-1 text-xs text-text-secondary shadow-sm"
        >
          {t(`voice.errors.${voice.error}`)}
        </span>
      )}
    </span>
  )
}
