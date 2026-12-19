import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import './../../../src/i18n'
import { MobileSettingsPage } from './MobileSettingsPage'
import { AppearanceProvider } from '@/features/appearance'

vi.mock('./MobileConnectionSettingsPage', () => ({
  MobileConnectionSettingsPage: () => <div data-testid="mobile-connection-settings-page" />,
}))

vi.mock('@/features/connectivity/ChannelConnectionsWorkspace', () => ({
  ChannelConnectionsWorkspace: () => <div data-testid="channel-connections-workspace" />,
}))

vi.mock('@/features/model-settings/localCodexSettings', () => ({
  DEFAULT_CODEX_PERSONALITY: 'pragmatic',
  getLocalCodexPersonality: vi.fn().mockResolvedValue('pragmatic'),
  saveLocalCodexPersonality: vi.fn().mockImplementation(value => Promise.resolve(value)),
}))

describe('MobileSettingsPage', () => {
  beforeEach(() => window.history.replaceState({}, '', '/settings'))

  test('exposes target-owned model and usage settings on a KCoder Gateway mobile layout', async () => {
    const meta = document.createElement('meta')
    meta.name = 'kcoder-rpc-token'
    meta.content = 'test-token'
    document.head.append(meta)

    try {
      render(
        <AppearanceProvider>
          <MobileSettingsPage onBack={vi.fn()} />
        </AppearanceProvider>
      )
      expect(screen.getByTestId('mobile-settings-model-settings-button')).toBeVisible()
      expect(screen.getByTestId('mobile-settings-usage-button')).toBeVisible()
      await userEvent.click(screen.getByTestId('mobile-settings-model-settings-button'))
      expect(screen.getByTestId('kcoder-provider-settings-page')).toBeVisible()
      expect(screen.getByTestId('provider-form')).not.toBeVisible()
      await userEvent.click(screen.getByTestId('mobile-model-settings-back-button'))
      await userEvent.click(screen.getByTestId('mobile-settings-usage-button'))
      expect(screen.getByTestId('usage-settings-page')).toBeVisible()
      await userEvent.click(screen.getByTestId('mobile-usage-back-button'))
      expect(screen.queryByTestId('mobile-settings-plugins-button')).not.toBeInTheDocument()
      expect(screen.queryByTestId('mobile-settings-plugins-config-button')).not.toBeInTheDocument()
    } finally {
      meta.remove()
    }
  })

  test('renders mobile settings actions with plugins navigation', async () => {
    const onBack = vi.fn()
    const onOpenPlugins = vi.fn()

    render(
      <AppearanceProvider>
        <MobileSettingsPage onBack={onBack} backLabel="返回任务" onOpenPlugins={onOpenPlugins} />
      </AppearanceProvider>
    )

    expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-settings-back-button')).toHaveAccessibleName('返回任务')
    const workspace = screen.getByRole('region', { name: '工作台偏好' })
    expect(workspace).toContainElement(screen.getByTestId('mobile-settings-general-button'))
    expect(workspace).toContainElement(screen.getByTestId('mobile-settings-appearance-button'))
    const conversations = screen.getByRole('region', { name: '模型与会话' })
    expect(conversations).toContainElement(
      screen.getByTestId('mobile-settings-model-settings-button')
    )
    expect(conversations).toContainElement(screen.getByTestId('mobile-settings-context-button'))
    expect(screen.getByTestId('mobile-settings-worktrees-button')).toHaveClass('min-h-[56px]')
    expect(screen.getByTestId('mobile-settings-archived-conversations-button')).toHaveTextContent(
      '已归档任务'
    )
    expect(screen.getByTestId('mobile-settings-plugins-button')).toHaveTextContent('插件管理')
    expect(screen.getByTestId('mobile-settings-plugins-config-button')).toHaveTextContent(
      '插件配置'
    )

    await userEvent.click(screen.getByTestId('mobile-settings-plugins-button'))
    expect(onOpenPlugins).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByTestId('mobile-settings-back-button'))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  test('restores the search and selection when returning to the directory', async () => {
    render(<MobileSettingsPage onBack={vi.fn()} />)
    const search = screen.getByRole('searchbox')
    await userEvent.type(search, '上传')
    const general = screen.getByTestId('mobile-settings-general-button')
    await userEvent.click(general)
    expect(window.location.pathname).toBe('/settings/general')
    const toggle = await screen.findByTestId('general-experience-improvement-toggle')
    expect(toggle).toHaveAccessibleName('加入 KCoder 体验改进计划')
    expect(toggle).not.toHaveAccessibleDescription()
    await userEvent.click(screen.getByTestId('mobile-general-back-button'))
    expect(search).toHaveValue('上传')
    expect(general).toHaveFocus()
  })

  test('opens phone pairing from the Gateway settings directory', async () => {
    const marker = document.createElement('meta')
    marker.name = 'kcoder-rpc-token'
    marker.content = 'synthetic-mobile-settings-test'
    document.head.append(marker)
    try {
      render(
        <AppearanceProvider>
          <MobileSettingsPage onBack={vi.fn()} />
        </AppearanceProvider>
      )
      await userEvent.click(screen.getByTestId('mobile-settings-mobile-connection-button'))
      expect(screen.getByTestId('mobile-settings-connection-page')).toBeInTheDocument()
      expect(screen.getByTestId('mobile-connection-settings-page')).toBeInTheDocument()
      await userEvent.click(screen.getByTestId('mobile-settings-connection-back-button'))
      expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
    } finally {
      marker.remove()
    }
  })

  test('shows Gateway channel settings in the unified directory and preserves its exact route', async () => {
    const marker = document.createElement('meta')
    marker.name = 'kcoder-rpc-token'
    marker.content = 'synthetic-channel-settings-test'
    document.head.append(marker)
    try {
      render(<MobileSettingsPage onBack={vi.fn()} />)
      const entry = screen.getByTestId('mobile-settings-channels-button')
      expect(entry).toHaveTextContent('通道')
      await userEvent.click(entry)
      expect(window.location.pathname).toBe('/settings/channels')
      expect(screen.getByTestId('mobile-channels-settings-page')).toContainElement(
        screen.getByTestId('channel-connections-workspace')
      )
      await userEvent.click(screen.getByTestId('mobile-channels-back-button'))
      expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
    } finally {
      marker.remove()
    }
  })

  test('opens appearance settings on mobile', async () => {
    render(
      <AppearanceProvider>
        <MobileSettingsPage onBack={vi.fn()} />
      </AppearanceProvider>
    )

    await userEvent.click(screen.getByTestId('mobile-settings-appearance-button'))

    expect(screen.getByTestId('mobile-appearance-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('appearance-settings-page')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('mobile-appearance-back-button'))
    expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
  })

  test('opens context settings on mobile', async () => {
    render(
      <AppearanceProvider>
        <MobileSettingsPage
          onBack={vi.fn()}
          devices={[
            {
              id: 1,
              device_id: 'server-a',
              name: 'Server A',
              status: 'online',
              is_default: true,
              device_type: 'remote',
              capabilities: ['kcoder-gateway', 'kcoder-gateway-local'],
            },
            {
              id: 2,
              device_id: 'server-b',
              name: 'Server B',
              status: 'online',
              is_default: false,
            },
          ]}
        />
      </AppearanceProvider>
    )

    await userEvent.click(screen.getByTestId('mobile-settings-context-button'))

    expect(screen.getByTestId('mobile-context-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('context-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('context-runtime-target-select')).toHaveValue('server-a')
    expect(screen.getByTestId('codex-personality-select')).toHaveTextContent('务实')
    await userEvent.click(screen.getByTestId('codex-personality-select'))
    await userEvent.click(screen.getByTestId('codex-personality-option-friendly'))
    expect(screen.getByTestId('codex-personality-select')).toHaveTextContent('亲和')

    await userEvent.click(screen.getByTestId('mobile-context-back-button'))
    expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
  })

  test('opens about settings on mobile', async () => {
    render(
      <AppearanceProvider>
        <MobileSettingsPage onBack={vi.fn()} />
      </AppearanceProvider>
    )

    await userEvent.click(screen.getByTestId('mobile-settings-about-button'))

    expect(screen.getByTestId('mobile-about-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('about-settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('about-check-update-button')).toBeInTheDocument()
    expect(screen.getByTestId('about-link-github')).toBeInTheDocument()
    expect(screen.queryByTestId('about-link-discord')).not.toBeInTheDocument()

    await userEvent.click(screen.getByTestId('mobile-about-back-button'))
    expect(screen.getByTestId('mobile-settings-page')).toBeInTheDocument()
  })
})
