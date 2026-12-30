import { useEffect, useRef, type RefObject } from 'react'

export const PROJECT_COMPOSER_INPUT_MAX_HEIGHT = 134
export const PROJECT_COMPOSER_INPUT_CLASS = 'max-h-[134px] min-h-[58px] w-full resize-none overflow-y-auto bg-transparent px-0 pb-0 pt-1 text-chat text-text-primary outline-none placeholder:text-text-muted/55'

export function useAutoResizeTextarea(value: string, maxHeight: number, ref?: RefObject<HTMLElement | null>) {
  const localRef = useRef<HTMLElement>(null)
  const textareaRef = ref ?? localRef

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return

    if (textarea.tagName !== 'TEXTAREA') {
      textarea.style.height = ''
      textarea.style.maxHeight = `${maxHeight}px`
      return
    }

    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`
  }, [maxHeight, textareaRef, value])

  return textareaRef
}
