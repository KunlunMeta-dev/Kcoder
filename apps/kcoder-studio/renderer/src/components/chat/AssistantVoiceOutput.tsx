import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useLayoutEffect,
  type ReactNode,
  type RefObject,
} from 'react'
import { Square, Volume2 } from 'lucide-react'
import { canPlayVoice, useVoiceOutput } from '@/features/voice/useVoiceOutput'
import { useVoiceAvailability } from '@/features/voice/voiceService'
import { useTranslation } from '@/hooks/useTranslation'

import { useVoicePreferences } from '@/features/voice/preferences'
import { isVoiceConversationActive } from '@/features/voice/useDuplexVoice'

const AutoReadContext = createContext<((id: string) => boolean) | null>(null)
const VoiceOutputContext = createContext<ReturnType<typeof useVoiceOutput> | null>(null)

interface ConversationVoiceOutputProps {
  enabled: boolean
  ownerKey: string
  streamingId?: string
  settledId?: string
  children: ReactNode
}

export function ConversationVoiceOutput(props: ConversationVoiceOutputProps) {
  const { enabled, ownerKey, children } = props
  const { autoRead, tts: provider, voice: voiceId, speed } = useVoicePreferences()
  const pending = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    pending.current = undefined
  }, [ownerKey, autoRead])
  useLayoutEffect(() => {
    if (props.streamingId && autoRead) pending.current = props.streamingId
  }, [props.streamingId, autoRead])
  const consume = useCallback((id: string) => {
    if (id !== pending.current || props.settledId !== id) return false
    pending.current = undefined
    return !document.hidden && !isVoiceConversationActive()
  }, [props.settledId])
  const { tts } = useVoiceAvailability(enabled && canPlayVoice())
  const voice = useVoiceOutput({
    enabled: enabled && tts,
    ownerKey: JSON.stringify([ownerKey, provider, voiceId, speed]),
  })
  return (
    <AutoReadContext.Provider value={autoRead ? consume : null}>
      <VoiceOutputContext.Provider value={tts ? voice : null}>
        {children}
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
  const consume = useContext(AutoReadContext)
  useEffect(() => {
    if (!voice || !consume?.(messageKey)) return
    const visible = contentRef.current?.innerText?.trim()
    if (visible) voice.speak(visible, messageKey)
  }, [voice, consume, contentRef, messageKey])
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
