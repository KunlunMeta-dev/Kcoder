import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import {
  AppUpdateContext,
  type AppUpdateContextValue,
} from '@/features/app-update/app-update-context'
import studioIcon from '@/assets/studio-icon.png'
import '@/i18n'
import { AboutSettingsPage } from './AboutSettingsPage'

const openExternalUrl = vi.hoisted(() => vi.fn())
vi.mock('@/lib/external-links', () => ({ openExternalUrl }))

test('About links identify the real KCoder repository and license, without upstream community links', async () => {
  render(<AboutSettingsPage />)
  expect(screen.getByRole('heading')).toHaveTextContent('KCoder Studio')
  expect(screen.getByRole('img', { name: 'KCoder' })).toHaveAttribute('src', studioIcon)
  expect(screen.queryByTestId('about-link-discord')).not.toBeInTheDocument()
  await userEvent.click(screen.getByTestId('about-link-github'))
  expect(openExternalUrl).toHaveBeenLastCalledWith(
    'https://github.com/KunlunMeta-dev/Kcoder'
  )
  await userEvent.click(screen.getByTestId('about-link-apache-2.0'))
  expect(openExternalUrl).toHaveBeenLastCalledWith('https://www.apache.org/licenses/LICENSE-2.0')
})

test('opens the bundled guide within the current Gateway mount and keeps About open', async () => {
  const base = document.createElement('meta')
  base.name = 'kcoder-app-base-path'
  base.content = '/g/owned'
  document.head.append(base)
  try {
    render(<AboutSettingsPage />)
    const guide = screen.getByRole('link', { name: '使用指南' })
    expect(guide).toHaveAttribute('href', '/g/owned/guide/index.html')
    await userEvent.click(guide)
    expect(screen.getByRole('dialog', { name: '使用指南' })).toBeInTheDocument()
    const documentFrame = screen.getByTitle('使用指南')
    expect(documentFrame).toHaveAttribute('src', '/g/owned/guide/index.html')
    expect(documentFrame).toHaveAttribute('sandbox', '')
    await userEvent.click(screen.getByTestId('about-user-guide-close'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('about-settings-page')).toBeInTheDocument()
  } finally {
    base.remove()
  }
})

function updateState(overrides: Partial<AppUpdateContextValue> = {}): AppUpdateContextValue {
  return {
    supported: true,
    availableUpdate: null,
    status: 'idle',
    downloadProgress: null,
    message: null,
    error: null,
    checkNow: vi.fn().mockResolvedValue(null),
    installUpdate: vi.fn().mockResolvedValue(undefined),
    dismissError: vi.fn(),
    ...overrides,
  }
}

test('unsupported host explains unavailable updater without making a native request', async () => {
  const state = updateState({ supported: false })
  render(
    <AppUpdateContext.Provider value={state}>
      <AboutSettingsPage />
    </AppUpdateContext.Provider>
  )
  const button = screen.getByTestId('about-check-update-button')
  expect(button).toBeDisabled()
  expect(button).not.toHaveTextContent('检查更新')
  await userEvent.click(button)
  expect(state.checkNow).not.toHaveBeenCalled()
  expect(state.installUpdate).not.toHaveBeenCalled()
})

test('reports that Studio is closing before Windows setup starts', () => {
  const state = updateState({ status: 'installerScheduled' })
  render(
    <AppUpdateContext.Provider value={state}>
      <AboutSettingsPage />
    </AppUpdateContext.Provider>
  )
  expect(screen.getByTestId('about-update-status')).toHaveTextContent('Studio 正在退出，随后将打开 Windows 安装向导')
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(screen.getByTestId('about-check-update-button')).toBeDisabled()
})

test('About update errors have a dismiss action and are cleared when leaving the page', async () => {
  const state = updateState({ status: 'error', error: 'Fixture update failed' })
  const view = render(
    <AppUpdateContext.Provider value={state}>
      <AboutSettingsPage />
    </AppUpdateContext.Provider>
  )
  expect(screen.getByTestId('about-update-status')).toHaveTextContent('Fixture update failed')
  await userEvent.click(screen.getByTestId('about-dismiss-update-error'))
  expect(state.dismissError).toHaveBeenCalledTimes(2)
  view.unmount()
  expect(state.dismissError).toHaveBeenCalledTimes(3)
  render(
    <AppUpdateContext.Provider value={updateState()}>
      <AboutSettingsPage />
    </AppUpdateContext.Provider>
  )
  expect(screen.queryByTestId('about-update-status')).not.toBeInTheDocument()
})
