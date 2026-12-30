import type {
  DesktopDownloadRequest,
  DesktopDownloadResult,
} from '../../../desktop/download-contract'
import type { LocalModelsBridge } from '../../../desktop/local-models/contract'
import type { StorageLocationsBridge } from './storageLocations'
import type { StudioAppUpdateBridge } from '@/lib/app-updater'
import { navigateTo } from '@/lib/navigation'

export type DesktopGroupAttention = 'confirm' | 'resolve' | 'finalize'

export type GroupWorkspaceTrustResult = 'busy' | 'ready' | 'cancelled' | 'never' | 'unsupported'

export interface DesktopFileOpenRequest {
  id: string
  deliveryId: string
  path: string
  localTargetIds: string[]
  localPreview?: true
  error?: 'invalid_path' | 'unsupported_type' | 'owner_changed'
}

export interface DesktopFileOpenBinding {
  serverId: string
  workspaceRoot: string
  rootIdentity: string
}

export type DesktopFileOpenStatus = 'opened' | 'rejected' | 'cancelled'

interface DesktopHtmlPreviewBridge {
  getCapabilities(): Promise<{ isolatedHtml: boolean }>
  authorize(request: { previewId: string }): Promise<{ previewId: string; leaseId: string; processSeparated: boolean }>
  heartbeat(request: { previewId: string; leaseId: string; ready: boolean; domNodes: number; canvasPixels: number }): Promise<{ revoked: boolean }>
  revoke(request: { leaseId: string }): Promise<unknown>
  onRevoked(callback: (lease: { previewId: string; leaseId: string }) => void): () => void
}

export interface WorkspaceBrowserState {
  id: string
  selected: string | null
  command?: 'cleared' | 'address' | 'new' | 'find' | 'endFind' | 'saving' | 'saved' | 'cancelled' | 'downloadFailed' | 'printFailed' | 'limit'
  tabs: Array<{
    id: string
    title: string
    url: string
    loading: boolean
    failed: boolean
    back: boolean
    forward: boolean
    zoom?: number
    match?: { active: number; count: number }
  }>
}

export interface WorkspaceBrowserBridge {
  command(request: { id: string } & (
    | { action: 'bounds'; x: number; y: number; width: number; height: number }
    | { action: 'hide' | 'dispose' | 'clear' }
    | { action: 'document'; html: string }
    | { action: 'open'; url: string }
    | { action: 'navigate'; url: string; tab: string }
    | { action: 'find'; tab: string; query: string; direction?: 'next' | 'previous' }
    | { action: 'back' | 'forward' | 'reload' | 'stop' | 'select' | 'close' | 'endFind' | 'resetZoom'; tab: string }
  )): Promise<void>
  subscribe(callback: (state: WorkspaceBrowserState) => void): () => void
}

interface DesktopHost {
  workspaceBrowser?: WorkspaceBrowserBridge
  appUpdate?: StudioAppUpdateBridge
  takeFileOpenRequests?(): Promise<DesktopFileOpenRequest[]>
  readLocalHtmlMedia?(input: { id: string; deliveryId: string; source: string }): Promise<Uint8Array<ArrayBuffer>>
  readLocalFileOpen?(identity: { id: string; deliveryId: string }): Promise<{
    bytes: Uint8Array<ArrayBuffer>
    editable: boolean
  }>
  saveLocalFileOpen?(options: { id: string; deliveryId: string; content: string }): Promise<void>
  releaseLocalFileOpen?(identity: { id: string; deliveryId: string }): Promise<void>
  bindFileOpenRequest?(options: { id: string; deliveryId: string } & DesktopFileOpenBinding): Promise<boolean>
  acknowledgeFileOpen?(options: {
    id: string
    deliveryId: string
    status: DesktopFileOpenStatus
  } & Partial<DesktopFileOpenBinding>): Promise<{ status: DesktopFileOpenStatus }>
  onFileOpen?(callback: () => void): () => void

  confirmGroupWorkspaceTrust?(options: {
    serverId: string
    path: string
    language: string
  }): Promise<GroupWorkspaceTrustResult>
  takeWorkspaceOpenRequests?(): Promise<Array<{ id: string; serverId?: string; path?: string; label?: string; error?: string }>>
  acknowledgeWorkspaceOpen?(id: string): Promise<void>
  onWorkspaceOpen?(callback: () => void): () => void
  readFeedbackDiagnostics?(options: { runtimeLogs: boolean; systemInfo: boolean }): Promise<{
    runtimeLogs: string | null; systemInfo: Record<string, unknown> | null
  }>
  captureFeedbackScreenshot?(): Promise<string>
  microphone?: { remembered(): Promise<boolean>; forget(): Promise<boolean> }
  download?(params: DesktopDownloadRequest): Promise<DesktopDownloadResult>
  notifyGroupAttention?(kind: DesktopGroupAttention, language: string): Promise<boolean>
  capabilities?: { completionBadge?: boolean; windowsImagePaste?: boolean }
  pickWorkspacePaths?(options: {
    serverId: string
    initialDirectory: string | null
    multiple: boolean
  }): Promise<string[]>
  storageLocations?: StorageLocationsBridge
  htmlPreview?: DesktopHtmlPreviewBridge
  /** Exposed only on full local desktop windows; see `kcoder/localModels.ts`. */
  localModels?: LocalModelsBridge
  setPreferences(preferences: { closeToTrayEnabled: boolean; language: string }): Promise<unknown>
  setTrayState(state: {
    language: string
    activeTaskIds: string[] | null
    unreadCount?: number
  }): Promise<unknown>
  setTaskActivity(count: number | null): Promise<void>
  getTrayCapabilities?(): Promise<{ available: boolean }>
  hideToTray(): Promise<void>
  windowAction(action: string): Promise<unknown>
  onSettings(callback: () => void): () => void
  onMenuCommand?(
    callback: (command: 'new-chat' | 'new-temporary-chat' | 'open-folder' | 'logout') => void
  ): () => void
}

export function desktopHost(): DesktopHost | undefined {
  return (window as Window & { kcoderDesktopHost?: DesktopHost }).kcoderDesktopHost
}

export type DesktopTrayAvailability = 'available' | 'unavailable' | 'unknown'

// Read this window's live native owner; a UI projection never authorizes hide.
export async function readDesktopTrayAvailability(host = desktopHost()): Promise<DesktopTrayAvailability> {
  if (!host?.getTrayCapabilities) return 'unknown'
  try {
    const result = await host.getTrayCapabilities()
    if (desktopHost() !== host || !result || typeof result.available !== 'boolean') return 'unknown'
    return result.available ? 'available' : 'unavailable'
  } catch {
    return 'unknown'
  }
}

export async function hideDesktopWindowToTray(): Promise<void> {
  const host = desktopHost()
  const availability = await readDesktopTrayAvailability(host)
  if (!host || desktopHost() !== host || availability !== 'available') {
    throw new Error(availability === 'unavailable' ? 'DESKTOP_TRAY_UNAVAILABLE' : 'DESKTOP_TRAY_CAPABILITY_UNKNOWN')
  }
  // A lost reply is unknown; never turn this rejection into close or quit.
  await host.hideToTray()
  if (desktopHost() !== host) throw new Error('DESKTOP_TRAY_OWNER_CHANGED')
}

function language(value: unknown): string {
  return typeof value === 'string' && value.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
}

export async function syncDesktopPreferences(preferences: Record<string, unknown>) {
  await desktopHost()?.setPreferences({
    closeToTrayEnabled: preferences.closeToTrayEnabled === true,
    language: language(preferences.language),
  })
  return preferences
}

export async function syncDesktopTrayState(state: Record<string, unknown>) {
  const host = desktopHost()
  if (!host) return null
  return host.setTrayState({
    language: language(state.language),
    activeTaskIds: Array.isArray(state.activeTaskIds) ? state.activeTaskIds : null,
    ...(host.capabilities?.completionBadge === true
      ? {
          unreadCount:
            typeof state.unreadCount === 'number' &&
            Number.isInteger(state.unreadCount) &&
            state.unreadCount >= 0
              ? Math.min(state.unreadCount, 10000)
              : 0,
        }
      : {}),
  })
}

export function installDesktopHostNavigation(): () => void {
  return desktopHost()?.onSettings(() => navigateTo('/settings')) ?? (() => {})
}
