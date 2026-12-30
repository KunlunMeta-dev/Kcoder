import { createContext, useContext } from 'react'
import type { StudioUpdateDownloadProgress, StudioUpdateInfo } from '@/lib/app-updater'

export const APP_UPDATE_LAST_AUTO_CHECK_KEY = 'kcoder:lastAutoUpdateCheckAt'
export const APP_UPDATE_INITIAL_CHECK_DELAY_MS = 5_000
export const APP_UPDATE_TIMER_INTERVAL_MS = 60 * 60 * 1000
export const APP_UPDATE_AUTO_CHECK_MIN_AGE_MS = 24 * 60 * 60 * 1000
export const APP_UPDATE_SIMULATE_EVENT = 'kcoder:simulate-app-update'

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'upToDate'
  | 'installing'
  | 'installerScheduled'
  | 'error'

export interface AppUpdateContextValue {
  supported?: boolean
  dismissError?: () => void
  availableUpdate: StudioUpdateInfo | null
  status: AppUpdateStatus
  downloadProgress: StudioUpdateDownloadProgress | null
  message: string | null
  error: string | null
  checkNow: () => Promise<StudioUpdateInfo | null>
  installUpdate: () => Promise<void>
}

export const AppUpdateContext = createContext<AppUpdateContextValue | null>(null)

export function useAppUpdate() {
  const context = useContext(AppUpdateContext)
  if (!context) {
    throw new Error('useAppUpdate must be used within AppUpdateProvider')
  }
  return context
}

export function useOptionalAppUpdate() {
  return useContext(AppUpdateContext)
}
