import { useSyncExternalStore } from 'react'
import {
  ACTIVE_KEYBINDINGS_CHANGED_EVENT,
  getActiveKeybinding,
  getActiveKeybindings,
} from '@/lib/keybindings'

function subscribe(listener: () => void) {
  window.addEventListener(ACTIVE_KEYBINDINGS_CHANGED_EVENT, listener)
  return () => window.removeEventListener(ACTIVE_KEYBINDINGS_CHANGED_EVENT, listener)
}

export function useConfiguredKeybindings() {
  return useSyncExternalStore(subscribe, getActiveKeybindings, getActiveKeybindings)
}

export function useConfiguredKeybinding(command: string): string | null {
  const read = () => getActiveKeybinding(command)
  return useSyncExternalStore(subscribe, read, read)
}
