import i18n from '@/i18n'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WorkbenchPage } from './WorkbenchPage'

const mocks = vi.hoisted(() => ({
  isNativeGatewayHost: vi.fn(),
  isMobile: vi.fn(),
  getUsage: vi.fn(),
  syncTray: vi.fn(),
  taskGroups: { hasRunningTasks: true },
  reminders: {
    unreadCount: 2,
    preferences: { trayUnreadEnabled: true, trayRunningEnabled: true, trayUsageEnabled: true },
  },
}))

vi.mock('@/components/layout/DesktopWorkbenchLayout', () => ({
  DesktopWorkbenchLayout: () => <div data-testid="desktop-layout" />,
}))
vi.mock('@/components/layout/MobileWorkbenchLayout', () => ({
  MobileWorkbenchLayout: () => <div data-testid="mobile-layout" />,
}))
vi.mock('@/components/chat/ScheduledTasksPanel', () => ({
  ScheduledTasksPanel: () => <div data-testid="mobile-scheduled-tasks" />,
}))
vi.mock('@/features/workbench/useWorkbench', () => ({
  useWorkbench: () => ({ state: { runtimeWork: null, devices: [] }, runtimeTaskReminders: mocks.reminders }),
}))
vi.mock('@/features/workbench/runtimeTaskReminders', () => ({
  EMPTY_RUNTIME_TASK_REMINDERS: mocks.reminders,
}))
vi.mock('@/features/workbench/useRuntimeTaskRouteRestoration', () => ({
  useRuntimeTaskRouteRestoration: vi.fn(),
}))
vi.mock('@/features/workbench/runtimeTaskLifecycle', () => ({
  useRuntimeTaskLifecycleStoreSnapshot: () => null,
}))
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: mocks.isMobile }))
vi.mock('@/lib/runtime-environment', () => ({ isNativeGatewayHost: mocks.isNativeGatewayHost }))
vi.mock('@/kcoder/desktopHost', async original => ({
  ...await original<typeof import('@/kcoder/desktopHost')>(),
  desktopHost: () => mocks.isNativeGatewayHost() ? {} : undefined,
}))
vi.mock('@/host/trayMenuState', () => ({ buildTrayMenuTaskGroups: () => mocks.taskGroups }))
vi.mock('@/host/trayNavigation', () => ({ syncTrayMenuState: mocks.syncTray }))
vi.mock('@/api/local/codexUsage', () => ({
  getLocalCodexUsageDisplay: mocks.getUsage,
  emptyCodexUsageDisplay: () => ({ status: 'none', tooltip: '', trayTitle: '' }),
}))

describe('WorkbenchPage quota removal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mocks.getUsage.mockResolvedValue({
      status: 'available',
      tooltip: 'Codex quota',
      trayTitle: '5h 90%',
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test.each([
    { native: true, mobile: false, layout: 'desktop-layout' },
    { native: true, mobile: true, layout: 'mobile-layout' },
    { native: false, mobile: false, layout: 'desktop-layout' },
    { native: false, mobile: true, layout: 'mobile-layout' },
  ])('never fetches quota on $layout with native=$native mobile=$mobile', async options => {
    mocks.isNativeGatewayHost.mockReturnValue(options.native)
    mocks.isMobile.mockReturnValue(options.mobile)

    const view = render(<WorkbenchPage />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })

    expect(screen.getByTestId(options.layout)).toBeInTheDocument()
    expect(mocks.getUsage).not.toHaveBeenCalled()
    if (options.native) {
      expect(mocks.syncTray).toHaveBeenLastCalledWith(mocks.taskGroups, undefined, {
        title: null,
        tooltip: expect.stringMatching(/2/),
      })
      expect(mocks.syncTray.mock.lastCall?.[2].tooltip).not.toMatch(/Codex|5h|7d/)
    } else expect(mocks.syncTray).not.toHaveBeenCalled()
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

test('tray status follows the selected application language without an OS-language override', async () => {
  const previous = i18n.language
  mocks.isNativeGatewayHost.mockReturnValue(true)
  mocks.isMobile.mockReturnValue(false)
  await i18n.changeLanguage('en')
  const view = render(<WorkbenchPage />)
  expect(mocks.syncTray.mock.lastCall?.[2].tooltip).toContain('Tasks running')
  await act(async () => { await i18n.changeLanguage('zh-CN') })
  expect(mocks.syncTray.mock.lastCall?.[2].tooltip).toContain('有任务运行中')
  view.unmount()
  await i18n.changeLanguage(previous)
})

test.each([false,true])('retired office deep link returns to workbench without office UI (mobile=%s)',mobile=>{
 mocks.isMobile.mockReturnValue(mobile)
 mocks.isNativeGatewayHost.mockReturnValue(false)
 window.history.replaceState({},'', '/office')
 render(<WorkbenchPage/>)
 expect(window.location.pathname).toBe('/')
 expect(screen.getByTestId(mobile?'mobile-layout':'desktop-layout')).toBeInTheDocument()
})

test('scheduled tasks stay on their page when a web viewport becomes narrow', async () => {
  mocks.isMobile.mockReturnValue(true)
  mocks.isNativeGatewayHost.mockReturnValue(false)
  window.history.replaceState({}, '', '/automations')
  render(<WorkbenchPage />)
  expect(await screen.findByTestId('mobile-scheduled-tasks')).toBeInTheDocument()
  expect(screen.queryByTestId('mobile-layout')).not.toBeInTheDocument()
  window.history.replaceState({}, '', '/')
})

test.each([
  '/tasks', '/automations', '/experts', '/personalization/profile', '/channels',
  '/workflows', '/group-chat', '/knowledge', '/knowledge-hub', '/memory', '/context',
])('keeps the active workbench tree while editing on %s across a breakpoint', path => {
  mocks.isMobile.mockReturnValue(false)
  mocks.isNativeGatewayHost.mockReturnValue(false)
  window.history.replaceState({}, '', path)
  const view = render(<WorkbenchPage />)
  try {
    const page = screen.getByTestId('desktop-layout')
    mocks.isMobile.mockReturnValue(true)
    view.rerender(<WorkbenchPage />)
    expect(screen.getByTestId('desktop-layout')).toBe(page)
    act(() => {
      window.history.replaceState({}, '', '/')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.getByTestId('mobile-layout')).toBeInTheDocument()
  } finally {
    view.unmount()
    window.history.replaceState({}, '', '/')
  }
})
