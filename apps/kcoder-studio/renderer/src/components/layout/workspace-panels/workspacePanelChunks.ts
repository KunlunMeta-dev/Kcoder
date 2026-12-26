import { lazy } from 'react'

// Keep the console, browser and file viewers outside the workbench entry graph.
export const loadWorkspaceBrowserPanel = () =>
  import('./WorkspaceBrowserPanel').then(module => ({ default: module.WorkspaceBrowserPanel }))
export const LazyWorkspaceBrowserPanel = lazy(loadWorkspaceBrowserPanel)
export const LazyEmbeddedLocalTerminal = lazy(() =>
  import('./EmbeddedLocalTerminal').then(module => ({ default: module.EmbeddedLocalTerminal }))
)
export const LazyRemoteTerminal = lazy(() =>
  import('./RemoteTerminal').then(module => ({ default: module.RemoteTerminal }))
)
export const LazySshTerminalPane = lazy(() =>
  import('@/kcoder/SshTerminalPane').then(module => ({ default: module.SshTerminalPane }))
)
export const LazyFileWorkspacePanel = lazy(() =>
  import('./FileWorkspacePanel').then(module => ({ default: module.FileWorkspacePanel }))
)
export const LazyFileChangesReviewPanel = lazy(() =>
  import('@/components/chat/FileChangesReviewPanel').then(module => ({ default: module.FileChangesReviewPanel }))
)
