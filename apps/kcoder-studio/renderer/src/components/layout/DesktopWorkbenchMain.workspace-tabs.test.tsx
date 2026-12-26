// Preload the actual deferred panel so this fixture measures behavior, not transform latency.
import './workspace-panels/FileWorkspacePanel'
import { installTestDesktopHost, clearTestTransports } from '@/test/runtime-transport'
import { ExternalFileOpenPreview } from '@/host/ExternalFileOpenPreview'
import { offerExternalFileDock } from '@/host/externalFileDock'
import { desktopHost } from '@/kcoder/desktopHost'
import { getDesktopWorkbenchHoistedMocks } from './DesktopWorkbenchLayout.test-mocks'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/api'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import { dispatchToggleModelSelectorShortcut, setActiveKeybindings } from '@/lib/keybindings'
import {
  DesktopWorkbenchLayout,
  baseProps,
  createDeferred,
  getDesktopWorkbenchMainElement,
} from './DesktopWorkbenchLayout.test-harness'
import {
  createTemporaryRuntimeTaskMock,
  startDeviceTerminalSessionMock,
  subscribeRuntimeTaskStreamMock,
} from './DesktopWorkbenchLayout.test-mocks'
import {
  createCloudWorkspacePanelState,
  createLocalRuntimeTaskPanelFixture,
  createRect,
  mockDesktopWorkbenchMainWidth,
  renderWorkspacePanelLayout,
} from './DesktopWorkbenchMain.workspace.test-support'

const { desktopMenuMocks } = getDesktopWorkbenchHoistedMocks()

describe('DesktopWorkbenchLayout', () => {
  test('two desktop deliveries use the real Browser and Files tabs and restore the prior panel', async () => {
    installTestDesktopHost()
    const files = [
      { id: 'html', deliveryId: 'first', path: 'C:\\Other\\page.HTML', localPreview: true, localTargetIds: [] },
      { id: 'md', deliveryId: 'second', path: 'C:\\Other\\guide.md', localPreview: true, localTargetIds: [] },
    ]
    const read = vi.fn(async ({ id }: { id: string }) => ({
      bytes: new TextEncoder().encode(id === 'html' ? '<h1>Preview one</h1>' : '# Preview two'),
    }))
    const acknowledge = vi.fn(async ({ id, status }: { id: string; status: string }) => {
      if (files[0]?.id === id) files.shift()
      return { status }
    })
    Object.assign(desktopHost()!, {
      takeFileOpenRequests: async () => [...files],
      readLocalFileOpen: read,
      onFileOpen: () => () => {},
      acknowledgeFileOpen: acknowledge,
    })
    try {
      renderWorkspacePanelLayout({ mainWidth: 1100 })
      expect(screen.queryByTestId('right-workspace-panel')).toBeNull()
      const host = render(<ExternalFileOpenPreview />)
      const panel = await screen.findByTestId('right-workspace-panel')
      const frame = await within(panel).findByTestId('workspace-browser-document-frame')
      expect(frame.getAttribute('srcdoc')).toContain('Preview one')
      expect(screen.queryByTestId('workspace-browser-panel')).toBeNull()
      expect(screen.queryByTestId('workspace-file-tree')).toBeNull()
      expect(read).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByTestId('right-workspace-browser-tab-close-button'))
      const next = await screen.findByTestId('workspace-external-file')
      expect(await within(next).findByRole('heading', { name: 'Preview two' })).toBeVisible()
      expect(screen.queryByTestId('workspace-browser-document-frame')).toBeNull()
      fireEvent.click(screen.getByTestId('right-workspace-file-tab-close-button'))
      await waitFor(() => expect(screen.queryByTestId('right-workspace-panel')).toBeNull())
      expect(screen.queryByTestId('external-file-preview')).toBeNull()
      expect(read).toHaveBeenCalledTimes(2)
      expect(acknowledge.mock.calls.map(([{ id, status }]) => [id, status])).toEqual([
        ['html', 'opened'], ['md', 'opened'],
      ])
      host.unmount()
    } finally {
      clearTestTransports()
    }
  })

  test('an external preview leaves the existing browser tab and its address intact', async () => {
    renderWorkspacePanelLayout()
    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))
    await userEvent.type(await screen.findByTestId('workspace-browser-url-input'), 'example.invalid{Enter}')
    const frame = await screen.findByTestId('workspace-browser-frame')
    const attach = vi.fn()
    let release!: () => void
    act(() => {
      release = offerExternalFileDock({ title: 'Local.html', view: 'browser', attach })
    })
    try {
      expect(attach).toHaveBeenCalledWith(await screen.findByTestId('workspace-external-file'))
      expect(screen.getByTestId('right-workspace-browser-tab')).toHaveTextContent('Local.html')
      expect(screen.getByTestId('workspace-browser-panel')).toHaveClass('hidden')
      fireEvent.click(screen.getByTestId('right-workspace-browser-tab-close-button'))
      expect(attach).toHaveBeenLastCalledWith(null)
      expect(screen.getByTestId('workspace-browser-panel')).not.toHaveClass('hidden')
      expect(screen.getByTestId('workspace-browser-frame')).toBe(frame)
      expect(frame).toHaveAttribute('src', 'https://example.invalid/')
    } finally {
      act(release)
    }
  })

  test('invalidates both workspace storage formats for the changed target only', () => {
    renderWorkspacePanelLayout()
    const currentKey = 'kcoder.desktop.pane-workspace.v1:runtime:alpha:task'
    const legacyKey = 'wework.desktop.pane-workspace.v1:runtime:alpha:task'
    const otherKey = 'wework.desktop.pane-workspace.v1:runtime:alpha-other:task'
    for (const key of [currentKey, legacyKey, otherKey]) localStorage.setItem(key, '{}')

    act(() => notifyAccountContextChange('alpha'))

    expect(localStorage.getItem(currentKey)).toBeNull()
    expect(localStorage.getItem(legacyKey)).toBeNull()
    expect(localStorage.getItem(otherKey)).toBe('{}')
  })

  test('opens and resizes the right workspace panel', async () => {
    renderWorkspacePanelLayout({ mainWidth: 1000 })

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    const panel = screen.getByTestId('right-workspace-panel')
    expect(panel).toBeInTheDocument()
    expect(screen.getByTestId('toggle-right-workspace-panel-button')).toBeInTheDocument()
    expect(screen.getByTestId('toggle-bottom-workspace-panel-button')).toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-launcher')).toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-review-option')).toHaveTextContent('审查')
    expect(screen.getByTestId('right-workspace-terminal-option')).toHaveTextContent('终端')
    expect(screen.getByTestId('right-workspace-browser-option')).toHaveTextContent('浏览器')
    expect(screen.getByTestId('right-workspace-file-option')).toHaveTextContent('文件')
    await userEvent.click(screen.getByTestId('right-workspace-file-option'))
    expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-tool-launcher')).not.toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-resize-handle')).toHaveAttribute('role', 'separator')
    expect(screen.getByTestId('right-workspace-resize-handle')).toHaveClass(
      'absolute',
      'bottom-[-6px]',
      'top-0',
      'w-1.5',
      '-translate-x-1/2',
      'cursor-col-resize'
    )
    expect(screen.getByTestId('right-workspace-resize-handle')).toHaveStyle({ left: '420px' })

    const content = screen.getByTestId('desktop-workbench-content')
    const rightPanelShell = screen.getByTestId('right-workspace-panel-shell')
    await waitFor(() => {
      expect(content).toHaveStyle({ width: '420px' })
      expect(rightPanelShell).toHaveStyle({ width: 'calc(100% - 420px)' })
    })
    expect(panel).toHaveClass('min-w-0', 'flex-1', 'basis-0')
    expect(panel).toHaveClass('transition-[opacity,transform]', 'duration-300', 'ease-out')
    expect(content).toHaveClass(
      'transition-[width]',
      'duration-[240ms]',
      'ease-[cubic-bezier(0.2,0,0,1)]'
    )

    fireEvent.pointerDown(screen.getByTestId('right-workspace-resize-handle'), { clientX: 422 })
    fireEvent.pointerMove(document, { clientX: 582 })
    fireEvent.pointerUp(document)

    expect(content).toHaveStyle({ width: '580px' })
    expect(rightPanelShell).toHaveStyle({ width: 'calc(100% - 580px)' })
    expect(screen.getByTestId('workspace-file-tree')).toBeVisible()
    expect(screen.getByTestId('workspace-file-tree-resize-handle')).toHaveAttribute('role', 'separator')
  })

  test('shows the workbench background through the right and bottom panels', async () => {
    localStorage.setItem(
      'wework.appearance',
      JSON.stringify({
        backgroundImagePath: '/app-data/background.png',
        backgroundInMain: true,
      })
    )
    renderWorkspacePanelLayout({ withAppearance: true })

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('toggle-bottom-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))

    expect(screen.getByTestId('right-workspace-panel-shell')).toHaveClass('bg-background/20')
    expect(screen.getByTestId('right-workspace-panel')).toHaveClass('bg-transparent')
    expect(screen.getByTestId('right-workspace-tabbar')).toHaveClass('bg-transparent')
    expect(screen.getByTestId('bottom-workspace-panel')).toHaveClass('bg-background/20')
    expect(screen.getByTestId('bottom-workspace-tabbar')).toHaveClass('bg-transparent')
  })

  test('opens the browser from the right workspace launcher row', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    expect(screen.getByTestId('right-workspace-launcher')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))

    const browserTab = screen.getByTestId('right-workspace-browser-tab')
    expect(browserTab).toHaveAttribute('role', 'tab')
    expect(browserTab).toHaveAttribute('aria-selected', 'true')
    expect(browserTab).toHaveTextContent(/^新选项卡$/)
    expect(within(browserTab).getByTestId('right-workspace-browser-tab-icon')).toBeInTheDocument()
    expect(await screen.findByTestId('workspace-browser-panel')).toHaveClass('bg-background')
    expect(screen.getByTestId('workspace-browser-url-input')).toBeInTheDocument()

    await userEvent.type(screen.getByTestId('workspace-browser-url-input'), 'weibo.com{Enter}')

    expect(browserTab).toHaveTextContent(/^weibo.com$/)
    expect(within(browserTab).getByTestId('right-workspace-browser-tab-favicon')).toHaveAttribute(
      'src',
      'https://weibo.com/favicon.ico'
    )
    expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
      'src',
      'https://weibo.com/'
    )
    expect(screen.getByTestId('workspace-browser-frame')).toHaveClass('bg-background')

    await userEvent.click(screen.getByTestId('right-workspace-browser-tab-close-button'))
    await waitFor(() =>
      expect(screen.queryByTestId('right-workspace-browser-tab')).not.toBeInTheDocument()
    )
  })

  test('deactivates the right workspace browser while settings are open', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))
    expect(screen.getByTestId('workspace-browser-panel')).not.toHaveClass('hidden')

    await userEvent.click(screen.getByTestId('settings-button'))
    await userEvent.click(screen.getByTestId('settings-menu-button'))

    // Settings pages are lazy-loaded; allow the first cold module import to settle.
    expect(
      await screen.findByTestId('studio-settings-page', {}, { timeout: 15000 })
    ).toBeInTheDocument()
    expect(screen.getByTestId('workspace-browser-panel')).toHaveClass('hidden')

    await userEvent.click(screen.getByTestId('settings-back-button'))
    // Leaving settings keeps the page retained but hidden and inert.
    await waitFor(() =>
      expect(
        screen.getByTestId('studio-settings-page').closest('[data-retained-page]')
      ).toHaveAttribute('data-retained-page', 'hidden')
    )
    await userEvent.click(screen.getByTestId('right-workspace-browser-tab-close-button'))
    await waitFor(() =>
      expect(screen.queryByTestId('right-workspace-browser-tab')).not.toBeInTheDocument()
    )
  }, 20000)

  test('preserves the browser tab after closing and reopening the right workspace area', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))
    await userEvent.type(screen.getByTestId('workspace-browser-url-input'), 'weibo.com{Enter}')

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    const rightPanelShell = screen.getByTestId('right-workspace-panel-shell')
    expect(rightPanelShell).toHaveAttribute('aria-hidden', 'true')
    expect(rightPanelShell).toHaveStyle({ width: '0px' })
    expect(screen.getByTestId('right-workspace-panel')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-browser-panel')).toHaveClass('hidden')
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://weibo.com/')
    expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
      'src',
      'https://weibo.com/'
    )

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    expect(rightPanelShell).toHaveAttribute('aria-hidden', 'false')
    expect(screen.getByTestId('right-workspace-browser-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByTestId('workspace-browser-panel')).not.toHaveClass('hidden')
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://weibo.com/')
    expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
      'src',
      'https://weibo.com/'
    )
  })

  test('restores the browser tab and URL after a full workbench remount', async () => {
    const first = renderWorkspacePanelLayout({ standaloneChatKey: 7 })

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))
    await userEvent.type(screen.getByTestId('workspace-browser-url-input'), 'example.com{Enter}')
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://example.com/')

    const currentKey = 'kcoder.desktop.pane-workspace.v1:blank'
    const legacyKey = 'wework.desktop.pane-workspace.v1:blank:0'
    await waitFor(() => expect(localStorage.getItem(currentKey)).not.toBeNull())
    first.unmount()
    localStorage.setItem(legacyKey, localStorage.getItem(currentKey)!)
    localStorage.removeItem(currentKey)

    renderWorkspacePanelLayout({ standaloneChatKey: 0 })

    expect(screen.getByTestId('right-workspace-panel-shell')).toHaveAttribute(
      'aria-hidden',
      'false'
    )
    expect(screen.getByTestId('right-workspace-browser-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://example.com/')
    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    expect(JSON.parse(localStorage.getItem(currentKey) ?? '{}')).toMatchObject({
      rightPanelOpen: false,
      browserUrl: 'https://example.com/',
    })
    expect(localStorage.getItem(legacyKey)).toBeNull()
  })

  test('resizes the browser area while dragging and collapses the right panel at the edge', async () => {
    renderWorkspacePanelLayout({ mainWidth: 1000 })

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))
    await userEvent.type(screen.getByTestId('workspace-browser-url-input'), 'weibo.com{Enter}')

    vi.spyOn(getDesktopWorkbenchMainElement(), 'getBoundingClientRect').mockReturnValue(
      createRect({ left: 0, top: 0, width: 1000, height: 720 })
    )

    const content = screen.getByTestId('desktop-workbench-content')
    const rightPanelShell = screen.getByTestId('right-workspace-panel-shell')

    await waitFor(() => {
      expect(content).toHaveStyle({ width: '420px' })
      expect(rightPanelShell).toHaveStyle({ width: 'calc(100% - 420px)' })
    })

    fireEvent.pointerDown(screen.getByTestId('right-workspace-resize-handle'), { clientX: 422 })
    fireEvent.pointerMove(document, { clientX: 702 })

    expect(content).toHaveClass('transition-none')
    expect(rightPanelShell).toHaveClass('transition-none')
    expect(content).toHaveStyle({ width: '700px' })
    expect(rightPanelShell).toHaveStyle({ width: 'calc(100% - 700px)' })

    fireEvent.pointerMove(document, { clientX: 902 })

    await waitFor(() => {
      expect(rightPanelShell).toHaveAttribute('aria-hidden', 'true')
      expect(rightPanelShell).toHaveStyle({ width: '0px' })
      expect(screen.queryByTestId('right-workspace-resize-handle')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://weibo.com/')
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    expect(content).toHaveStyle({ width: '420px' })
    expect(rightPanelShell).toHaveStyle({ width: 'calc(100% - 420px)' })
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://weibo.com/')
  })

  test('hides unsupported browser and file actions for a gateway runtime target', async () => {
    renderWorkspacePanelLayout({
      deviceCapabilities: ['runtime-work', 'device-commands', 'kcoder-gateway', 'runtime-terminal'],
    })

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    expect(screen.getByTestId('right-workspace-terminal-option')).toHaveTextContent('终端')
    expect(screen.queryByTestId('right-workspace-browser-option')).not.toBeInTheDocument()
    expect(screen.queryByTestId('right-workspace-file-option')).not.toBeInTheDocument()
  })

  test('does not leave the browser loading when submitting the current URL again', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))

    const urlInput = screen.getByTestId('workspace-browser-url-input')
    await userEvent.type(urlInput, 'weibo.com{Enter}')
    expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
      'src',
      'https://weibo.com/'
    )

    await userEvent.type(urlInput, '{Enter}')

    await waitFor(() =>
      expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
        'src',
        'https://weibo.com/'
      )
    )
    expect(screen.queryByTestId('workspace-browser-loading')).not.toBeInTheDocument()
  })

  test('keeps one browser tab and preserves it when opening files from the new tab menu', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))
    await userEvent.type(screen.getByTestId('workspace-browser-url-input'), 'weibo.com{Enter}')

    await userEvent.click(screen.getByTestId('right-workspace-new-tab-button'))

    const menu = screen.getByTestId('right-workspace-new-tab-menu')
    expect(menu).toBeInTheDocument()
    expect(within(menu).queryByTestId('right-workspace-browser-option')).not.toBeInTheDocument()
    expect(within(menu).getByTestId('right-workspace-file-option')).toHaveTextContent('文件')

    await userEvent.click(within(menu).getByTestId('right-workspace-file-option'))

    expect(screen.queryByTestId('right-workspace-new-tab-menu')).not.toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-file-tab')).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://weibo.com/')
    expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
      'src',
      'https://weibo.com/'
    )

    await userEvent.click(screen.getByTestId('right-workspace-browser-tab'))

    expect(screen.getByTestId('right-workspace-browser-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByTestId('workspace-browser-url-input')).toHaveValue('https://weibo.com/')
    expect(screen.getByTestId('workspace-browser-frame')).toHaveAttribute(
      'src',
      'https://weibo.com/'
    )
  })

  test('opens the right workspace new tab menu as an anchored popup in Gateway', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-browser-option'))

    const newTabButton = screen.getByTestId('right-workspace-new-tab-button')

    await userEvent.click(newTabButton)

    const menu = screen.getByTestId('right-workspace-new-tab-menu')
    expect(menu).toBeInTheDocument()
    expect(within(menu).getByTestId('right-workspace-review-option')).toHaveTextContent('审查')
    expect(within(menu).getByTestId('right-workspace-terminal-option')).toHaveTextContent('终端')
    expect(within(menu).queryByTestId('right-workspace-browser-option')).not.toBeInTheDocument()
    expect(within(menu).getByTestId('right-workspace-file-option')).toHaveTextContent('文件')
    expect(desktopMenuMocks.menuNew).not.toHaveBeenCalled()
    expect(desktopMenuMocks.menuPopup).not.toHaveBeenCalled()

    clearTestTransports()
    await userEvent.click(screen.getByTestId('right-workspace-browser-tab-close-button'))
    await waitFor(() =>
      expect(screen.queryByTestId('right-workspace-browser-tab')).not.toBeInTheDocument()
    )
  })

  test('opens terminal in the right workspace panel from the right add menu', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-file-option'))
    await userEvent.click(screen.getByTestId('right-workspace-new-tab-button'))

    const menu = screen.getByTestId('right-workspace-new-tab-menu')
    await userEvent.click(within(menu).getByTestId('right-workspace-terminal-option'))

    expect(screen.queryByTestId('right-workspace-new-tab-menu')).not.toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-terminal-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByTestId('bottom-workspace-panel')).toHaveAttribute('aria-hidden', 'true')
    await waitFor(() =>
      expect(startDeviceTerminalSessionMock).toHaveBeenCalledWith(
        'workspace-cloud-device',
        '/workspace/project'
      )
    )
    expect(screen.getByTestId('remote-terminal')).toHaveAttribute('data-session-id', 'terminal-1')
  })

  test('opens terminal directly from the empty right workspace launcher', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-terminal-option'))

    expect(screen.getByTestId('right-workspace-terminal-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await waitFor(() =>
      expect(startDeviceTerminalSessionMock).toHaveBeenCalledWith(
        'workspace-cloud-device',
        '/workspace/project'
      )
    )
    expect(screen.getByTestId('remote-terminal')).toHaveAttribute('data-session-id', 'terminal-1')

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    expect(screen.getByTestId('remote-terminal')).toHaveAttribute('hidden')
  })

  test('right workspace panel pushes the conversation chat into a narrow split column', async () => {
    mockDesktopWorkbenchMainWidth(1000)
    const workspacePanelState = createCloudWorkspacePanelState()
    render(
      <DesktopWorkbenchLayout
        {...baseProps}
        state={{
          ...baseProps.state,
          ...workspacePanelState,
        }}
        messages={[
          {
            id: 'message-1',
            role: 'assistant',
            content: 'Ready',
            status: 'done',
            createdAt: '2026-05-29T00:00:00.000Z',
          },
        ]}
        projectWork={{
          ...baseProps.projectWork,
          projects: workspacePanelState.projects,
          devices: workspacePanelState.devices,
          currentProjectId: workspacePanelState.currentProject.id,
        }}
      />
    )

    const content = screen.getByTestId('desktop-workbench-content')
    const topBar = screen.getByTestId('workbench-topbar')
    const rightPanelShell = screen.getByTestId('right-workspace-panel-shell')
    expect(topBar).toHaveStyle({ width: '100%' })
    expect(content).toHaveClass(
      'flex-none',
      'transition-[width]',
      'duration-[240ms]',
      'ease-[cubic-bezier(0.2,0,0,1)]'
    )
    expect(content).toHaveStyle({ width: '100%' })
    expect(rightPanelShell).toHaveClass(
      'overflow-hidden',
      'opacity-0',
      'transition-[width,opacity]',
      'duration-[240ms]',
      'ease-[cubic-bezier(0.2,0,0,1)]'
    )
    expect(rightPanelShell).toHaveStyle({ width: '0px' })
    expect(screen.queryByTestId('right-workspace-panel')).not.toBeInTheDocument()
    expect(screen.getByTestId('desktop-floating-composer-layer')).toHaveClass(
      'w-[min(var(--kcoder-chat-column-width,59.8rem),calc(100%_-_2rem))]',
      'min-w-0',
      'max-w-[calc(100%_-_2rem)]'
    )

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    expect(content).toHaveClass(
      'flex-none',
      'transition-[width]',
      'duration-[240ms]',
      'ease-[cubic-bezier(0.2,0,0,1)]'
    )
    expect(content).not.toHaveClass('border-r')
    await waitFor(() => {
      expect(content).toHaveStyle({ width: '420px' })
      expect(topBar).toHaveStyle({ width: '420px' })
      expect(rightPanelShell).toHaveStyle({ width: 'calc(100% - 420px)' })
    })
    expect(rightPanelShell).toHaveClass('opacity-100')
    expect(screen.queryByTestId('workbench-topbar-right-actions')).not.toBeInTheDocument()
    expect(screen.getByTestId('workspace-panel-floating-actions')).toContainElement(
      screen.getByTestId('toggle-bottom-workspace-panel-button')
    )
    expect(screen.getByTestId('workspace-panel-floating-actions')).toContainElement(
      screen.getByTestId('toggle-right-workspace-panel-button')
    )
    expect(screen.getByTestId('workspace-panel-floating-actions')).toHaveClass('right-8', 'gap-1')
    expect(screen.getByTestId('right-workspace-panel')).toHaveClass(
      'min-w-0',
      'flex-1',
      'basis-0',
      'transition-[opacity,transform]',
      'duration-300',
      'ease-out'
    )
    expect(screen.getByTestId('desktop-floating-composer-layer')).toHaveClass(
      'w-[min(var(--kcoder-chat-column-width,59.8rem),calc(100%_-_2rem))]',
      'min-w-0',
      'max-w-[calc(100%_-_2rem)]'
    )
    expect(screen.getByTestId('desktop-chat-scroll-content').firstElementChild).toHaveClass(
      'w-[min(var(--kcoder-chat-column-width,59.8rem),calc(100%_-_2rem))]',
      'min-w-0',
      'max-w-[calc(100%_-_2rem)]',
      'px-0'
    )
  })

  test('right workspace panel opens the file tab from the launcher', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    expect(screen.getByTestId('right-workspace-launcher')).toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-file-option')).toHaveClass(
      'h-11',
      'rounded-xl',
      'font-light'
    )
    await userEvent.click(screen.getByTestId('right-workspace-file-option'))

    const tabbar = screen.getByTestId('right-workspace-tabbar')
    const fileTab = screen.getByTestId('right-workspace-file-tab')
    expect(tabbar).toHaveAttribute('role', 'tablist')
    expect(screen.queryByTestId('right-workspace-review-tab')).not.toBeInTheDocument()
    expect(fileTab).toHaveAttribute('role', 'tab')
    expect(fileTab).toHaveAttribute('aria-selected', 'true')
    expect(fileTab).toHaveTextContent(/^文件$/)
    expect(fileTab).toHaveClass('group/tab')
    const closeButton = within(fileTab).getByTestId('right-workspace-file-tab-close-button')
    expect(closeButton.parentElement).toHaveClass(
      'absolute',
      'right-1',
      'pointer-events-auto',
      'opacity-0',
      'group-hover/tab:opacity-100',
      'focus-within:opacity-100'
    )
    expect(closeButton.parentElement).not.toHaveClass('pointer-events-none')
    expect(closeButton).toHaveClass(
      'h-[18px]',
      'w-[18px]',
      'rounded-full',
      'hover:bg-black/70',
      'hover:text-white'
    )
    expect(closeButton).not.toHaveClass('ml-auto')
    expect(closeButton).not.toHaveClass('border', 'bg-muted')
    expect(screen.getByTestId('right-workspace-new-tab-button')).toBeInTheDocument()
    expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
  })

  test.each(['Linux x86_64', 'Win32'])(
    'hides Mac shortcuts in both right panel menus on %s',
    async platform => {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
      renderWorkspacePanelLayout()
      await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
      const launcher = screen.getByTestId('right-workspace-launcher')
      expect(launcher).not.toHaveTextContent(/[⌘⌥]/)
      expect(fireEvent.keyDown(window, { key: 'f', metaKey: true, altKey: true })).toBe(true)
      expect(launcher).toBeInTheDocument()
      await userEvent.click(screen.getByTestId('right-workspace-chat-option'))
      await userEvent.click(screen.getByTestId('right-workspace-new-tab-button'))
      expect(screen.getByTestId('right-workspace-new-tab-menu')).not.toHaveTextContent(/[⌘⌥]/)
    }
  )

  test('right workspace Mac shortcuts yield to configured commands', async ({ onTestFinished }) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    onTestFinished(() => {
      platform.mockRestore()
      setActiveKeybindings([])
    })
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    const files = screen.getByTestId('right-workspace-file-option')
    expect(files).toHaveTextContent('⌥⌘F')
    act(() => {
      setActiveKeybindings([{ command: 'openSettings', key: 'Alt+Command+F' }])
    })
    expect(files).not.toHaveTextContent('⌥⌘F')
    expect(fireEvent.keyDown(window, { key: 'f', metaKey: true, altKey: true })).toBe(true)
    expect(files).toBeInTheDocument()
    act(() => {
      setActiveKeybindings([])
    })
    expect(files).toHaveTextContent('⌥⌘F')
    fireEvent.keyDown(window, { key: 'f', metaKey: true, altKey: true })

    expect(screen.getByTestId('right-workspace-file-tab')).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
  })

  test('the model shortcut stays in the focused temporary chat tab', async () => {
    renderWorkspacePanelLayout()
    const main = screen.getByTestId('model-selector-button')
    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-chat-option'))
    const side = within(screen.getByTestId('right-workspace-chat-panel'))
    const editor = side.getByTestId('chat-message-input')
    await userEvent.type(editor, 'side draft')
    expect(editor).toHaveFocus()
    act(() => dispatchToggleModelSelectorShortcut())
    expect(side.getByTestId('model-selector-button')).toHaveAttribute('aria-expanded', 'true')
    expect(main).toHaveAttribute('aria-expanded', 'false')
    expect(editor).toHaveTextContent('side draft')
  })

  test('closing a temporary draft confirms only the selected tab and leaves the other draft intact', async () => {
    renderWorkspacePanelLayout({ mainWidth: 1000 })
    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-chat-option'))
    const currentEditor = () => within(screen.getByTestId('right-workspace-chat-panel')).getByTestId('chat-message-input')
    await userEvent.type(currentEditor(), 'first draft')
    await userEvent.click(screen.getByTestId('right-workspace-new-tab-button'))
    await userEvent.click(within(screen.getByTestId('right-workspace-new-tab-menu')).getByTestId('right-workspace-chat-option'))
    await userEvent.type(currentEditor(), 'second draft')
    const tab = screen.getByTitle('first draft')
    const close = within(tab).getAllByRole('button').at(-1)!
    await userEvent.click(close)
    await userEvent.click(screen.getByTestId('temporary-chat-keep-draft'))
    expect(tab).toBeInTheDocument()
    await userEvent.click(close)
    await userEvent.click(screen.getByTestId('temporary-chat-discard-draft'))
    expect(tab).not.toBeInTheDocument()
    expect(currentEditor()).toHaveTextContent('second draft')
  })

  test('right workspace can open multiple temporary chat tabs', async () => {
    renderWorkspacePanelLayout({ mainWidth: 1000 })

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-chat-option'))

    const tabbar = screen.getByTestId('right-workspace-tabbar')
    const sideChat = screen.getByTestId('right-workspace-chat-panel')
    expect(sideChat).toBeInTheDocument()
    expect(within(tabbar).getAllByText('临时聊天')).toHaveLength(1)
    await waitFor(() => {
      expect(screen.getByTestId('desktop-workbench-content')).toHaveStyle({ width: '580px' })
      expect(screen.getByTestId('right-workspace-panel-shell')).toHaveStyle({
        width: 'calc(100% - 580px)',
      })
    })

    await userEvent.upload(
      within(sideChat).getByTestId('attachment-file-input'),
      new File(['side chat'], 'side-chat.txt', { type: 'text/plain' })
    )

    expect(await within(sideChat).findByTestId('attachment-badge')).toBeInTheDocument()
    expect(within(sideChat).getByTestId('attachment-text-preview')).toHaveAttribute(
      'title',
      'side chat'
    )
    expect(baseProps.projectChat.handleFileSelect).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('attachment-badge')).toHaveLength(1)

    await userEvent.click(screen.getByTestId('right-workspace-new-tab-button'))
    await userEvent.click(
      within(screen.getByTestId('right-workspace-new-tab-menu')).getByTestId(
        'right-workspace-chat-option'
      )
    )

    expect(within(tabbar).getAllByText('临时聊天')).toHaveLength(2)
    expect(screen.getByTestId('right-workspace-chat-panel')).toBeInTheDocument()
  })

  test('temporary chat subscribes before its runtime create request settles', async () => {
    const createResult = createDeferred<RuntimeTaskAddress | false>()
    const optimisticAddress: RuntimeTaskAddress = {
      deviceId: 'workspace-cloud-device',
      taskId: 'runtime-side-chat',
      workspacePath: '/workspace/project',
    }
    createTemporaryRuntimeTaskMock.mockImplementation(async (_input, options) => {
      options?.onRuntimeTaskOptimisticOpen?.(optimisticAddress)
      return createResult.promise
    })
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-chat-option'))

    const sideChat = screen.getByTestId('right-workspace-chat-panel')
    await userEvent.type(within(sideChat).getByTestId('chat-message-input'), 'side chat')
    await userEvent.click(within(sideChat).getByTestId('send-message-button'))

    await waitFor(() => expect(createTemporaryRuntimeTaskMock).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(subscribeRuntimeTaskStreamMock).toHaveBeenCalledWith(
        optimisticAddress,
        expect.any(Object)
      )
    )

    await act(async () => {
      createResult.resolve(optimisticAddress)
      await createResult.promise
    })
  })

  test('temporary chat rolls back its optimistic address when runtime creation fails', async () => {
    const createResult = createDeferred<RuntimeTaskAddress | false>()
    const optimisticAddress: RuntimeTaskAddress = {
      deviceId: 'workspace-cloud-device',
      taskId: 'runtime-side-chat-failed',
      workspacePath: '/workspace/project',
    }
    const unsubscribe = vi.fn()
    subscribeRuntimeTaskStreamMock.mockReturnValue(unsubscribe)
    createTemporaryRuntimeTaskMock.mockImplementation(async (_input, options) => {
      options?.onRuntimeTaskOptimisticOpen?.(optimisticAddress)
      return createResult.promise
    })
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-chat-option'))

    const sideChat = screen.getByTestId('right-workspace-chat-panel')
    await userEvent.type(within(sideChat).getByTestId('chat-message-input'), 'side chat')
    await userEvent.click(within(sideChat).getByTestId('send-message-button'))

    await waitFor(() =>
      expect(subscribeRuntimeTaskStreamMock).toHaveBeenCalledWith(
        optimisticAddress,
        expect.any(Object)
      )
    )

    await act(async () => {
      createResult.resolve(false)
      await createResult.promise
    })

    await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1))
  })

  test('moves right workspace tabs into the titlebar in Gateway', async ({ onTestFinished }) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    onTestFinished(() => { platform.mockRestore() })
    installTestDesktopHost()

    try {
      renderWorkspacePanelLayout({ mainWidth: 1000 })

      await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
      expect(screen.queryByTestId('right-workspace-titlebar-spacer')).not.toBeInTheDocument()

      await userEvent.click(screen.getByTestId('right-workspace-file-option'))

      const titlebarRightPanel = screen.getByTestId('titlebar-right-panel')
      expect(screen.getByTestId('titlebar-right-workspace-zone')).toHaveClass(
        'absolute',
        'right-0',
        'top-0',
        'h-full'
      )
      expect(screen.getByTestId('titlebar-right-workspace-zone')).toHaveClass('border-l')
      expect(screen.getByTestId('titlebar-actions')).toHaveClass('min-w-[7.5rem]')
      expect(screen.getByTestId('titlebar-actions')).toContainElement(
        screen.getByTestId('toggle-right-workspace-panel-button')
      )
      expect(screen.getByTestId('titlebar-right-workspace-zone')).toHaveStyle({
        width: 'calc(100% - 420px)',
      })
      expect(screen.getByTestId('right-workspace-resize-handle')).toHaveClass(
        'after:bg-transparent'
      )
      const tabbar = screen.getByTestId('right-workspace-tabbar')
      expect(titlebarRightPanel).toContainElement(tabbar)
      expect(titlebarRightPanel).toContainElement(screen.getByTestId('right-workspace-file-tab'))
      expect(titlebarRightPanel).toContainElement(
        screen.getByTestId('right-workspace-new-tab-button')
      )
      const rightTitlebarDragRegion = screen.getByTestId('right-workspace-titlebar-drag-region')
      expect(titlebarRightPanel).toContainElement(rightTitlebarDragRegion)
      expect(
        within(rightTitlebarDragRegion).getByTestId('macos-titlebar-drag-region')
      ).toHaveAttribute('data-kcoder-drag-region')
      expect(screen.getByTestId('right-workspace-file-tab')).not.toContainElement(
        rightTitlebarDragRegion
      )
      expect(screen.getByTestId('right-workspace-new-tab-button')).not.toContainElement(
        rightTitlebarDragRegion
      )
      expect(screen.queryByTestId('right-workspace-titlebar-spacer')).not.toBeInTheDocument()
      await userEvent.click(screen.getByTestId('right-workspace-new-tab-button'))
      expect(screen.getByTestId('right-workspace-new-tab-menu')).toBeInTheDocument()
    } finally {
      clearTestTransports()
    }
  })

  test('removes right workspace tabs from the titlebar when the Gateway panel is closed', async () => {
    installTestDesktopHost()

    try {
      renderWorkspacePanelLayout({ mainWidth: 1000 })

      await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
      await userEvent.click(screen.getByTestId('right-workspace-file-option'))

      const titlebarRightPanel = screen.getByTestId('titlebar-right-panel')
      expect(within(titlebarRightPanel).getByTestId('right-workspace-file-tab')).toBeInTheDocument()

      await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

      const rightPanelShell = screen.getByTestId('right-workspace-panel-shell')
      expect(rightPanelShell).toHaveAttribute('aria-hidden', 'true')
      expect(rightPanelShell).toHaveStyle({ width: '0px' })
      expect(within(titlebarRightPanel).queryByTestId('right-workspace-file-tab')).toBeNull()
      expect(rightPanelShell).toContainElement(screen.getByTestId('right-workspace-file-tab'))
      expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
    } finally {
      clearTestTransports()
    }
  })

  test('does not show inactive runtime task right workspace tabs in the Gateway titlebar', async () => {
    installTestDesktopHost()

    const { propsForTask, taskA, taskB } = createLocalRuntimeTaskPanelFixture()

    try {
      mockDesktopWorkbenchMainWidth(1000)
      const { rerender } = render(<DesktopWorkbenchLayout {...propsForTask(taskA)} />)

      // DOM clicks bypass Electron's native hit testing; assert its region contract too.
      for (const actions of [
        screen.getByTestId('titlebar-main-actions'),
        screen.getByTestId('titlebar-actions'),
      ]) {
        for (const button of within(actions).getAllByRole('button')) {
          expect(button).toHaveClass('[-webkit-app-region:no-drag]')
        }
      }
      expect(screen.getAllByTestId('macos-titlebar-drag-region').length).toBeGreaterThan(0)

      await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
      await userEvent.click(screen.getByTestId('right-workspace-file-option'))

      const titlebarRightPanel = screen.getByTestId('titlebar-right-panel')
      const sharedMainHeader = screen.getByTestId('workbench-main-header')
      expect(within(titlebarRightPanel).getByTestId('right-workspace-file-tab')).toBeInTheDocument()

      rerender(<DesktopWorkbenchLayout {...propsForTask(taskB)} />)

      expect(screen.getAllByTestId('workbench-main-header')).toHaveLength(1)
      expect(screen.getByTestId('workbench-main-header')).toBe(sharedMainHeader)
      expect(sharedMainHeader).toHaveClass('h-[38px]', 'shrink-0')
      expect(screen.getAllByTestId('workbench-pane-task-title')).toHaveLength(1)
      expect(screen.getByTestId('workbench-pane-task-title')).toHaveTextContent('Task B')
      expect(screen.getByTestId('workbench-pane-task-title')).not.toHaveTextContent('Task A')
      expect(within(titlebarRightPanel).queryByTestId('right-workspace-file-tab')).toBeNull()
    } finally {
      clearTestTransports()
    }
  })

  test('right workspace panel restores the previous tab after closing and reopening', async () => {
    renderWorkspacePanelLayout()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    await userEvent.click(screen.getByTestId('right-workspace-file-option'))
    expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-file-tab')).toHaveAttribute('aria-selected', 'true')

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))
    expect(screen.getByTestId('right-workspace-panel-shell')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByTestId('right-workspace-panel-shell')).toHaveStyle({ width: '0px' })
    expect(screen.getByTestId('right-workspace-panel')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('toggle-right-workspace-panel-button'))

    expect(screen.queryByTestId('right-workspace-launcher')).not.toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-file-tab')).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByTestId('workspace-file-tree')).toBeInTheDocument()
  })
})
