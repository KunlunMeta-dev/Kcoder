import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { applyInputDelivery } from '@/features/workbench/inputDelivery'
import { clearRuntimeConversationCacheForTests, runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import i18n from '@/i18n'
import { notifyAccountContextChange } from '@/kcoder/accountContextEvents'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { usePaneState } from './usePaneState'

const draft = vi.hoisted(() => ({ input: '', setInput: vi.fn() }))

vi.mock('@/features/workbench/useWorkbench', () => ({
  useWorkbenchPaneContext: () => ({ projectChat: draft }),
}))
vi.mock('@/features/workbench/runtimeTaskLifecycle', () => ({
  useRuntimeTaskLifecycle: () => null,
  useRuntimeTaskLifecycleStore: () => ({}),
}))

const address = { deviceId: 'delivery-target', taskId: 'delivery-task' }
const pending: RuntimePaneQueuedMessage = {
  id: 'original-input',
  content: 'First input',
  status: 'unknown',
  createdAt: '2026-12-09T00:00:00.000Z',
  ownerKey: runtimeConversationKey(address),
}

afterEach(() => clearRuntimeConversationCacheForTests())

test('draft edits preserve the delivery warning until the original input is confirmed', () => {
  const pane = renderHook(() => usePaneState({ currentRuntimeTask: address, channelInboxVisible: false }))
  act(() => pane.result.current.setQueuedMessages([pending]))
  const notice = i18n.t('common:input_delivery.unconfirmed_notice')
  expect(pane.result.current.error).toBe(notice)

  act(() => pane.result.current.setInput('x'))
  expect(draft.setInput).toHaveBeenLastCalledWith('x')
  expect(pane.result.current.error).toBe(notice)
  act(() => pane.result.current.setQueuedMessages(rows =>
    applyInputDelivery(rows, 'unrelated-input', { status: 'completed', turnId: 'other-turn' })
  ))
  expect(pane.result.current.error).toBe(notice)

  act(() => pane.result.current.setQueuedMessages(rows =>
    applyInputDelivery(rows, pending.id, { status: 'running', turnId: 'accepted-turn' })
  ))
  expect(pane.result.current.error).toBeNull()
})

test('draft edits clear validation errors while an unrelated RPC result remains unresolved', () => {
  const pane = renderHook(() => usePaneState({ currentRuntimeTask: address, channelInboxVisible: false }))
  act(() => pane.result.current.setDraftValidationError('Draft is empty'))
  act(() => pane.result.current.setInput('x'))
  expect(pane.result.current.error).toBeNull()

  const timeout = i18n.t('common:rpcUnknownOutcomeTimeout')
  act(() => pane.result.current.setError(timeout))
  act(() => pane.result.current.setInput('xy'))
  expect(pane.result.current.error).toBe(timeout)

  act(() => notifyAccountContextChange(address.deviceId))
  act(() => pane.result.current.setError(timeout))
  expect(pane.result.current.error).toBeNull()
})
