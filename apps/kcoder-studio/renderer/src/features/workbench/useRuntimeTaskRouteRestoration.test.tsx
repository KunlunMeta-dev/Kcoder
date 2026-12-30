import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { buildRuntimeTaskRoute, navigateTo } from '@/lib/navigation'
import { useRuntimeTaskRouteRestoration } from './useRuntimeTaskRouteRestoration'
const { state, open } = vi.hoisted(() => ({
  state: { isBootstrapping: false, currentRuntimeTask: null as unknown, runtimeWork: null },
  open: vi.fn(async () => {}),
}))
vi.mock('./useWorkbench', () => ({ useWorkbench: () => ({ state, openRuntimeTask: open }) }))
beforeEach(() => {
  vi.clearAllMocks()
  state.currentRuntimeTask = null
  state.isBootstrapping = false
  state.runtimeWork = null
  window.history.replaceState({}, '', '/')
})
test('a new route opens an imported idle thread without a runtime-list update', async () => {
  renderHook(() => useRuntimeTaskRouteRestoration())
  expect(open).not.toHaveBeenCalled()
  act(() => navigateTo('/runtime-tasks?deviceId=target&taskId=kcoder%3Atarget%3AAb123'))
  await waitFor(() =>
    expect(open).toHaveBeenCalledExactlyOnceWith(
      { deviceId: 'target', taskId: 'kcoder:target:Ab123' },
      { navigate: false }
    )
  )
})
test('query-only navigation can replace an already selected conversation', async () => {
  window.history.replaceState({}, '', '/runtime-tasks?deviceId=target&taskId=old')
  state.currentRuntimeTask = { deviceId: 'target', taskId: 'old' }
  renderHook(() => useRuntimeTaskRouteRestoration())
  expect(open).not.toHaveBeenCalled()
  act(() => navigateTo('/runtime-tasks?deviceId=target&taskId=new'))
  await waitFor(() =>
    expect(open).toHaveBeenCalledExactlyOnceWith(
      { deviceId: 'target', taskId: 'new' },
      { navigate: false }
    )
  )
})

test('same-alias source navigation retains a canonical Native constraint during route restoration', async () => {
  const target = { deviceId: 'target', taskId: 'kcoder:target:same-id',
    expectedSessionAddress: { targetId: 'native-original', workspaceId: 'workspace-original', threadId: 'same-id' } }
  state.currentRuntimeTask = { deviceId: target.deviceId, taskId: target.taskId }
  window.history.replaceState({}, '', buildRuntimeTaskRoute(target))
  renderHook(() => useRuntimeTaskRouteRestoration())
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(target, { navigate: false }))
})
test('bootstrap waits and an already selected route does not reopen the session', async () => {
  window.history.replaceState({}, '', '/runtime-tasks?deviceId=target&taskId=one')
  state.isBootstrapping = true
  const hook = renderHook(() => useRuntimeTaskRouteRestoration())
  expect(open).not.toHaveBeenCalled()
  state.isBootstrapping = false
  state.currentRuntimeTask = { deviceId: 'target', taskId: 'one' }
  hook.rerender()
  expect(hook.result.current).toBeNull()
  expect(open).not.toHaveBeenCalled()
})

test('expert conversation deep links retain their page and exact workspace', async () => {
  window.history.replaceState(
    {},
    '',
    '/expert-conversations?deviceId=target&taskId=original&workspacePath=%2Fowned&expertId=expert'
  )
  renderHook(() => useRuntimeTaskRouteRestoration())
  await waitFor(() =>
    expect(open).toHaveBeenCalledExactlyOnceWith(
      { deviceId: 'target', taskId: 'original', workspacePath: '/owned' },
      { navigate: false }
    )
  )
  expect(window.location.pathname).toBe('/expert-conversations')
})

test('unrelated work-list updates do not replay a pending original task opening', async () => {
  window.history.replaceState({}, '', '/runtime-tasks?deviceId=target&taskId=pending')
  open.mockImplementationOnce(() => new Promise(() => {}))
  const hook = renderHook(() => useRuntimeTaskRouteRestoration())
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
  state.runtimeWork = { projects: [], chats: [] } as never
  hook.rerender()
  expect(open).toHaveBeenCalledTimes(1)
})

test('a provisional workspace cannot bind a bare Native link, even during a later list refresh', async () => {
  const { initialWorkbenchState, workbenchReducer } = await import('./workbenchReducer')
  const route = { deviceId: 'target', taskId: 'kcoder:target:shared' }
  const runtimeWork = { projects: [], totalTasks: 1, chats: [{
    deviceId: 'target', workspacePath: '/B', available: true, mapped: true,
    tasks: [{ taskId: route.taskId, runtime: 'kcoder', threadId: 'shared', title: 'Provisional',
      runtimeHandle: { threadId: 'shared', provider: 'not-verified' } }],
  }] }
  state.runtimeWork = runtimeWork as never
  window.history.replaceState({}, '', buildRuntimeTaskRoute(route))
  const hook = renderHook(() => useRuntimeTaskRouteRestoration())
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(route, { navigate: false }))
  hook.unmount()
  const refreshed = workbenchReducer({ ...initialWorkbenchState, currentRuntimeTask: route },
    { type: 'runtime_work_refreshed', runtimeWork })
  expect(refreshed.currentRuntimeTask).toBe(route)
  const verified = { ...route, threadId: 'shared', workspacePath: '/A' }
  const resolved = workbenchReducer(refreshed,
    { type: 'runtime_task_address_resolved', original: route, address: verified })
  expect(resolved.currentRuntimeTask).toEqual(verified)
})

test('an explicit expert link ignores metadata from a colliding workspace', async () => {
  const route = { deviceId: 'target', taskId: 'kcoder:target:shared', workspacePath: '/A' }
  state.runtimeWork = { projects: [], chats: [{ deviceId: 'target', workspacePath: '/B',
    tasks: [{ taskId: route.taskId, threadId: 'shared', runtimeHandle: { threadId: 'other' } }] }] } as never
  window.history.replaceState({}, '', '/expert-conversations?deviceId=target&taskId=kcoder%3Atarget%3Ashared&workspacePath=%2FA')
  renderHook(() => useRuntimeTaskRouteRestoration())
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(route, { navigate: false }))
})
