import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/api'
import { useGroupPlanTaskService } from './useGroupPlanTaskService'

const workbench = vi.hoisted(() => ({
  services: {}, state: { defaultTeam: { id: 7 } },
  openRuntimeTask: vi.fn(async () => {}), refreshWorkLists: vi.fn(async () => {}),
}))
vi.mock('@/features/workbench/useWorkbench', () => ({ useWorkbench: () => workbench }))
vi.mock('@/features/workbench/workbenchServices', () => ({
  createExecutorClientForWorkbenchServices: () => ({ runtime: { createRuntimeTask: vi.fn() } }),
}))
afterEach(() => vi.clearAllMocks())

it('opens the accepted task without waiting for a slow work list refresh', async () => {
  let release!: () => void
  workbench.refreshWorkLists.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const address: RuntimeTaskAddress = { deviceId: 'local', taskId: 'kcoder:local:accepted', workspacePath: '/owned' }
  const { result } = renderHook(useGroupPlanTaskService)
  const opening = result.current!.openTask(address)
  try {
    expect(workbench.openRuntimeTask).toHaveBeenCalledWith(address)
  } finally {
    // Finish this test's owned refresh even when the regression assertion fails.
    await Promise.resolve()
    release?.()
    await opening
  }
})

it('keeps an opened task available when its work list refresh fails', async () => {
  workbench.refreshWorkLists.mockRejectedValueOnce(new Error('Owned list is unavailable'))
  const address: RuntimeTaskAddress = { deviceId: 'local', taskId: 'kcoder:local:accepted', workspacePath: '/owned' }
  const { result } = renderHook(useGroupPlanTaskService)
  await result.current!.openTask(address)
  expect(workbench.openRuntimeTask).toHaveBeenCalledWith(address)
  expect(workbench.refreshWorkLists).toHaveBeenCalledOnce()
})
