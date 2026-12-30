import { useEffect, type RefObject } from 'react'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'

/** Claim Escape for the open menu before the workbench can stop a running task. */
export function useComposerMenuEscape(
  open: boolean,
  dismiss: () => void,
  trigger: RefObject<HTMLButtonElement | null>
) {
  const active = useRetainedPageActive()
  useEffect(() => {
    if (!open || !active) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      const button = trigger.current
      if (!button?.isConnected || button.closest('[inert]')) return
      const modal = event.target instanceof Element && event.target.closest('[aria-modal="true"]')
      if (modal && !modal.contains(button)) return
      event.preventDefault()
      event.stopPropagation()
      dismiss()
      button.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [active, open, dismiss, trigger])
}
