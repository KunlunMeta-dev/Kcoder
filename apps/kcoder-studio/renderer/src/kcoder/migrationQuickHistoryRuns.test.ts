import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { notifyAccountContextChange } from './accountContextEvents'
import { readQuickHistoryRun, startQuickHistoryRun, subscribeQuickHistoryRuns } from './migrationQuickHistoryRuns'
import { migrationSourceRecoveryScope } from './migrationSourceTransferScope'
import type { GatewayServer } from './gatewayRpc'

const api = vi.hoisted(() => ({
  historyDiscover: vi.fn(),
  historyCreate: vi.fn(async () => { throw new Error('history_job_failed') }),
}))
vi.mock('./gatewayMigration', () => ({ createMigrationApi: () => api }))

const target: GatewayServer = {
  id: 'owned-migration-run',
  label: 'Fixture',
  description: '',
  runtime: 'kcoder',
  transport: 'local',
  workspacePath: '/work',
}
const workspace = target.workspacePath
const namespace = migrationSourceRecoveryScope(target)
const page = {
  catalogId: 'fixture-catalog',
  discoveryComplete: true,
  nextCursor: null,
  items: [{
    source: 'claude-code',
    sourceHandle: 'fixture-conversation',
    sourceSessionId: 'fixture-session',
    title: 'Original title',
    bytes: 123,
    importIssues: [],
  }],
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => notifyAccountContextChange(target.id))

function startPendingDiscovery() {
  let complete!: () => void
  api.historyDiscover.mockImplementationOnce(() => new Promise(resolve => {
    complete = () => resolve(page)
  }))
  startQuickHistoryRun(target, workspace, ['claude-code'], 'kcoder')
  expect(api.historyDiscover).toHaveBeenCalledOnce()
  return complete
}

test('the original queue starts the next Native job even with no dialog observer', async () => {
  const observe = vi.fn()
  const stopWatchingRuns = subscribeQuickHistoryRuns(observe)
  const finishDiscovery = startPendingDiscovery()
  const run = readQuickHistoryRun(namespace)!
  const stopWatchingRun = run.model.subscribe(observe)
  stopWatchingRuns()
  stopWatchingRun()
  finishDiscovery()
  await vi.waitFor(() => expect(run.model.getSnapshot().phase).toBe('complete'))
  expect(api.historyCreate).toHaveBeenCalledExactlyOnceWith({
    catalogId: page.catalogId,
    sourceHandle: page.items[0].sourceHandle,
    requestId: expect.any(String),
  })
  expect(readQuickHistoryRun(namespace)).toBe(run)
})

test('a reconfigured target cannot send a mutation from a retired queue', async () => {
  const finishDiscovery = startPendingDiscovery()
  window.dispatchEvent(new CustomEvent('kcoder:servers-changed', { detail: { targetId: target.id } }))
  finishDiscovery()
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  expect(readQuickHistoryRun(namespace)).toBeUndefined()
  expect(api.historyCreate).not.toHaveBeenCalled()
})
