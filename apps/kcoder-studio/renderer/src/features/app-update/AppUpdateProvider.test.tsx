import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import '@/i18n'
import type { StudioAppUpdateBridge, StudioUpdateInfo } from '@/lib/app-updater'
import {
  APP_UPDATE_AUTO_CHECK_MIN_AGE_MS,
  APP_UPDATE_INITIAL_CHECK_DELAY_MS,
  APP_UPDATE_LAST_AUTO_CHECK_KEY,
  APP_UPDATE_SIMULATE_EVENT,
  APP_UPDATE_TIMER_INTERVAL_MS,
  useAppUpdate,
  type AppUpdateContextValue,
} from './app-update-context'
import { AppUpdateProvider } from './AppUpdateProvider'

const update = { currentVersion: '2.0.66', version: '2.0.67' }
const scheduled = { status: 'scheduled' } as const
const check = vi.fn<StudioAppUpdateBridge['check']>()
const install = vi.fn<StudioAppUpdateBridge['install']>()
const onProgress = vi.fn<StudioAppUpdateBridge['onProgress']>()
const unsubscribe = vi.fn()

function mountProvider() {
  let context: AppUpdateContextValue
  function Probe() {
    context = useAppUpdate()
    return null
  }
  const view = render(<AppUpdateProvider><Probe /></AppUpdateProvider>)
  return { view, state: () => context }
}

describe('AppUpdateProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'))
    localStorage.clear()
    check.mockReset().mockResolvedValue(null)
    install.mockReset().mockResolvedValue(scheduled)
    onProgress.mockReset().mockReturnValue(unsubscribe)
    unsubscribe.mockClear()
    vi.stubGlobal('kcoderDesktopHost', { appUpdate: { check, install, onProgress } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  test('checks after startup, without downloading an available update', async () => {
    check.mockResolvedValue(update)
    const { state } = mountProvider()

    await act(() => vi.advanceTimersByTimeAsync(APP_UPDATE_INITIAL_CHECK_DELAY_MS))

    expect(check).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(APP_UPDATE_LAST_AUTO_CHECK_KEY)).toBe(String(Date.now()))
    expect(state().status).toBe('available')
    expect(state().availableUpdate).toEqual(update)
    expect(install).not.toHaveBeenCalled()
    expect(onProgress).not.toHaveBeenCalled()
  })

  test('does not invoke updates or simulate download on a Gateway host without the bridge', async () => {
    vi.stubGlobal('kcoderDesktopHost', {})
    const { state } = mountProvider()

    await act(async () => {
      window.dispatchEvent(new Event(APP_UPDATE_SIMULATE_EVENT))
      await vi.advanceTimersByTimeAsync(APP_UPDATE_INITIAL_CHECK_DELAY_MS)
      await state().checkNow()
      await state().installUpdate()
    })

    expect(state().supported).toBe(false)
    expect(state().status).toBe('idle')
    expect(state().downloadProgress).toBeNull()
    expect(check).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
  })

  test('coalesces a manual check with a scheduled check and reports that no update is available', async () => {
    const result = Promise.withResolvers<StudioUpdateInfo | null>()
    check.mockReturnValue(result.promise)
    const { state } = mountProvider()
    await act(() => vi.advanceTimersByTimeAsync(APP_UPDATE_INITIAL_CHECK_DELAY_MS))

    act(() => {
      void state().checkNow()
      void state().checkNow()
    })
    expect(state().status).toBe('checking')
    expect(check).toHaveBeenCalledTimes(1)

    await act(async () => result.resolve(null))
    expect(state().status).toBe('upToDate')
  })

  test('only checks once the legacy auto-check timestamp is at least 24 hours old', async () => {
    const lastCheckAt = Date.now()
    localStorage.setItem('wework:lastAutoUpdateCheckAt', String(lastCheckAt))
    mountProvider()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(APP_UPDATE_INITIAL_CHECK_DELAY_MS + APP_UPDATE_TIMER_INTERVAL_MS)
    })
    expect(check).not.toHaveBeenCalled()

    vi.setSystemTime(new Date(lastCheckAt + APP_UPDATE_AUTO_CHECK_MIN_AGE_MS))
    await act(() => vi.advanceTimersByTimeAsync(APP_UPDATE_TIMER_INTERVAL_MS))

    expect(check).toHaveBeenCalledTimes(1)
    expect(Number(localStorage.getItem(APP_UPDATE_LAST_AUTO_CHECK_KEY))).toBeGreaterThanOrEqual(
      lastCheckAt + APP_UPDATE_AUTO_CHECK_MIN_AGE_MS
    )
  })

  test('scopes progress to one explicit install and reports the handoff before Studio closes', async () => {
    check.mockResolvedValue(update)
    const receipt = Promise.withResolvers<typeof scheduled>()
    install.mockReturnValue(receipt.promise)
    const { state } = mountProvider()
    await act(async () => { await state().checkNow() })
    const clickedInstall = state().installUpdate

    act(() => {
      void clickedInstall()
      void clickedInstall()
      void state().checkNow()
    })
    expect(install).toHaveBeenCalledExactlyOnceWith(update.version)
    expect(check).toHaveBeenCalledTimes(1)

    const progress = onProgress.mock.calls[0][0]
    act(() => progress({ downloadedBytes: 50, totalBytes: 100 }))
    expect(state().status).toBe('installing')
    expect(state().downloadProgress).toEqual({ downloadedBytes: 50, totalBytes: 100 })

    await act(async () => receipt.resolve(scheduled))
    expect(state().status).toBe('installerScheduled')
    expect(state().downloadProgress).toBeNull()
    expect(state().availableUpdate).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Studio 正在退出，随后将打开 Windows 安装向导')
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    act(() => progress({ downloadedBytes: 100, totalBytes: 100 }))
    await act(async () => {
      await clickedInstall()
      await state().checkNow()
    })
    expect(state().downloadProgress).toBeNull()
    expect(install).toHaveBeenCalledTimes(1)
    expect(check).toHaveBeenCalledTimes(1)
  })

  test('cancelling the native confirmation clears progress and keeps the update available', async () => {
    check.mockResolvedValue(update)
    install.mockResolvedValueOnce({ status: 'cancelled' })
    const { state } = mountProvider()
    await act(async () => { await state().checkNow() })
    await act(async () => { await state().installUpdate() })

    expect(state().status).toBe('available')
    expect(state().availableUpdate).toEqual(update)
    expect(state().downloadProgress).toBeNull()
    expect(state().error).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(check).toHaveBeenCalledTimes(1)
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    await act(async () => { await state().installUpdate() })
    expect(install).toHaveBeenCalledTimes(2)
    expect(state().status).toBe('installerScheduled')
  })

  test('does not install a replacement version from a click on the old available version', async () => {
    check.mockResolvedValueOnce(update)
    const { state } = mountProvider()
    await act(async () => { await state().checkNow() })

    const refreshed = Promise.withResolvers<StudioUpdateInfo | null>()
    check.mockReturnValueOnce(refreshed.promise)
    await act(() => vi.advanceTimersByTimeAsync(APP_UPDATE_INITIAL_CHECK_DELAY_MS))
    act(() => { void state().installUpdate() })
    await act(async () => refreshed.resolve({ ...update, version: '2.0.68' }))

    expect(install).not.toHaveBeenCalled()
    expect(state().availableUpdate?.version).toBe('2.0.68')
    await act(async () => { await state().installUpdate() })
    expect(install).toHaveBeenCalledExactlyOnceWith('2.0.68')
  })

  test('reports a localized check error that can be dismissed', async () => {
    check.mockRejectedValue(new Error('fixture-path-must-stay-private'))
    const { state } = mountProvider()
    await act(async () => { await state().checkNow() })

    expect(state().status).toBe('error')
    expect(state().error).toBe('检查更新失败')
    act(() => state().dismissError?.())
    expect(state().error).toBeNull()
    expect(state().status).toBe('idle')
  })

  test('refreshes after install failure and requires an explicit retry', async () => {
    check.mockResolvedValue(update)
    install.mockRejectedValueOnce(new Error('fixture-signature-path-must-stay-private'))
    const { state } = mountProvider()
    await act(async () => { await state().checkNow() })
    await act(async () => { await state().installUpdate() })

    expect(check).toHaveBeenCalledTimes(2)
    expect(install).toHaveBeenCalledTimes(1)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(state().status).toBe('available')
    expect(state().downloadProgress).toBeNull()
    expect(state().error).toBe('无法准备更新安装程序，请重试。')
    await act(async () => { await state().installUpdate() })
    expect(install).toHaveBeenCalledTimes(2)
    expect(state().status).toBe('installerScheduled')
  })

  test('unsubscribes an active install when the renderer unmounts', async () => {
    check.mockResolvedValue(update)
    const receipt = Promise.withResolvers<typeof scheduled>()
    install.mockReturnValue(receipt.promise)
    const { view, state } = mountProvider()
    await act(async () => { await state().checkNow() })
    const staleInstall = state().installUpdate
    act(() => { void staleInstall() })

    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    await act(async () => receipt.resolve(scheduled))
    await staleInstall()
    expect(install).toHaveBeenCalledTimes(1)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  test('simulates a developer update without starting a native installation', async () => {
    const { state } = mountProvider()
    act(() => window.dispatchEvent(new Event(APP_UPDATE_SIMULATE_EVENT)))
    expect(state().status).toBe('installing')
    expect(state().downloadProgress).toEqual({ downloadedBytes: 0, totalBytes: 10_000_000 })

    await act(() => vi.advanceTimersByTimeAsync(2_500))
    expect(state().availableUpdate).toBeNull()
    expect(state().downloadProgress).toBeNull()
    expect(state().status).toBe('upToDate')
    expect(install).not.toHaveBeenCalled()
  })
})
