import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { RuntimeTaskAddress, RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import type { RuntimePaneTranscript } from '@/types/workbench'
import { RuntimeTaskLifecycleStore } from './RuntimeTaskLifecycleStore'
import { getRuntimeTaskLifecycleKey } from './RuntimeTaskMachine'
import { projectRuntimeAcceptanceActivity, runtimeWorkActivityWatermark, stampRuntimeWorkSnapshot } from './workListProjection'

test('accepted native activity preserves active, terminal and unknown observations', () => {
  for (const state of ['queued', 'running', 'waiting_for_user'] as const)
    expect(projectRuntimeAcceptanceActivity({ running: false }, state)).toEqual({ running: true })
  for (const state of ['completed', 'failed', 'cancelled'] as const)
    expect(projectRuntimeAcceptanceActivity({ running: true }, state)).toEqual({ running: false })
  const previous = { running: true }
  expect(projectRuntimeAcceptanceActivity(previous, 'outcome_unknown')).toBe(previous)
})

const address: RuntimeTaskAddress = {
  deviceId: 'local-device',
  taskId: 'task-1',
  workspacePath: '/repo/Wegent',
}

test('keeps the monotonic wait with the exact local submission and accepted turn', () => {
  const store = new RuntimeTaskLifecycleStore('local-wait')
  const otherConversation = { ...address, taskId: 'other' }
  const otherTarget = { ...address, deviceId: 'other-target' }
  const wait = { clientMessageId: 'local-input', startedAt: 0 }
  store.sendRequested(address, wait)
  expect(store.getTask(address)?.turn.localWait).toEqual(wait)
  expect(store.getTask(otherConversation)).toBeNull()
  expect(store.getTask(otherTarget)).toBeNull()

  store.turnStarted(address, 'own-turn')
  store.sendAccepted(address, { ...wait, clientMessageId: 'old-input', turnId: 'own-turn' })
  store.sendRejected(address, 'old-input')
  expect(store.getTask(address)?.turn.localWait).toEqual(wait)
  store.sendAccepted(address, { ...wait, turnId: 'own-turn' })
  store.turnSettled(address, 'old-turn')
  expect(store.getTask(address)?.turn.localWait).toEqual({ ...wait, turnId: 'own-turn' })

  store.turnSettled(address, 'own-turn')
  store.sendAccepted(address, { ...wait, turnId: 'own-turn' })
  expect(store.getTask(address)?.turn.localWait).toBeUndefined()
  store.turnStarted(address, 'other-client-turn')
  expect(store.getTask(address)?.turn.localWait).toBeUndefined()
})

test('binds a new conversation wait to its canonical turn when that turn started before the receipt', () => {
  const store = new RuntimeTaskLifecycleStore('local-wait-alias')
  const canonical = { ...address, taskId: 'canonical' }
  const wait = { clientMessageId: 'initial-input', startedAt: 25 }
  store.sendRequested(address, wait)
  store.turnStarted(canonical, 'first-turn')
  store.rename(address, canonical)
  store.sendAccepted(canonical, { ...wait, turnId: 'first-turn' })
  expect(store.getTask(address)).toBeNull()
  expect(store.getTask(canonical)?.turn.localWait).toEqual({ ...wait, turnId: 'first-turn' })
})

function task(overrides: Partial<RuntimeTaskSummary> = {}): RuntimeTaskSummary {
  return {
    taskId: address.taskId,
    workspacePath: address.workspacePath ?? '',
    title: 'Task',
    runtime: 'codex',
    running: false,
    continuable: true,
    ...overrides,
  }
}

function runtimeWork(summary: RuntimeTaskSummary): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { key: 'project-1', id: 1, name: 'Wegent' },
        deviceWorkspaces: [
          {
            deviceId: address.deviceId,
            available: true,
            workspacePath: address.workspacePath ?? '',
            tasks: [summary],
          },
        ],
      },
    ],
    chats: [],
    totalTasks: 1,
  }
}

function transcript(overrides: Partial<RuntimePaneTranscript> = {}): RuntimePaneTranscript {
  return {
    taskId: address.taskId,
    messages: [],
    ...overrides,
  }
}

describe('RuntimeTaskLifecycleStore', () => {
  beforeEach(() => localStorage.clear())

  test.each(['done', 'complete', 'completed'])('a prior %s directory snapshot cannot end a pending or accepted turn before its started event', status => {
    const previous = stampRuntimeWorkSnapshot(runtimeWork(task({ running: false, status })), runtimeWorkActivityWatermark())
    const store = new RuntimeTaskLifecycleStore('receipt-before-started')
    store.syncRuntimeWork(previous)
    store.sendRequested(address)
    store.syncRuntimeWork(previous)
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
    store.sendAccepted(address)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
    store.syncRuntimeWork(previous)
    expect(store.getTask(address)?.derived.isBusy).toBe(true)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
    store.turnStarted(address, 'original-turn')
    store.turnSettled(address, 'original-turn')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('restores unread tasks after an earlier partial work list', () => {
    const first = { ...address, taskId: 'not-yet-loaded' }
    const second = { ...address, taskId: 'also-not-loaded' }
    const peer = { ...address, deviceId: 'peer-target' }
    const key = 'kcoder.runtimeTaskLifecycle.test.unread.v1'
    const legacyKey = 'wework.runtimeTaskLifecycle.test.unread.v1'
    const legacyUnread = JSON.stringify([first, second, peer].map(getRuntimeTaskLifecycleKey))
    localStorage.setItem(legacyKey, legacyUnread)
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ taskId: 'already-loaded' })))
    expect(localStorage.getItem(key)).toBeNull()
    store.syncRuntimeWork(runtimeWork(task({ taskId: first.taskId })))
    expect(store.getTask(first)?.derived.shouldShowUnread).toBe(true)
    store.removeTarget(address.deviceId)
    expect(localStorage.getItem(key)).toBe(JSON.stringify([getRuntimeTaskLifecycleKey(peer)]))
    expect(localStorage.getItem(legacyKey)).toBe(legacyUnread)

    const reopened = new RuntimeTaskLifecycleStore('test')
    reopened.syncRuntimeWork(runtimeWork(task({ taskId: first.taskId })))
    expect(reopened.getTask(first)?.derived.shouldShowUnread).toBe(false)
    reopened.removeTarget(peer.deviceId)
    expect(localStorage.getItem(key)).toBe('[]')
  })

  test('routes executor snapshots to the matching task machine', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))

    expect(store.getTask(address)?.execution).toMatchObject({
      known: true,
      running: true,
      phase: 'running',
    })
    expect(store.getSnapshot().runningTaskKeys).toEqual(
      new Set([getRuntimeTaskLifecycleKey(address)])
    )
  })

  test('owns optimistic send, accepted, stream, and settled turn transitions', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task()))

    store.sendRequested(address)
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
    expect(store.getTask(address)?.derived.isRunning).toBe(true)

    store.sendAccepted(address)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')

    store.turnStarted(address)
    expect(store.getTask(address)?.turn.phase).toBe('streaming')

    store.turnSettled(address)
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isRunning).toBe(false)
  })

  test('does not regress a stream that starts before the create acknowledgement', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.sendAccepted(address)

    expect(store.getTask(address)?.turn.phase).toBe('streaming')
    expect(store.getTask(address)?.derived.isThinking).toBe(false)
  })

  test('ignores a send acknowledgement arriving after the response has completed', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.sendRequested(address)
    store.turnStarted(address)
    store.turnSettled(address)
    store.sendAccepted(address)
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    store.sendRequested(address)
    store.sendAccepted(address)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
  })

  test('does not clear an optimistic send from a transcript without executor state', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncTranscript(address, transcript())

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
  })

  test('does not reopen a completed turn when an idle snapshot precedes the late send acknowledgement', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.sendRequested(address)
    store.turnStarted(address)
    store.turnSettled(address)
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendAccepted(address)

    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)

    store.sendRequested(address)
    store.sendAccepted(address)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
    store.turnStarted(address)
    store.executorStarted(address)
    expect(store.getTask(address)?.turn.phase).toBe('streaming')
  })

  test('does not clear an in-flight send from an early idle transcript', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncTranscript(address, transcript({ running: false }), {
      preserveActiveTurn: true,
    })

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.turn.phase).toBe('submitting')

    store.sendAccepted(address)
    store.syncTranscript(address, transcript({ running: false }), {
      preserveActiveTurn: true,
    })

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')
  })

  test('does not let a late optimistic task upsert replace confirmed idle execution', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.sendRequested(address)
    store.turnStarted(address)
    store.turnSettled(address)
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.syncRuntimeWork(runtimeWork(task({ running: true, optimistic: true })))
    store.sendAccepted(address)

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('does not clear an active send because a transcript contains historical settled output', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.syncTranscript(
      address,
      transcript({
        messages: [
          {
            id: 'historical-assistant',
            role: 'assistant',
            content: 'Earlier response',
            status: 'done',
          },
        ],
      }),
      { preserveActiveTurn: true }
    )

    expect(store.getTask(address)?.execution.phase).toBe('starting')
    expect(store.getTask(address)?.turn.phase).toBe('submitting')
  })

  test('settles the current turn when a stale running snapshot already contains its completed output', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendAccepted(address)
    store.syncTranscript(
      address,
      transcript({
        running: true,
        messages: [
          {
            id: 'current-assistant',
            role: 'assistant',
            content: 'Completed response',
            status: 'done',
          },
        ],
      }),
      { settlesActiveTurn: true }
    )

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('does not resurrect a turn settled by the live stream from a late running transcript', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.turnSettled(address)
    store.syncTranscript(
      address,
      transcript({
        running: true,
        messages: [
          {
            id: 'current-assistant',
            role: 'assistant',
            content: 'Completed response',
            status: 'done',
          },
        ],
      })
    )

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.derived.isBusy).toBe(false)
  })

  test('keeps an executor-confirmed stream when the original send transport rejects late', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.sendRejected(address)

    expect(store.getTask(address)?.execution.phase).toBe('running')
    expect(store.getTask(address)?.turn.phase).toBe('streaming')
  })

  test('returns an unconfirmed optimistic send to idle when its transport rejects', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.sendRejected(address)

    expect(store.getTask(address)?.execution.phase).toBe('idle')
    expect(store.getTask(address)?.turn.phase).toBe('idle')
  })

  test('does not let a stale idle transcript override a live streaming turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.syncTranscript(
      address,
      transcript({
        running: false,
        messages: [{ id: 'assistant-1', role: 'assistant', content: '', status: 'streaming' }],
      }),
      { preserveActiveTurn: true }
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('running')
    expect(snapshot?.turn.phase).toBe('streaming')
    expect(snapshot?.derived.isTurnActive).toBe(true)
  })

  test('treats an explicit executor snapshot as authoritative over a live turn', () => {
    const store = new RuntimeTaskLifecycleStore('test')

    store.sendRequested(address)
    store.turnStarted(address)
    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done' })))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isThinking).toBe(false)
  })

  test('keeps task execution running across an active Goal turn gap', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: true, goalStatus: 'active', status: 'active' }))
    )

    store.turnStarted(address)
    store.turnSettled(address)

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(true)
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isThinking).toBe(false)
    expect(snapshot?.derived.shouldShowUnread).toBe(false)
  })

  test('does not reconstruct running from an active Goal after renderer restart', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(
      runtimeWork(task({ running: false, goalStatus: 'active', status: 'active' }))
    )

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.running).toBe(false)
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.shouldShowUnread).toBe(false)
  })

  test('preserves a known Goal status when a later executor snapshot omits it', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: undefined })))

    expect(store.getTask(address)?.goalStatus).toBe('active')
  })

  test('ignores stale snapshots while an optimistic start awaits executor confirmation', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    expect(store.getTask(address)?.execution.running).toBe(true)
    expect(store.getTask(address)?.turn.phase).toBe('awaiting')

    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    expect(store.getTask(address)?.execution.running).toBe(true)
  })

  test('settles the active turn when an authoritative terminal snapshot is idle', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    store.sendRequested(address)
    store.sendAccepted(address)

    store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'failed' })))

    const snapshot = store.getTask(address)
    expect(snapshot?.execution.phase).toBe('idle')
    expect(snapshot?.turn.phase).toBe('idle')
    expect(snapshot?.derived.isBusy).toBe(false)
    expect(snapshot?.derived.isThinking).toBe(false)
  })

  test('ignores stale running snapshots after a terminal transition until idle is confirmed', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.executorSettled(address)

    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    expect(store.getTask(address)?.execution.running).toBe(false)

    store.syncRuntimeWork(runtimeWork(task({ running: false })))
    expect(store.getTask(address)?.execution.running).toBe(false)
  })

  test('a newly observed peer turn can follow settlement without an intermediate idle snapshot', () => {
    const store = new RuntimeTaskLifecycleStore('peer-after-settlement')
    const runSummary = { mainTurn: 'running' as const, pendingApprovals: 0, pendingQuestions: 0,
      activeJobs: 0, tasksPending: 0, tasksRunning: 0, pendingFollowups: 0, pendingGoals: 0 }
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    const oldRead = stampRuntimeWorkSnapshot(runtimeWork(task({ running: true, runSummary })), runtimeWorkActivityWatermark())
    store.executorSettled(address)
    store.syncRuntimeWork(oldRead)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
    const newRead = stampRuntimeWorkSnapshot(runtimeWork(task({ running: true, runSummary })), runtimeWorkActivityWatermark())
    store.syncRuntimeWork(newRead)
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
    expect(store.getTask(address)?.derived.canSend).toBe(false)
    store.syncRuntimeWork(stampRuntimeWorkSnapshot(runtimeWork(task({ running: false })), runtimeWorkActivityWatermark()))
    expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
  })

  test('marks only background non-Goal completion unread and clears it when opened', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    store.executorSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)

    store.setCurrentTask(address)
    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)
  })

  test('never marks an active Goal turn gap unread', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))
    store.turnStarted(address)
    store.turnSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(false)
  })

  test('migrates optimistic lifecycle state when the executor resolves a new task identity', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const resolved = { ...address, taskId: 'resolved-task' }
    store.sendRequested(address)

    store.rename(address, resolved)
    store.sendAccepted(resolved)

    expect(store.getTask(address)).toBeNull()
    expect(store.getTask(resolved)?.execution.running).toBe(true)
    expect(store.getTask(resolved)?.turn.phase).toBe('awaiting')
  })

  test('a disposed temporary send stays settled after a late canonical acknowledgment', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const resolved = { ...address, taskId: 'temporary-child' }
    store.sendRequested(address)
    store.executorSettled(address)
    store.turnSettled(address)
    store.rename(address, resolved)
    store.sendAccepted(resolved)
    expect(store.getSnapshot().runningTaskKeys.size).toBe(0)
    expect(store.getTask(resolved)?.derived.isBusy).toBe(false)
  })

  test('migrates Goal status when the executor resolves a new task identity', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const resolved = { ...address, taskId: 'resolved-task' }
    store.syncRuntimeWork(runtimeWork(task({ running: true, goalStatus: 'active' })))

    store.rename(address, resolved)

    expect(store.getTask(address)).toBeNull()
    expect(store.getTask(resolved)?.goalStatus).toBe('active')
    expect(store.getTask(resolved)?.execution.running).toBe(true)
  })

  test('migrates a pending send into a canonical task known only from an optimistic list row', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const resolved = { ...address, taskId: 'resolved-task' }
    store.sendRequested(address)
    store.syncRuntimeWork(
      runtimeWork(task({ taskId: resolved.taskId, running: true, optimistic: true }))
    )
    store.rename(address, resolved)
    store.sendAccepted(resolved)

    expect(store.getTask(resolved)?.turn.phase).toBe('awaiting')
    expect(store.getTask(resolved)?.derived.isBusy).toBe(true)
  })

  test.each(['streaming', 'completed'] as const)(
    'preserves canonical %s events received before optimistic task identity resolution',
    phase => {
      const store = new RuntimeTaskLifecycleStore('test')
      const resolved = { ...address, taskId: 'resolved-task' }
      store.sendRequested(address)
      store.turnStarted(resolved)
      if (phase === 'completed') {
        store.turnSettled(resolved)
        store.syncRuntimeWork(runtimeWork(task({ taskId: resolved.taskId, running: false })))
      }
      store.syncRuntimeWork(
        runtimeWork(task({ taskId: resolved.taskId, running: true, optimistic: true }))
      )

      store.rename(address, resolved)
      store.sendAccepted(resolved)

      expect(store.getTask(address)).toBeNull()
      expect(store.getTask(resolved)?.turn.phase).toBe(phase === 'completed' ? 'idle' : 'streaming')
      expect(store.getTask(resolved)?.derived.isBusy).toBe(phase !== 'completed')
    }
  )

  test('notifies subscribers even when unread persistence fails', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    const listener = vi.fn()
    store.subscribe(listener)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })

    store.executorSettled(address)

    expect(store.getTask(address)?.derived.shouldShowUnread).toBe(true)
    expect(listener).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledOnce()
    setItem.mockRestore()
    warn.mockRestore()
  })

  test('does not rewrite unchanged unread persistence on unrelated lifecycle events', () => {
    const store = new RuntimeTaskLifecycleStore('test')
    store.syncRuntimeWork(runtimeWork(task({ running: true })))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    store.executorSettled(address)
    store.goalStatusReceived(address, 'paused')

    expect(setItem).toHaveBeenCalledOnce()
    setItem.mockRestore()
  })
})

test('a late completion from another turn cannot stop the current sidebar activity', () => {
  const store = new RuntimeTaskLifecycleStore('scoped-running-test')
  store.turnStarted(address, 'new-turn')
  store.turnSettled(address, 'old-turn')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  store.turnSettled(address, 'task-1-context-compact')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  store.turnSettled(address, 'new-turn')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
})

test('cached done snapshots do not hide a live turn and completion still settles it', () => {
  const store = new RuntimeTaskLifecycleStore('live-snapshot-test')
  store.turnStarted(address, 'live-turn')
  store.syncRuntimeWork(runtimeWork(task({ running: false, status: 'done' })))
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  store.turnSettled(address, 'live-turn')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
})

test('sidebar activity spans background work after the parent turn ends', () => {
  const store = new RuntimeTaskLifecycleStore('background-running-test')
  store.turnStarted(address, 'parent')
  store.backgroundActivity(address, 'child-a', 'running')
  store.backgroundActivity(address, 'child-b', 'running')
  store.turnSettled(address, 'parent')
  expect(store.getTask(address)?.execution.phase).toBe('running')
  store.syncTranscript(address, { messages: [], running: false } as RuntimePaneTranscript)
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  store.backgroundActivity(address, 'child-a', 'completed')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  store.backgroundActivity(address, 'child-b', 'paused')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
})

test('late activity cannot reopen a completed turn or replace a newer turn', () => {
  const store = new RuntimeTaskLifecycleStore('late-activity')
  store.turnStarted(address, 'new')
  store.turnActivity(address, 'old')
  store.turnSettled(address, 'new')
  store.turnActivity(address, 'new')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
})

test('replacing the runtime clears background work belonging to the old process', () => {
  const store = new RuntimeTaskLifecycleStore('replaced-background')
  store.backgroundActivity(address, 'child', 'running')
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(true)
  store.resetBackgroundActivity(address)
  expect(store.getTask(address)?.derived.shouldShowSidebarRunning).toBe(false)
})

test('completion in the selected conversation remains unread while the window is unfocused', () => {
  const store = new RuntimeTaskLifecycleStore('unfocused-completion')
  store.setCurrentTask(address)
  store.setWindowFocused(false)
  store.syncRuntimeWork(runtimeWork(task({ running: true })))
  store.executorSettled(address)
  expect(store.getSnapshot().unreadTaskKeys.size).toBe(1)
  store.syncRuntimeWork(runtimeWork(task({ running: false })))
  expect(store.getSnapshot().unreadTaskKeys.size).toBe(1)
  store.setWindowFocused(true)
  expect(store.getSnapshot().unreadTaskKeys.size).toBe(0)
})

test('focusing a different conversation does not clear unread results elsewhere', () => {
  const store = new RuntimeTaskLifecycleStore('different-completion')
  store.setCurrentTask({...address,taskId:'another-task'})
  store.setWindowFocused(false)
  store.syncRuntimeWork(runtimeWork(task({ running: true })))
  store.executorSettled(address)
  store.setWindowFocused(true)
  expect(store.getSnapshot().unreadTaskKeys.size).toBe(1)
  store.markRead(address)
  expect(store.getSnapshot().unreadTaskKeys.size).toBe(0)
})


test.each(['active', 'paused', 'complete', null] as const)(
  'unchanged %s Goal status preserves the published snapshot without unread-storage work', status => {
    const store = new RuntimeTaskLifecycleStore('goal-status-publication')
    store.goalStatusReceived(address, status)
    expect(store.getSnapshot().tasks.get(getRuntimeTaskLifecycleKey(address))?.goalStatus).toBe(status)
    const snapshot = store.getSnapshot(), listener = vi.fn()
    const stop = store.subscribe(listener)
    const reads = vi.spyOn(Storage.prototype, 'getItem')
    try {
      for (let index = 0; index < 100; index++) store.goalStatusReceived(address, status)
      expect(store.getSnapshot()).toBe(snapshot)
      expect(listener).not.toHaveBeenCalled()
      expect(reads).not.toHaveBeenCalled()
      store.goalStatusReceived({ ...address, deviceId: 'peer-device' }, status)
      store.goalStatusReceived({ ...address, taskId: 'peer-task' }, status)
      expect(listener).toHaveBeenCalledTimes(2)
      expect(store.getSnapshot().tasks.size).toBe(3)
    } finally { stop(); reads.mockRestore() }
  }
)
