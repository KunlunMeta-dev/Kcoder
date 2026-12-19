import { createContext } from 'react'

/** A new conversation can have a draft before workspace discovery finishes. */
export const DesktopImagePasteDraft = createContext<{
  scope: string
  identity: string
  begin: () => void
  end: () => void
} | null>(null)
