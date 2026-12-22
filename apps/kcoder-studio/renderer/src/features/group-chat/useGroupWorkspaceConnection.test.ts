import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_RUNTIME_WORK } from '@/features/workbench/workbenchCloudStatus'
import type { WorkbenchState } from '@/types/workbench'
import type { GroupCreateAttempt } from './GroupChatCreateDialog'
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

it('reconciles only the named creation request in the current workspace', () => {
  const { result } = renderHook(() => useGroupWorkspaceConnection(base, true))
  const scopeKey = result.current.scopeKey
  const draft: GroupCreateAttempt['draft'] = {
    charter: { topic: '', goal: '' }, members: [], author: 0, budget: {},
  }
  const first = { scopeKey, clientRequestId: 'first', draft }
  const second = { scopeKey, clientRequestId: 'second', draft }
  act(() => {
    result.current.saveCreation(scopeKey, first)
    result.current.saveCreation(scopeKey, second)
    result.current.saveCreation('another-scope', null, second.clientRequestId)
    result.current.saveCreation(scopeKey, first)
  })
  expect(result.current.pendingCreations).toEqual([first, second])
  act(() => result.current.saveCreation(scopeKey, null, first.clientRequestId))
  expect(result.current.pendingCreations).toEqual([second])
})
