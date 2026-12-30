import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { TeamMethod, TeamRoot } from '@/kcoder/gateway/runtime/teamWork'
import {
  notifyAccountContextChange,
  updateVerifiedAccountContextScope,
} from '@/kcoder/accountContextEvents'
import { createPendingOperations } from './pendingOperations'

const mount = vi.hoisted(() => ({ appBasePath: '/g/private-gateway' }))
vi.mock('@/config/runtime', () => ({ getRuntimeConfig: () => mount }))
const root: TeamRoot = {
  deviceId: 'private-device',
  workspacePath: '/private-directory',
  threadId: 'private-thread',
  workId: 'private-work',
}
const intent = {
  method: 'team/start' as TeamMethod,
  requestId: 'd4fdcbc1-8b74-4b3a-9df3-3b483e94fc9d',
}
const other = {
  method: 'team/control' as TeamMethod,
  requestId: '51a373bf-2a37-454c-b9d9-5e01568e4449',
}
const owned = () => createPendingOperations(root, 'private-page')
beforeEach(() => {
  sessionStorage.clear()
  mount.appBasePath = '/g/private-gateway'
  updateVerifiedAccountContextScope(root.deviceId, 'private-profile')
})
afterEach(() => {
  vi.restoreAllMocks()
  notifyAccountContextChange(root.deviceId)
  sessionStorage.clear()
})

describe('unconfirmed team operation lookup', () => {
  test('a new page restores only lookup identifiers without leaking the original scope', () => {
    const local = vi.spyOn(Storage.prototype, 'setItem')
    expect(owned().put(intent)).toBe(true)
    expect(sessionStorage.length).toBe(1)
    const key = sessionStorage.key(0)!
    expect(key).toMatch(/^kcoder\.team-pending\.v1:[a-f0-9]{64}$/)
    expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(intent)
    expect(JSON.stringify(local.mock.calls)).not.toContain('private-')
    expect(local.mock.instances.every(store => store === sessionStorage)).toBe(true)
    expect(createPendingOperations({ ...root }, 'another-ui-epoch').get()).toEqual(intent)
  })
  test('verified accounts, mounts, targets, original threads, works and directories remain independent', () => {
    const original = owned()
    original.put(intent)
    for (const key of Object.keys(root)) {
      expect(
        createPendingOperations(
          { ...root, [key]: root[key as keyof TeamRoot] + '-changed' },
          'private-page'
        ).get()
      ).toBeUndefined()
    }
    mount.appBasePath = '/g/another'
    expect(original.get()).toBeUndefined()
    expect(owned().get()).toBeUndefined()
    mount.appBasePath = '/g/private-gateway'
    updateVerifiedAccountContextScope(root.deviceId, 'new-profile')
    expect(original.get()).toBeUndefined()
    expect(original.clear(intent)).toBe(false)
    expect(owned().get()).toBeUndefined()
    expect(owned().put(other)).toBe(true)
    updateVerifiedAccountContextScope(root.deviceId, 'private-profile')
    expect(owned().get()).toEqual(intent)
    expect(original.put(other)).toBe(false)
  })
  test('an unresolved receipt can only be cleared by its own method and id', () => {
    const store = owned()
    expect(store.put(intent)).toBe(true)
    expect(store.put(other)).toBe(false)
    expect(store.clear({ ...intent, method: 'team/control' })).toBe(false)
    expect(store.clear({ ...intent, requestId: other.requestId })).toBe(false)
    expect(store.get()).toEqual(intent)
    expect(store.clear(intent)).toBe(true)
    expect(owned().get()).toBeUndefined()
    expect(sessionStorage.length).toBe(0)
  })
  test('only the method and receipt id of a supported mutation may persist', () => {
    const store = owned()
    for (const method of [
      'team/start',
      'team/plan/save',
      'team/retry',
      'team/control',
      'team/review/record',
      'team/integration/check',
      'team/integration/feedback',
      'team/integration/accept',
      'team/integration/retain',
      'team/site/take',
      'team/site/return',
      'team/library/save',
      'team/knowledge/set',
    ] as const) {
      expect(store.put({ ...intent, method })).toBe(true)
      expect(store.clear({ ...intent, method })).toBe(true)
    }
    for (const bad of [
      { ...intent, method: 'team/plan/suggest' as const },
      { ...intent, method: 'team/list' as const },
      { ...intent, method: 'team/knowledge/read' as const },
      { ...intent, method: 'team/library/read' as const },
      { ...intent, method: 'team/library/save' as const, spec: { topic: 'private' } },
      { ...intent, method: 'team/knowledge/set' as const, query: 'private' },
      { ...intent, method: 'team/integration/retain' as const, token: 'grant' },
      { ...intent, requestId: 'private-session' },
      { ...intent, requestId: intent.requestId + '\n' },
      { ...intent, text: 'private-text' },
    ])
      expect(store.put(bad)).toBe(false)
    expect(sessionStorage.length).toBe(0)
  })
  test('corrupt or foreign values are ignored, with no claim about their outcome', () => {
    const store = owned()
    store.put(intent)
    const key = sessionStorage.key(0)!
    for (const raw of [
      '{',
      'null',
      '[]',
      JSON.stringify({ ...intent, method: 'team/worker/report' }),
      JSON.stringify({ ...intent, body: 'extra' }),
    ]) {
      sessionStorage.setItem(key, raw)
      expect(owned().get()).toBeUndefined()
    }
  })
  test('no verified profile means memory only, never restored across invalidation', () => {
    updateVerifiedAccountContextScope(root.deviceId, null)
    const store = owned()
    expect(store.put(intent)).toBe(true)
    expect(owned().get()).toEqual(intent)
    expect(sessionStorage.length).toBe(0)
    notifyAccountContextChange(root.deviceId)
    expect(store.get()).toBeUndefined()
    expect(owned().get()).toBeUndefined()
  })
  test('storage access denied does not lose the in-memory fence', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('denied')
    })
    const store = owned()
    expect(store.put(intent)).toBe(true)
    expect(owned().get()).toEqual(intent)
    expect(store.put(other)).toBe(false)
    expect(store.clear(intent)).toBe(true)
    expect(owned().get()).toBeUndefined()
  })
})

test('a later storage denial cannot turn an outstanding write into permission to repeat it', () => {
  updateVerifiedAccountContextScope(root.deviceId, 'verified-outbox')
  const store = owned()
  expect(store.put(intent)).toBe(true)
  const denied = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
    throw new DOMException('blocked')
  })
  expect(owned().get()).toEqual(intent)
  expect(owned().put(other)).toBe(false)
  expect(store.clear(intent)).toBe(false)
  denied.mockRestore()
  expect(store.clear(intent)).toBe(true)
  expect(owned().get()).toBeUndefined()
})
