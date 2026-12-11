import { createContext } from 'react'

export const WorkspaceHtmlPreviewContext = createContext<((title: string, html: string) => void) | null>(null)
