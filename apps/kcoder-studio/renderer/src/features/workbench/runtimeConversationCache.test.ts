import { afterEach, describe, expect, test } from 'vitest'
import {
  applyRuntimeConversationAction,
  cacheRuntimeAnsweredRequestUserInputIds,
  cacheConversationScrollSnapshot,
  cacheConversationVirtualMeasurements,
  cacheRuntimeConversationMessages,
  cacheRuntimeConversationQueuedMessages,
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  discardRejectedFirstMessage,
  evictRuntimeConversation,
  evictRuntimeTargetConversations,
  getConversationScrollSnapshot,
  getConversationVirtualMeasurements,
  getRuntimeAnsweredRequestUserInputIds,
  getRuntimeConversationMessages,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuePaused,
} from './runtimeConversationCache'

const address = {
  deviceId: 'device-1',
  taskId: 'task-1',
  workspacePath: '/workspace/one',
}

describe('runtimeConversationCache', () => {
  afterEach(clearRuntimeConversationCacheForTests)

  test('a late pane snapshot cannot restore a rejected input or affect another target', () => {
    const rejected = {
      id: 'user-1', role: 'user', content: 'draft', status: 'done',
      createdAt: '2026-07-24T00:00:00.000Z',
    } as const
    const accepted = { ...rejected, id: 'user-2' }
    const peer = { ...address, deviceId: 'device-2' }
    discardRejectedFirstMessage(address, rejected.id)
    cacheRuntimeConversationMessages(address, [rejected, accepted])
    cacheRuntimeConversationMessages(peer, [rejected])
    expect(getRuntimeConversationMessages(address)).toEqual([accepted])
    expect(getRuntimeConversationMessages(peer)).toEqual([rejected])
    evictRuntimeTargetConversations(address.deviceId)
    cacheRuntimeConversationMessages(address, [rejected])
    expect(getRuntimeConversationMessages(address)).toEqual([rejected])
  })

  test('keeps transcript data independently from a mounted pane', () => {
    cacheRuntimeConversationMessages(address, [
      {
        id: 'user-1',
        role: 'user',
        content: 'hello',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    ])

    expect(getRuntimeConversationMessages(address)).toHaveLength(1)
  })

  test('uses device and task identity across normalized workspace paths', () => {
    cacheRuntimeConversationMessages(address, [
      {
        id: 'user-1',
        role: 'user',
        content: 'stable identity',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    ])

    expect(
      getRuntimeConversationMessages({
        ...address,
        workspacePath: '/workspace/normalized-path',
      })
    ).toHaveLength(1)
  })

  test('keeps answered request ids across a canonical device alias and evicts them with the task', () => {
    cacheRuntimeAnsweredRequestUserInputIds(address, new Set(['item:question-1']))

    expect(
      getRuntimeAnsweredRequestUserInputIds({ ...address, deviceId: 'canonical-device' })
    ).toEqual(new Set(['item:question-1']))

    evictRuntimeConversation({ ...address, deviceId: 'canonical-device' })
    expect(getRuntimeAnsweredRequestUserInputIds(address)).toEqual(new Set())
  })

  test('continues reducing assistant stream events while the pane is unmounted', () => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      taskId: 'task-1',
      subtaskId: 'subtask-1',
      shellType: 'Codex',
    })
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: 'subtask-1',
      content: 'background output',
    })

    expect(getRuntimeConversationMessages(address)).toMatchObject([
      {
        role: 'assistant',
        content: 'background output',
        status: 'streaming',
      },
    ])
  })

  test('bounds cached transcripts when many conversations are opened', () => {
    for (let index = 0; index <= 50; index += 1) {
      cacheRuntimeConversationMessages({ ...address, taskId: `task-${index}` }, [
        {
          id: `user-${index}`,
          role: 'user',
          content: `message ${index}`,
          status: 'done',
          createdAt: '2026-07-24T00:00:00.000Z',
        },
      ])
    }

    expect(getRuntimeConversationMessages({ ...address, taskId: 'task-0' })).toEqual([])
    expect(getRuntimeConversationMessages({ ...address, taskId: 'task-50' })).toHaveLength(1)
  })

  test('evicts transcript and view state immediately when a task is archived', () => {
    cacheRuntimeConversationMessages(address, [
      {
        id: 'user-1',
        role: 'user',
        content: 'archived content',
        status: 'done',
        createdAt: '2026-07-24T00:00:00.000Z',
      },
    ])
    cacheConversationScrollSnapshot('device-1:task-1', {
      distanceFromBottomPx: 240,
      pinnedToBottom: false,
    })
    cacheConversationVirtualMeasurements('device-1:task-1', [
      { index: 0, key: 'user-1', start: 0, end: 120, size: 120, lane: 0 },
    ])
    cacheRuntimeConversationQueuedMessages(address, [
      {
        id: 'queued-1',
        content: 'follow up',
        status: 'queued',
        createdAt: '2026-07-27T00:00:00.000Z',
      },
    ])
    cacheRuntimeConversationQueuePaused(address, true)

    evictRuntimeConversation(address)

    expect(getRuntimeConversationMessages(address)).toEqual([])
    expect(getRuntimeConversationQueuedMessages(address)).toEqual([])
    expect(getRuntimeConversationQueuePaused(address)).toBe(false)
    expect(getConversationScrollSnapshot('device-1:task-1')).toBeUndefined()
    expect(getConversationVirtualMeasurements('device-1:task-1')).toBeUndefined()
  })
})

test('account invalidation removes only its own transcript and queue', () => {
  const a = { deviceId: 'account', taskId: 'kcoder:account:a', workspacePath: '/same' }
  const b = { deviceId: 'other', taskId: 'kcoder:other:b', workspacePath: '/same' }
  const message = { id: 'private', role: 'user' as const, content: 'private', status: 'done' as const, createdAt: '2026-09-23' }
  cacheRuntimeConversationMessages(a, [message]); cacheRuntimeConversationMessages(b, [message])
  cacheRuntimeConversationQueuePaused(a, true); cacheRuntimeConversationQueuePaused(b, true)
  cacheRuntimeAnsweredRequestUserInputIds(a, new Set(['approval-a']))
  cacheRuntimeAnsweredRequestUserInputIds(b, new Set(['approval-b']))
  evictRuntimeTargetConversations('account')
  expect(getRuntimeConversationMessages(a)).toEqual([])
  expect(getRuntimeConversationQueuePaused(a)).toBe(false)
  expect(getRuntimeAnsweredRequestUserInputIds(a).size).toBe(0)
  expect(getRuntimeConversationMessages(b)).toEqual([message])
  expect(getRuntimeConversationQueuePaused(b)).toBe(true)
  expect(getRuntimeAnsweredRequestUserInputIds(b).has('approval-b')).toBe(true)
})
