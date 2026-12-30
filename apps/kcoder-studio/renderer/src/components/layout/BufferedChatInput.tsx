import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { ChatInput, type ChatInputProps, type ChatSubmitOptions } from '@/components/chat/ChatInput'
import type { ComposerEditorHandle } from '@/components/chat/composer/ComposerProseMirrorEditor'

export interface BufferedChatInputInsertion {
  id: number
  text: string
  reviewReference?: string
  scopeKey?: string
  isCurrent?: () => boolean
}

interface BufferedChatInputProps extends Omit<ChatInputProps, 'composerEditorRef'> {
  insertion?: BufferedChatInputInsertion | null
  insertionScopeKey?: string
}

export const BufferedChatInput = memo(function BufferedChatInput({
  value,
  onChange,
  onSubmit,
  insertion,
  insertionScopeKey,
  ...props
}: BufferedChatInputProps) {
  const scopeKey = insertionScopeKey ?? props.projectChat?.scopeKey
  const [draftState, setDraftState] = useState(() => ({
    scopeKey,
    sourceValue: value,
    draft: value,
  }))
  const draft =
    draftState.scopeKey === scopeKey && draftState.sourceValue === value ? draftState.draft : value
  const draftRef = useRef(draft)
  const editorRef = useRef<ComposerEditorHandle | null>(null)
  const appliedInsertionIdRef = useRef<number | null>(null)

  useEffect(() => {
    draftRef.current = value
    return () => {
      const pendingDraft = draftRef.current
      if (pendingDraft !== value) {
        onChange(pendingDraft)
      }
    }
  }, [onChange, scopeKey, value])

  useEffect(() => {
    if (!insertion || appliedInsertionIdRef.current === insertion.id) return
    if (insertion.scopeKey !== undefined && insertion.scopeKey !== scopeKey) return
    if (insertion.isCurrent?.() === false) return
    appliedInsertionIdRef.current = insertion.id
    // The click ID changes when the review reopens. If its reference remains,
    // continue the same instructions without replacing the document or undo history.
    const reference = insertion.reviewReference
    const match = reference ? draft.indexOf(reference) : -1
    if (reference && match >= 0) {
      const editor = editorRef.current
      if (editor?.getSnapshot().value === draft) {
        const suffix = insertion.text.slice(insertion.text.indexOf(reference) + reference.length)
        const end = match + reference.length
        const prompt = draft.startsWith(suffix, end) ? end + suffix.length : end
        const lineEnd = draft.indexOf('\n', prompt)
        editor.focus(lineEnd === -1 ? draft.length : lineEnd)
      }
      return
    }
    setDraftState(current => {
      const currentDraft =
        current.scopeKey === scopeKey && current.sourceValue === value ? current.draft : value
      const nextDraft = currentDraft ? `${currentDraft}\n${insertion.text}` : insertion.text
      draftRef.current = nextDraft
      return {
        scopeKey,
        sourceValue: value,
        draft: nextDraft,
      }
    })
  }, [draft, insertion, scopeKey, value])
  const setDraft = useCallback(
    (nextDraft: string) => {
      draftRef.current = nextDraft
      setDraftState({ scopeKey, sourceValue: value, draft: nextDraft })
      onChange(nextDraft)
    },
    [onChange, scopeKey, value]
  )

  const handleSubmit = useCallback(
    (valueOverride?: string, options?: ChatSubmitOptions) => {
      const submittedDraft = valueOverride ?? draft
      if (options === undefined) {
        void onSubmit(submittedDraft)
      } else {
        void onSubmit(submittedDraft, options)
      }
      if (submittedDraft.trim()) {
        draftRef.current = ''
        setDraftState({ scopeKey, sourceValue: '', draft: '' })
      }
    },
    [draft, onSubmit, scopeKey]
  )

  return <ChatInput {...props} composerEditorRef={editorRef} value={draft} onChange={setDraft} onSubmit={handleSubmit} />
})
