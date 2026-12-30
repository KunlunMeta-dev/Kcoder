import { useEffect, useRef, useState, type RefObject } from 'react'
import type { SettingsKey } from './settingsNavigation'

function locateField(root: HTMLElement, label: string): boolean {
  const candidates = root.querySelectorAll<HTMLElement>(
    '[data-settings-label], section[aria-label], label[for], [role="switch"][aria-label], select[aria-label]'
  )
  const row = Array.from(candidates).find(element => {
    if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    if (element instanceof HTMLLabelElement) return element.textContent?.trim() === label
    return (element.dataset.settingsLabel ?? element.getAttribute('aria-label')) === label
  })
  if (!row) return false
  row.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  const focusTarget = row instanceof HTMLLabelElement
    ? row.control
    : row.matches('button, select, [tabindex]')
      ? row
      : row.querySelector<HTMLElement>('input, button, select, textarea')
  focusTarget?.focus({ preventScroll: true })
  return true
}

/** Wait for the selected page to mount and its initial scroll reset to complete. */
export function useSettingsFieldFocus(
  active: SettingsKey | undefined,
  surface: RefObject<HTMLElement | null>
) {
  const pending = useRef<{ key: SettingsKey; label: string } | null>(null)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    const request = pending.current
    if (!request || request.key !== active) return
    let observer: MutationObserver | undefined
    let timeout: number | undefined
    const stop = () => {
      observer?.disconnect()
      window.clearTimeout(timeout)
      document.removeEventListener('pointerdown', stop, true)
      document.removeEventListener('keydown', stop, true)
      document.removeEventListener('wheel', stop, true)
    }
    const frame = requestAnimationFrame(() => {
      if (pending.current !== request) return
      pending.current = null
      const root = surface.current
      if (!root || locateField(root, request.label)) return

      // Some controls only mount once the target returns its settings.
      // Observe this surface briefly and never steal focus after another interaction.
      observer = new MutationObserver(() => {
        if (surface.current !== root || pending.current || locateField(root, request.label)) stop()
      })
      observer.observe(root, { childList: true, subtree: true })
      timeout = window.setTimeout(stop, 5000)
      document.addEventListener('pointerdown', stop, true)
      document.addEventListener('keydown', stop, true)
      document.addEventListener('wheel', stop, { capture: true, passive: true })
    })
    return () => {
      cancelAnimationFrame(frame)
      stop()
    }
  }, [active, revision, surface])
  return (key: SettingsKey, label?: string) => {
    pending.current = label ? { key, label } : null
    if (label) refresh(value => value + 1)
  }
}
