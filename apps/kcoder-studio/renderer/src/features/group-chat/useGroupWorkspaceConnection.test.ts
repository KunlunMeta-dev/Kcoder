import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_RUNTIME_WORK } from '@/features/workbench/workbenchCloudStatus'
import type { WorkbenchState } from '@/types/workbench'
import {
  TARGET_SETTLE_FALLBACK_MS,
  useGroupWorkspaceConnection,
} from './useGroupWorkspaceConnection'

const base = {
  devices: [],
  currentProject: null,
  currentRuntimeTask: null,
  runtimeWork: null,
  selectedDeviceWorkspaceId: null,
  standaloneDeviceId: null,
  standaloneWorkspacePath: null,
  isBootstrapping: true,
} as unknown as WorkbenchState

describe('group workspace target settling', () => {
  afterEach(() => vi.useRealTimers())

  it('waits for bootstrap and the first runtime work listing before creating', () => {
    const { result, rerender } = renderHook(
      ({ state }) => useGroupWorkspaceConnection(state, true),
      { initialProps: { state: base } }
    )
    expect(result.current.settling).toBe(true)
    rerender({ state: { ...base, isBootstrapping: false } })
    expect(result.current.settling).toBe(true)
    rerender({
      state: {
        ...base,
        isBootstrapping: false,
        runtimeWork: EMPTY_RUNTIME_WORK,
      },
    })
    expect(result.current.settling).toBe(false)
    rerender({ state: { ...base, isBootstrapping: false, runtimeWork: null } })
    expect(result.current.settling).toBe(false)
  })

  it('stops waiting when the runtime work listing never arrives', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() =>
      useGroupWorkspaceConnection({ ...base, isBootstrapping: false }, true)
    )
    expect(result.current.settling).toBe(true)
    act(() => vi.advanceTimersByTime(TARGET_SETTLE_FALLBACK_MS))
    expect(result.current.settling).toBe(false)
  })
})
