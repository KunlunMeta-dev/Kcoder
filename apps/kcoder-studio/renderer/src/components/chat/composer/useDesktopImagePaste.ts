import { useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { imageSourceLimitError } from '@/lib/imageValidation'
import { desktopHost } from '@/kcoder/desktopHost'
import { DesktopImagePasteDraft } from '@/lib/desktopImagePasteDraft'
import { createRandomUuid } from '@/lib/random-id'
import { MAX_SOURCE_IMAGE_BYTES } from '../../../../../shared/attachmentImagePolicy'

export function useDesktopImagePaste(
  ref: RefObject<HTMLElement | null>,
  inputScope: string | undefined,
  workspaceScope: string,
  taskId: string | null | undefined,
  onPasteFiles: ((files: File[]) => void) | undefined,
  reportError: (message: string) => void
) {
  const draft = useContext(DesktopImagePasteDraft)
  // A sole workspace can appear as a suggestion during discovery. Bind new
  // chats to the actual attachment draft, not to that transient suggestion.
  const blank = draft && !taskId && (inputScope === draft.scope || inputScope === JSON.stringify(draft.scope))
    ? draft : null
  const scope = blank?.identity ?? workspaceScope
  const receive = useRef(onPasteFiles)
  const active = useRef<HTMLElement | null>(null)
  const enabled = Boolean(onPasteFiles)
  useLayoutEffect(() => {
    receive.current = onPasteFiles
  }, [onPasteFiles])

  // Revoke the old editor before a retained page or draft changes ownership.
  useLayoutEffect(() => {
    return () => {
      if (active.current) delete active.current.dataset.kcoderImagePaste
      active.current = null
    }
  }, [ref, scope, taskId, enabled])

  // ProseMirror attaches the editor in its mount effect.
  useEffect(() => {
    const editor = ref.current
    if (!enabled || !editor || !desktopHost()?.capabilities?.windowsImagePaste) return
    const owner = createRandomUuid()
    active.current = editor
    editor.dataset.kcoderImagePaste = owner
    const accept = (event: Event) => {
      if (event.target !== editor || editor.dataset.kcoderImagePaste !== owner) return
      const file = (event as CustomEvent<unknown>).detail
      if (file instanceof File && file.type === 'image/png' && file.size > 0 && file.size <= MAX_SOURCE_IMAGE_BYTES) {
        receive.current?.([file])
      }
    }
    const tooLarge = (event: Event) => {
      if (event.target !== editor || editor.dataset.kcoderImagePaste !== owner) return
      const { size, width, height } = (event as CustomEvent).detail ?? {}
      if (![size, width, height].every(n => Number.isSafeInteger(n) && n > 0)) return
      const message = imageSourceLimitError(size, width, height)
      if (message) reportError(message)
    }
    let pending = 0
    const begin = () => { if (pending++ === 0) blank?.begin() }
    const end = () => { if (pending && --pending === 0) blank?.end() }
    if (blank) {
      editor.addEventListener('kcoder:paste-image-start', begin)
      editor.addEventListener('kcoder:paste-image-end', end)
    }
    editor.addEventListener('kcoder:paste-image-too-large', tooLarge)
    editor.addEventListener('kcoder:paste-image', accept)
    return () => {
      editor.removeEventListener('kcoder:paste-image-start', begin)
      editor.removeEventListener('kcoder:paste-image-end', end)
      if (pending) blank?.end()
      editor.removeEventListener('kcoder:paste-image-too-large', tooLarge)
      editor.removeEventListener('kcoder:paste-image', accept)
      if (editor.dataset.kcoderImagePaste === owner) delete editor.dataset.kcoderImagePaste
    }
  }, [ref, scope, taskId, enabled, blank, reportError])
}
