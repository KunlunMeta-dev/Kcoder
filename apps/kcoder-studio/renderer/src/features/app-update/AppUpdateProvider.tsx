import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { TransientNotice } from '@/components/common/TransientNotice'
import { useTranslation } from '@/hooks/useTranslation'
import { desktopHost } from '@/kcoder/desktopHost'
import type { StudioUpdateDownloadProgress, StudioUpdateInfo } from '@/lib/app-updater'
import {
  APP_UPDATE_AUTO_CHECK_MIN_AGE_MS,
  APP_UPDATE_INITIAL_CHECK_DELAY_MS,
  APP_UPDATE_LAST_AUTO_CHECK_KEY,
  APP_UPDATE_SIMULATE_EVENT,
  APP_UPDATE_TIMER_INTERVAL_MS,
  AppUpdateContext,
  type AppUpdateContextValue,
  type AppUpdateStatus,
} from './app-update-context'

const SIMULATED_UPDATE_VERSION = 'debug-simulation'
const SIMULATED_DOWNLOAD_TOTAL_BYTES = 10_000_000
const SIMULATED_DOWNLOAD_STEP_BYTES = 1_000_000
const SIMULATED_DOWNLOAD_INTERVAL_MS = 250

const LEGACY_APP_UPDATE_LAST_AUTO_CHECK_KEY = 'wework:lastAutoUpdateCheckAt'

function readLastAutoCheckAt(): number {
  const raw =
    window.localStorage.getItem(APP_UPDATE_LAST_AUTO_CHECK_KEY) ??
    window.localStorage.getItem(LEGACY_APP_UPDATE_LAST_AUTO_CHECK_KEY)
  const value = Number(raw)
  return Number.isFinite(value) ? value : 0
}

interface UpdateCheck {
  silent: boolean
  promise: Promise<StudioUpdateInfo | null>
}

interface UpdateInstall {
  unsubscribe?: () => void
  downloading: boolean
}

export function AppUpdateProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation('common')
  const bridge = desktopHost()?.appUpdate
  const supported = Boolean(bridge)
  const [availableUpdate, setAvailableUpdate] = useState<StudioUpdateInfo | null>(null)
  const [status, setStatus] = useState<AppUpdateStatus>('idle')
  const [downloadProgress, setDownloadProgress] = useState<StudioUpdateDownloadProgress | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [checkDetails,setCheckDetails]=useState('')
  const [errorStage, setErrorStage] = useState<'check' | 'install' | null>(null)
  const [notice, setNotice] = useState<'scheduled' | 'failed' | null>(null)
  const activeBridge = useRef<typeof bridge>(undefined)
  const latestUpdate = useRef<StudioUpdateInfo | null>(null)
  const checkInFlight = useRef<UpdateCheck | null>(null)
  const installInFlight = useRef<UpdateInstall | null>(null)
  const handoffScheduled = useRef(false)
  const simulationTimer = useRef<number | null>(null)

  const ownsBridge = useCallback(
    () => Boolean(bridge) && activeBridge.current === bridge && desktopHost()?.appUpdate === bridge,
    [bridge]
  )

  const publishUpdate = useCallback((update: StudioUpdateInfo | null) => {
    latestUpdate.current = update
    setAvailableUpdate(update)
  }, [])

  const clearSimulationTimer = useCallback(() => {
    if (simulationTimer.current === null) return
    window.clearInterval(simulationTimer.current)
    simulationTimer.current = null
  }, [])

  const runCheck = useCallback(
    (silent: boolean): Promise<StudioUpdateInfo | null> => {
      if (!bridge || !ownsBridge() || handoffScheduled.current ||
          installInFlight.current || simulationTimer.current !== null) {
        return Promise.resolve(null)
      }

      const pending = checkInFlight.current
      if (!silent && (!pending || pending.silent)) {
        setStatus('checking')
        setMessage(null)
        setErrorStage(null)
      }
      if (pending) {
        pending.silent = pending.silent && silent
        return pending.promise
      }

      const request: UpdateCheck = {
        silent,
        promise: Promise.resolve().then(async () => {
          const ownsCheck = () => checkInFlight.current === request && ownsBridge()
          try {
            if (!ownsCheck()) return null
            const update = await bridge.check()
            if (!ownsCheck()) return null

            try { window.localStorage.setItem('kcoder-studio:last-update-success',String(Date.now())) } catch { /* Storage is optional. */ }
            const hadUpdate = latestUpdate.current !== null
            publishUpdate(update)
            if (update || !request.silent || hadUpdate) {
              setStatus(update ? 'available' : request.silent ? 'idle' : 'upToDate')
              setMessage(!update && !request.silent ? 'upToDate' : null)
              setErrorStage(null)
            }
            return update
          } catch (failure) {
            if (ownsCheck() && !request.silent) {
              const detail=String(failure)
              const category=/rate.limit/i.test(detail)?'updateRate':/could not be verified|invalid_release/i.test(detail)?'updateInvalid':
                /connect|timed out|timeout|network/i.test(detail)?'updateNetwork':/unavailable/i.test(detail)?'updateUnavailable':''
              setCheckDetails(category)
              publishUpdate(null)
              setStatus('error')
              setErrorStage('check')
            }
            return null
          } finally {
            if (checkInFlight.current === request) checkInFlight.current = null
          }
        }),
      }
      checkInFlight.current = request
      return request.promise
    },
    [bridge, ownsBridge, publishUpdate]
  )

  const checkNow = useCallback(() => runCheck(false), [runCheck])

  const installUpdate = useCallback(async () => {
    if (!bridge || !availableUpdate || installInFlight.current) return
    const version = availableUpdate.version
    const pendingCheck = checkInFlight.current
    if (pendingCheck && (await pendingCheck.promise)?.version !== version) return

    if (!ownsBridge() || latestUpdate.current?.version !== version || checkInFlight.current ||
        installInFlight.current || simulationTimer.current !== null) {
      return
    }

    const request: UpdateInstall = { downloading: true }
    installInFlight.current = request
    const ownsInstall = () => installInFlight.current === request && ownsBridge()
    setStatus('installing')
    setDownloadProgress({ downloadedBytes: 0, totalBytes: null })
    setMessage(null)
    setErrorStage(null)
    setNotice(null)

    try {
      request.unsubscribe = bridge.onProgress(progress => {
        if (ownsInstall() && request.downloading) setDownloadProgress(progress)
      })
      const receipt = await bridge.install(version)
      if (!ownsInstall()) return
      if (receipt?.status === 'cancelled') {
        setStatus('available')
        return
      }
      if (receipt?.status !== 'scheduled') throw new Error('Missing installer handoff receipt')

      handoffScheduled.current = true
      publishUpdate(null)
      setStatus('installerScheduled')
      setNotice('scheduled')
    } catch {
      if (!ownsInstall()) return
      request.downloading = false
      setDownloadProgress(null)
      setErrorStage('install')
      setNotice('failed')
      setStatus('checking')
      // A failed attempt may have consumed or invalidated the native candidate.
      let refreshedUpdate: StudioUpdateInfo | null = null
      try {
        refreshedUpdate = await bridge.check()
      } catch {
        // The original install failure remains the user-visible outcome.
      }
      if (ownsInstall()) {
        publishUpdate(refreshedUpdate)
        setStatus(refreshedUpdate ? 'available' : 'error')
      }
    } finally {
      if (ownsInstall()) setDownloadProgress(null)
      if (installInFlight.current === request) installInFlight.current = null
      request.unsubscribe?.()
    }
  }, [availableUpdate, bridge, ownsBridge, publishUpdate])

  const dismissError = useCallback(() => {
    setErrorStage(null)
    setStatus(value => (value === 'error' ? 'idle' : value))
  }, [])

  const clearNotice = useCallback(() => setNotice(null), [])

  const simulateUpdate = useCallback(() => {
    if (!ownsBridge() || handoffScheduled.current || checkInFlight.current || installInFlight.current) return
    clearSimulationTimer()
    publishUpdate({
      currentVersion: __KCODER_STUDIO_APP_VERSION__,
      version: SIMULATED_UPDATE_VERSION,
    })
    setStatus('installing')
    setDownloadProgress({ downloadedBytes: 0, totalBytes: SIMULATED_DOWNLOAD_TOTAL_BYTES })
    setMessage(null)
    setErrorStage(null)

    let downloadedBytes = 0
    simulationTimer.current = window.setInterval(() => {
      downloadedBytes = Math.min(
        downloadedBytes + SIMULATED_DOWNLOAD_STEP_BYTES,
        SIMULATED_DOWNLOAD_TOTAL_BYTES
      )
      setDownloadProgress({ downloadedBytes, totalBytes: SIMULATED_DOWNLOAD_TOTAL_BYTES })

      if (downloadedBytes === SIMULATED_DOWNLOAD_TOTAL_BYTES) {
        clearSimulationTimer()
        publishUpdate(null)
        setDownloadProgress(null)
        setStatus('upToDate')
        setMessage('upToDate')
      }
    }, SIMULATED_DOWNLOAD_INTERVAL_MS)
  }, [clearSimulationTimer, ownsBridge, publishUpdate])

  useEffect(() => {
    window.addEventListener(APP_UPDATE_SIMULATE_EVENT, simulateUpdate)
    return () => window.removeEventListener(APP_UPDATE_SIMULATE_EVENT, simulateUpdate)
  }, [simulateUpdate])

  useEffect(() => {
    activeBridge.current = bridge
    return () => {
      activeBridge.current = undefined
      latestUpdate.current = null
      handoffScheduled.current = false
      clearSimulationTimer()
      checkInFlight.current = null
      const request = installInFlight.current
      installInFlight.current = null
      if (request) {
        request.unsubscribe?.()
        request.unsubscribe = undefined
      }
    }
  }, [bridge, clearSimulationTimer])

  useEffect(() => {
    if (!bridge) return

    const maybeAutoCheck = () => {
      const now = Date.now()
      if (now - readLastAutoCheckAt() < APP_UPDATE_AUTO_CHECK_MIN_AGE_MS ||
          !ownsBridge() || handoffScheduled.current || installInFlight.current ||
          simulationTimer.current !== null) return
      window.localStorage.setItem(APP_UPDATE_LAST_AUTO_CHECK_KEY, String(now))
      void runCheck(true)
    }

    const initialTimer = window.setTimeout(maybeAutoCheck, APP_UPDATE_INITIAL_CHECK_DELAY_MS)
    const intervalTimer = window.setInterval(maybeAutoCheck, APP_UPDATE_TIMER_INTERVAL_MS)

    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(intervalTimer)
    }
  }, [bridge, ownsBridge, runCheck])

  let lastSuccess = 0
  if (errorStage === 'check') {
    try { lastSuccess = Number(window.localStorage.getItem('kcoder-studio:last-update-success')) } catch { /* Storage is optional. */ }
  }
  const installError = t('workbench.app_update_install_failed')
  const error = errorStage === 'check'
    ? [t('workbench.app_update_check_failed'), checkDetails && t(`workbench.${checkDetails}`),
      lastSuccess>0 && t('workbench.updateLast',{time:new Date(lastSuccess).toLocaleString()})].filter(Boolean).join(' ')
    : errorStage === 'install' ? installError : null
  const value = useMemo<AppUpdateContextValue>(
    () => ({
      supported,
      dismissError,
      availableUpdate,
      status,
      downloadProgress,
      message,
      error,
      checkNow,
      installUpdate,
    }),
    [availableUpdate, checkNow, dismissError, downloadProgress, error, installUpdate, message, status, supported]
  )

  return (
    <AppUpdateContext.Provider value={value}>
      {children}
      <TransientNotice
        message={notice === 'scheduled' ? t('workbench.app_update_installer_scheduled') : notice === 'failed' ? installError : null}
        tone={notice === 'failed' ? 'error' : 'success'}
        onClear={clearNotice}
      />
    </AppUpdateContext.Provider>
  )
}
