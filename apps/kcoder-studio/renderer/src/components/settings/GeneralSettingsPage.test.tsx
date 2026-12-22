import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AppPreferences } from '@/host/appPreferences'
import { GeneralSettingsPage } from './GeneralSettingsPage'

const defaultPreferences: AppPreferences = {
  closeToTrayEnabled: true,
  showMainWindowOnLaunch: true,
  preventSleepWhileTasksRunning: true,
  closeToTrayHintSeen: false,
  language: 'zh-CN',
  terminalContextInjectionEnabled: true,
  experimentalFeaturesEnabled: false,
  experienceImprovementEnabled: true,
  taskCompletionNotificationsEnabled: false,
  trayUnreadEnabled: true,
  trayRunningEnabled: true,
  trayUsageEnabled: true,
  browserExternalLinkTarget: 'system',
  browserLocalLinkTarget: 'studio',
  browserDownloadDirectory: null,
  browserAskBeforeDownload: false,
  appshotsPlaySound: true,
  conversationProcessDisplay: 'three-level-v1',
}

const getAppPreferencesMock = vi.hoisted(() => vi.fn())
const updateAppPreferencesMock = vi.hoisted(() => vi.fn())
const applyLanguagePreferenceMock = vi.hoisted(() => vi.fn())
const translateMock = vi.hoisted(() => (key: string, fallback?: string) => fallback ?? key)
const importExternalContentMock = vi.hoisted(() => vi.fn())
const isNativeGatewayHostMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/runtime-environment', () => ({
  isNativeGatewayHost: isNativeGatewayHostMock,
}))

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: translateMock,
  }),
}))

vi.mock('@/host/appPreferences', () => ({
  defaultAppPreferences: {
    closeToTrayEnabled: true,
    showMainWindowOnLaunch: true,
    preventSleepWhileTasksRunning: true,
    closeToTrayHintSeen: false,
    language: 'zh-CN',
    terminalContextInjectionEnabled: true,
    experimentalFeaturesEnabled: false,
    experienceImprovementEnabled: true,
    taskCompletionNotificationsEnabled: false,
    trayUnreadEnabled: true,
    trayRunningEnabled: true,
    trayUsageEnabled: true,
    browserExternalLinkTarget: 'system',
    browserLocalLinkTarget: 'studio',
    browserDownloadDirectory: null,
    browserAskBeforeDownload: false,
    appshotsPlaySound: true,
    conversationProcessDisplay: 'three-level-v1',
  },
  getAppPreferences: getAppPreferencesMock,
  updateAppPreferences: updateAppPreferencesMock,
}))

vi.mock('@/i18n/languagePreference', () => ({
  applyLanguagePreference: applyLanguagePreferenceMock,
  languagePreferenceOptions: [
    {
      value: 'system',
      labelKey: 'general_settings_language_system',
      shortLabelKey: 'general_settings_language_system_short',
      descriptionKey: 'general_settings_language_system_description',
    },
    {
      value: 'zh-CN',
      labelKey: 'general_settings_language_zh_cn',
      shortLabelKey: 'general_settings_language_zh_cn_short',
      descriptionKey: 'general_settings_language_zh_cn_description',
    },
    {
      value: 'en',
      labelKey: 'general_settings_language_en',
      shortLabelKey: 'general_settings_language_en_short',
      descriptionKey: 'general_settings_language_en_description',
    },
  ],
}))

vi.mock('@/api/local/codexPlugins', () => ({
  createLocalCodexPluginApi: () => ({
    importExternalContent: importExternalContentMock,
  }),
}))

describe('GeneralSettingsPage', () => {
  afterEach(() => {
    delete (window as Window & { kcoderDesktopHost?: unknown }).kcoderDesktopHost
  })

  test('Electron exposes close-to-tray without exposing unrelated Gateway-only settings', async () => {
    isNativeGatewayHostMock.mockReturnValue(false)
    Object.assign(window, { kcoderDesktopHost: { getTrayCapabilities: async () => ({ available: true }) } })
    render(<GeneralSettingsPage />)
    const toggle = await screen.findByTestId('general-close-to-tray-toggle')
    expect(toggle).toBeInTheDocument()
    expect(
      screen.queryByTestId('general-prevent-sleep-while-tasks-running-toggle')
    ).not.toBeInTheDocument()
    await userEvent.click(toggle)
    expect(updateAppPreferencesMock).toHaveBeenCalledWith({ closeToTrayEnabled: false })
  })

  beforeEach(() => {
    localStorage.clear()
    isNativeGatewayHostMock.mockReset()
    isNativeGatewayHostMock.mockReturnValue(true)
    getAppPreferencesMock.mockReset()
    updateAppPreferencesMock.mockReset()
    applyLanguagePreferenceMock.mockReset()
    importExternalContentMock.mockReset()
    importExternalContentMock.mockResolvedValue({
      source: 'codex',
      sourcePath: '/Users/test/.codex',
      destinationPath: '/Users/test/.wegent-executor/codex',
      importedEntries: ['config.toml'],
    })
    getAppPreferencesMock.mockResolvedValue(defaultPreferences)
    updateAppPreferencesMock.mockImplementation(patch =>
      Promise.resolve({ ...defaultPreferences, ...patch })
    )
    applyLanguagePreferenceMock.mockResolvedValue('zh-CN')
  })

  test('renders language preference options', async () => {
    render(<GeneralSettingsPage />)

    expect(await screen.findByTestId('general-language-system-button')).toBeInTheDocument()
    expect(screen.getByTestId('general-language-zh-CN-button')).toBeInTheDocument()
    expect(screen.getByTestId('general-language-en-button')).toBeInTheDocument()
  })

  test('hides native-only controls in the HTTP renderer', async () => {
    isNativeGatewayHostMock.mockReturnValue(false)

    render(<GeneralSettingsPage />)

    expect(await screen.findByTestId('general-language-system-button')).toBeInTheDocument()
    expect(screen.getByTestId('general-experimental-features-toggle')).toBeInTheDocument()
    expect(
      screen.queryByTestId('general-show-main-window-on-launch-toggle')
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId('general-system-drag-toggle')).not.toBeInTheDocument()
    expect(screen.queryByTestId('general-external-content-import-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('general-close-to-tray-toggle')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('general-prevent-sleep-while-tasks-running-toggle')
    ).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('general-task-completion-notifications-toggle')
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId('general-tray-unread-toggle')).not.toBeInTheDocument()
  })

  test('saves and applies the selected language', async () => {
    render(<GeneralSettingsPage />)

    const englishButton = await screen.findByTestId('general-language-en-button')
    await waitFor(() => expect(englishButton).toBeEnabled())
    fireEvent.click(englishButton)

    await waitFor(() => {
      expect(updateAppPreferencesMock).toHaveBeenCalledWith({ language: 'en' })
    })
    expect(applyLanguagePreferenceMock).toHaveBeenCalledWith('en')
  })

  test('keeps experimental features off by default and persists enabling them', async () => {
    render(<GeneralSettingsPage />)

    const toggle = await screen.findByTestId('general-experimental-features-toggle')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).toHaveAttribute('aria-checked', 'false')

    await userEvent.click(toggle)

    await waitFor(() => {
      expect(updateAppPreferencesMock).toHaveBeenCalledWith({ experimentalFeaturesEnabled: true })
    })
  })

  test('enables the experience improvement program by default and saves opting out', async () => {
    render(<GeneralSettingsPage />)

    const toggle = await screen.findByTestId('general-experience-improvement-toggle')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(toggle)

    await waitFor(() => {
      expect(updateAppPreferencesMock).toHaveBeenCalledWith({ experienceImprovementEnabled: false })
      expect(toggle).toBeEnabled()
      expect(toggle).toHaveAttribute('aria-checked', 'false')
    })
  })

  test('defaults to three levels and persists choosing two levels', async () => {
    render(<GeneralSettingsPage />)
    const two = screen.getByTestId('general-process-display-two-level-v1')
    const three = screen.getByTestId('general-process-display-three-level-v1')
    await waitFor(() => expect(three).toBeEnabled())
    expect(three).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(two)
    await waitFor(() => expect(two).toHaveAttribute('aria-pressed', 'true'))
    expect(updateAppPreferencesMock).toHaveBeenCalledWith({ conversationProcessDisplay: 'two-level-v1' })
  })

  test('keeps the previous display mode when saving fails', async () => {
    updateAppPreferencesMock.mockRejectedValue(new Error('save failed'))
    render(<GeneralSettingsPage />)
    const two = screen.getByTestId('general-process-display-two-level-v1')
    await waitFor(() => expect(two).toBeEnabled())
    await userEvent.click(two)
    await waitFor(() => expect(screen.getByTestId('general-settings-status')).toHaveTextContent('workbench.general_settings_save_failed'))
    expect(screen.getByTestId('general-process-display-three-level-v1')).toHaveAttribute('aria-pressed', 'true')
  })

  test('does not expose the retired processing-window preference', async () => {
    localStorage.setItem('kcoder-studio:processing-window-enabled', 'true')
    render(<GeneralSettingsPage />)
    await screen.findByTestId('general-language-system-button')
    expect(screen.queryByTestId('general-processing-window-toggle')).not.toBeInTheDocument()
    expect(updateAppPreferencesMock).not.toHaveBeenCalled()
  })

  test('rolls back language selection when saving fails', async () => {
    getAppPreferencesMock.mockResolvedValue({ ...defaultPreferences, language: 'zh-CN' })
    updateAppPreferencesMock.mockRejectedValue(new Error('save failed'))

    render(<GeneralSettingsPage />)

    const zhButton = await screen.findByTestId('general-language-zh-CN-button')
    const englishButton = screen.getByTestId('general-language-en-button')
    await waitFor(() => expect(englishButton).toBeEnabled())
    fireEvent.click(englishButton)

    await waitFor(() => {
      expect(screen.getByTestId('general-settings-status')).toHaveTextContent(
        'workbench.general_settings_save_failed'
      )
    })
    expect(zhButton).toHaveAttribute('aria-pressed', 'true')
    expect(zhButton.className).toContain('bg-text-primary')
    expect(applyLanguagePreferenceMock).not.toHaveBeenCalled()
  })




test.each([false, undefined])('a window with unavailable or unknown tray does not advertise close-to-tray (%s)', async available => {
  Object.assign(window, { kcoderDesktopHost: { getTrayCapabilities: vi.fn().mockResolvedValue(available === undefined ? undefined : { available }) } })
  render(<GeneralSettingsPage />)
  await waitFor(() => expect(getAppPreferencesMock).toHaveBeenCalled())
  expect(screen.queryByTestId('general-close-to-tray-toggle')).not.toBeInTheDocument()
  expect(updateAppPreferencesMock).not.toHaveBeenCalled()
})

})
