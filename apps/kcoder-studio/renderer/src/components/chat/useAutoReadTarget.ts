import { createContext, useContext, useLayoutEffect, useMemo, useRef } from 'react'
import { useRetainedPageVisible } from '@/components/layout/retainedPageState'
import { firstSpeechSegmentLimit } from '@/features/voice/speechSegments'
import { isVoiceConversationActive } from '@/features/voice/useDuplexVoice'
import { isDictationActive } from '@/features/voice/useVoiceInput'
import type { useVoiceOutput } from '@/features/voice/useVoiceOutput'
import { listenAccountContextChanges } from '@/kcoder/accountContextEvents'

interface ReadTarget {
  id: string
  streaming: boolean
  discard: () => void
  rendered: (element: HTMLDivElement, source: string) => void | (() => void)
}

interface Conversation {
  enabled: boolean
  ownerKey: string
  streamingId?: string
  settledId?: string
  awaitingId?: string
  attempt?: string
}

export const AutoReadContext = createContext<ReadTarget | null>(null)

export function useAutoReadBody(id: string, streaming: boolean, eligible: boolean) {
  const target = useContext(AutoReadContext)
  const current = target?.id === id && target.streaming === streaming ? target : null
  useLayoutEffect(() => {
    if (current && !eligible) current.discard()
  }, [current, eligible])
  return eligible ? current?.rendered : undefined
}

function occupied() {
  return document.hidden || isVoiceConversationActive() || isDictationActive()
}

export function useAutoReadTarget(
  { enabled, ownerKey, streamingId, settledId, awaitingId, attempt }: Conversation,
  { prepare, discardLead, speakConfirmed }: ReturnType<typeof useVoiceOutput>,
  autoRead: boolean,
  available: boolean
) {
  const visible = useRetainedPageVisible()
  const listen = enabled && autoRead && visible
  const pending = useRef<{ id: string; attempt?: string } | null>(null)
  useLayoutEffect(() => {
    pending.current = null
    discardLead()
    if (!listen) return
    const reset = () => {
      pending.current = null
      discardLead()
    }
    const onVisibility = () => {
      if (document.hidden) reset()
    }
    const unsubscribe = listenAccountContextChanges(reset)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      unsubscribe()
    }
  }, [listen, ownerKey, discardLead])

  // A row may settle before the turn does. Only consume a tail we saw live,
  // and keep it across that short wait, never on history load or another attempt.
  useLayoutEffect(() => {
    const previous = pending.current
    const changed =
      previous &&
      (previous.id !== (streamingId ?? settledId ?? awaitingId) ||
        (previous.attempt && attempt && previous.attempt !== attempt))
    if (!listen || occupied() || changed) {
      pending.current = null
      discardLead()
    }
    if (listen && streamingId && !occupied()) {
      pending.current = { id: streamingId, attempt: attempt ?? pending.current?.attempt }
    }
    if (!available) discardLead()
  }, [listen, streamingId, settledId, awaitingId, available, discardLead, ownerKey, attempt])

  return useMemo<ReadTarget | null>(() => {
    const id = streamingId ?? settledId
    if (!listen || !id || !available) return null
    let preparedPrefix = ''
    const discard = () => {
      preparedPrefix = ''
      discardLead()
    }
    return {
      id,
      streaming: Boolean(streamingId),
      discard,
      rendered(element, source) {
        if (pending.current?.id !== id) return
        if (occupied()) {
          if (!streamingId) pending.current = null
          discard()
          return
        }
        // Avoid forcing layout on every token once the first clip is in flight.
        const prefix = streamingId ? source.slice(0, firstSpeechSegmentLimit * 4) : ''
        if (streamingId) {
          if (preparedPrefix && prefix.startsWith(preparedPrefix)) return
          // Only the rendered text determines the cut. Markdown markup may
          // add characters and punctuation that the reader does not speak.
          if (prefix.length < firstSpeechSegmentLimit) {
            if (preparedPrefix) discard()
            return
          }
        }
        if (
          element.closest('[hidden], [aria-hidden="true"]') ||
          element.checkVisibility?.() === false
        ) {
          if (!streamingId) pending.current = null
          discard()
          return
        }
        if (streamingId) {
          const key = JSON.stringify([ownerKey, attempt ?? pending.current.attempt ?? id])
          const read = () => {
            if (pending.current?.id !== id || occupied() || !element.isConnected) return true
            const text = (element.innerText ?? element.textContent ?? '').trim()
            if (!prepare(text, id, key, prefix)) return false
            preparedPrefix = prefix
            return true
          }
          if (read()) return
          // Streamdown commits its updated blocks in a React transition, which
          // can finish after this effect even for the last chunk in a burst.
          const observer = new MutationObserver(() => {
            if (read()) observer.disconnect()
          })
          observer.observe(element, { childList: true, characterData: true, subtree: true })
          return () => observer.disconnect()
        }
        pending.current = null
        const text = (element.innerText ?? element.textContent ?? '').trim()
        if (text) speakConfirmed(text, id)
        else discard()
      },
    }
  }, [
    listen,
    available,
    ownerKey,
    attempt,
    streamingId,
    settledId,
    prepare,
    discardLead,
    speakConfirmed,
  ])
}
