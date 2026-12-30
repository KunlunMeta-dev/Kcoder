import { act, renderHook } from '@testing-library/react'
import { expect, test } from 'vitest'
import { knowledgeServerDraftControls, useKnowledgeServerDraftStore } from './knowledgeServerDraft'

test('initial selection belongs to one draft and only its acknowledged snapshot is consumed', () => {
  const { result } = renderHook(useKnowledgeServerDraftStore)
  const target = { serverId: 'ssh-a', ownerKey: 'account-a/workspace-a', taskId: null, threadId: null, isCurrent: () => true }
  const get = (key = 'blank:1', projectId = 1, owner = target) =>
    knowledgeServerDraftControls(owner, key, projectId, 2, result.current)
  const scopes = [{ connectionId: 'conn', workspaceId: 'ws', kbIds: ['handbook'] }]
  act(() => get().target?.onDraftSelectionChange?.(scopes))
  const sent = get()
  expect(sent.initialSelection).toEqual({ deviceId: 'ssh-a', selection: scopes })
  expect(get('blank:2').initialSelection).toBeUndefined()
  expect(get('blank:1', 3).initialSelection).toBeUndefined()
  expect(get('blank:1', 1, { ...target, ownerKey: 'account-b/workspace-b' }).initialSelection).toBeUndefined()
  const edited = [{ ...scopes[0], kbIds: ['release'] }]
  act(() => get().target?.onDraftSelectionChange?.(edited))
  act(() => sent.consume?.())
  expect(get().initialSelection?.selection).toEqual(edited)
  const accepted = get()
  act(() => accepted.consume?.())
  expect(get().initialSelection).toBeUndefined()
})
