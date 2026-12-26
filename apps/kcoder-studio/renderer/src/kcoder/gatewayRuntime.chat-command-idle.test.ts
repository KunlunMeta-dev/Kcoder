import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { GatewayRuntimeCore } from './gateway/runtime/core'
import { InstalledGatewayRuntime } from './gateway/install/runtime'
import { FakeGatewayClient, localGatewayServer } from './gatewayRuntime.test-support'
import { requestNativeMigration } from './gatewayMigration'
import { withContinuationSourceClient } from './gatewayMigrationContinuationSource'
import { notifyAccountContextChange } from './accountContextEvents'
import { runtimeProjectKey, type GatewayTask } from './gateway/runtime/contracts'
import type { GatewayServer } from './gatewayRpc'

const chat = 'C:\\Users\\qa\\Documents\\KCoder\\2026-12-12\\new-chat-abc12345'
const delay = 60_000
const runtimes: GatewayRuntimeCore[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.disposeAsync()
  vi.useRealTimers()
})

function fixture(Runtime = GatewayRuntimeCore, overrides?: Partial<GatewayServer>, path = chat) {
  const server = localGatewayServer({ workspacePath: 'C:\\default', ...overrides })
  const clients: ChatClient[] = []
  class ChatClient extends FakeGatewayClient {
    initializedWorkspacePath = path
    diagnosticConnection = { targetId: server.id, connectionId: String(clients.length) }
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      if (method === 'migration/history/continuation/source') {
        this.requests.push({ method, params })
        return { source: null } as T
      }
      return super.request<T>(method, params)
    }
    requestOnConnection<T>(id: string, method: string, params?: Record<string, unknown>) {
      expect(id).toBe(this.diagnosticConnection.connectionId)
      if (method === 'thread/expert') return Promise.resolve({ threadId: 't1' } as T)
      return this.request<T>(method, params)
    }
  }
  const runtime = new Runtime('fixture', {
    loadServers: async () => [server],
    createClient: () => {
      const client = new ChatClient(null)
      client.threadResumeSupported = true
      clients.push(client)
      return client
    },
  })
  runtimes.push(runtime)
  const task: GatewayTask = {
    serverId: server.id, workspacePath: path, taskId: 'kcoder:local:t1', threadId: 't1',
    runtimeHandle: { threadId: 't1' }, title: 'Fixture', createdAt: 1, updatedAt: 2,
    runtime: 'kcoder', persisted: true, running: false, runActivity: 'idle',
    projectKey: runtimeProjectKey(server.id),
  }
  runtime.tasks.set(task.taskId, task)
  runtime.taskByThread.set(runtime.threadKey(task.serverId, task.threadId), task.taskId)
  const git = (command_key = 'git_branch') => runtime.request('device.execute_command',
    { deviceId: server.id, path, command_key })
  const models = () => runtime.request('runtime.models.list', { deviceId: server.id, workspacePath: path })
  return { server, runtime, clients, task, git, models }
}

describe.each([
  { name: 'source', Runtime: GatewayRuntimeCore },
  { name: 'installed', Runtime: InstalledGatewayRuntime },
])('standalone command ownership $name', ({ Runtime }) => {
  test('keeps a warm socket through rapid navigation and retires only its own idle observation', async () => {
    const f = fixture(Runtime)
    await Promise.all([f.git(), f.models()])
    await vi.advanceTimersByTimeAsync(delay - 1)
    await f.git('git_is_worktree')
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(f.clients).toHaveLength(1)
    expect(f.clients[0].closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.clients[0].closed).toBe(true)
    expect(f.runtime.commandClientByServer.size).toBe(0)
    expect(f.runtime.connectionsByClient.size).toBe(0)
    expect(f.runtime.tasks.get(f.task.taskId)).toBe(f.task)
    await f.models()
    expect(f.clients).toHaveLength(2)
  })
})

test('source reads keep no execution authority and delayed or repeated calls cannot dispatch', async () => {
  const f = fixture()
  const params = { deviceId: f.server.id, method: 'migration/history/continuation/source',
    workspacePath: chat, params: { threadId: f.task.threadId } }
  await expect(requestNativeMigration.call(f.runtime, params)).resolves.toEqual({ source: null })
  let late!: () => Promise<unknown>
  await withContinuationSourceClient(f.runtime, f.server, params, undefined, async ({ client }) => {
    late = () => client.request(params.method, params.params)
    await expect(client.request(params.method, { threadId: 'another' })).rejects.toThrow()
  })
  await expect(late()).rejects.toThrow()
  await withContinuationSourceClient(f.runtime, f.server, params, undefined, async ({ client }) => {
    await client.request(params.method, params.params)
    await expect(client.request(params.method, params.params)).rejects.toThrow()
  })
  await f.git()
  await f.models()
  expect(f.clients).toHaveLength(1)
  expect(f.clients[0].requests.filter(row => row.method === params.method)).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(delay)
  expect(f.clients[0].closed).toBe(true)
})

test('abort retires the caller before the outstanding wire read settles', async () => {
  const f = fixture()
  await f.git()
  const wire = Promise.withResolvers<never>()
  const started = Promise.withResolvers<void>()
  vi.spyOn(f.clients[0], 'requestOnConnection').mockImplementationOnce(() => {
    started.resolve()
    return wire.promise
  })
  const read = f.runtime.withWorkspaceReadClient(f.server, reader => reader.request('thread/list'), chat)
  await started.promise
  f.runtime.invalidateWorkspaceScans()
  await expect(read).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(delay * 2)
  expect(f.clients[0].closed).toBe(false)
  wire.reject(new Error('closed'))
  await vi.advanceTimersByTimeAsync(delay)
  expect(f.clients[0].closed).toBe(true)
})

test('an outstanding model read or a pending notification blocks release', async () => {
  const f = fixture()
  await f.git()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  vi.spyOn(f.clients[0], 'request').mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return {}
  })
  const result = f.models()
  await started.promise
  await vi.advanceTimersByTimeAsync(delay * 2)
  expect(f.clients[0].closed).toBe(false)
  gate.resolve()
  await result
  const notifications = Promise.withResolvers<void>()
  f.runtime.notificationQueueByClient.set(f.clients[0], notifications.promise)
  await vi.advanceTimersByTimeAsync(delay)
  expect(f.clients[0].closed).toBe(false)
  notifications.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.clients[0].closed).toBe(true)
})

test('caller retaining a pending handshake wins over concurrent observations', async () => {
  const f = fixture()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const create = f.runtime.createClient
  vi.spyOn(f.runtime, 'createClient').mockImplementationOnce((...args) => {
    const client = create(...args) as FakeGatewayClient
    client.connectGate = gate.promise
    started.resolve()
    return client
  })
  const git = f.git()
  await started.promise
  const owner = f.runtime.commandClient(f.server, chat)
  gate.resolve()
  await Promise.all([owner, git])
  await vi.advanceTimersByTimeAsync(delay * 2)
  expect(f.clients).toHaveLength(1)
  expect(f.clients[0].closed).toBe(false)
})

test('account invalidation and runtime disposal cancel their own idle timers', async () => {
  const f = fixture()
  const created = vi.spyOn(globalThis, 'setTimeout')
  const cleared = vi.spyOn(globalThis, 'clearTimeout')
  const latest = () => {
    const index = created.mock.calls.findLastIndex(([, ms]) => ms === delay)
    expect(index).toBeGreaterThanOrEqual(0)
    return created.mock.results[index].value
  }
  try {
    await f.git()
    const timer = latest()
    notifyAccountContextChange(f.server.id)
    expect(f.clients[0].closed).toBe(true)
    expect(cleared).toHaveBeenCalledWith(timer)
    await f.models()
    const replacement = latest()
    expect(replacement).not.toBe(timer)
    await f.runtime.disposeAsync()
    expect(cleared).toHaveBeenCalledWith(replacement)
  } finally {
    created.mockRestore()
    cleared.mockRestore()
  }
})

test('a raw acquisition pins the original, even before a terminal or attachment sends a request', async () => {
  const f = fixture()
  await f.git()
  const owner = await f.runtime.commandClient(f.server, chat)
  await f.models()
  await vi.advanceTimersByTimeAsync(delay * 2)
  expect(f.clients[0].closed).toBe(false)
  expect(await f.runtime.commandClient(f.server, chat)).toBe(owner)
})

test('a non-observation command has permanent precedence in either acquisition order', async () => {
  for (const first of [true, false]) {
    const f = fixture()
    if (first) await f.git('git_commit')
    await f.git()
    if (!first) await f.git('git_commit')
    await vi.advanceTimersByTimeAsync(delay * 2)
    expect(f.clients[0].closed).toBe(false)
  }
})

test('an entire workspace borrow holds the owner, including waits between pages', async () => {
  const f = fixture()
  await f.git()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let late!: () => Promise<unknown>
  const operation = f.runtime.withWorkspaceReadClient(f.server, async reader => {
    await reader.request('thread/list', {})
    late = async () => reader.request('thread/expert', { threadId: 't1' })
    started.resolve()
    await gate.promise
    await late()
  }, chat)
  await started.promise
  await vi.advanceTimersByTimeAsync(delay * 2)
  expect(f.clients[0].closed).toBe(false)
  gate.resolve()
  await operation
  await expect(late()).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(delay)
  expect(f.clients[0].closed).toBe(true)
})

test.each(['view', 'resident', 'running', 'pending', 'background', 'summary', 'approval'] as const)(
  'never detaches a command while its workspace has %s activity', async kind => {
    const f = fixture()
    await f.models()
    const { runtime, task } = f
    const id = task.taskId
    if (kind === 'view') runtime.taskViewGenerations.set(id, { views: new Set(['viewer']), generation: 'v' })
    if (kind === 'resident') runtime.clientByTask.set(id, new FakeGatewayClient('t1'))
    if (kind === 'running') runtime.tasks.set(id, { ...task, running: true })
    if (kind === 'pending') runtime.pendingTurnStartByTask.add(id)
    if (kind === 'background') runtime.backgroundJobById.set('worker', {
      taskId: id, serverId: task.serverId, turnId: 'turn', toolCallId: 'id', toolName: 'tool',
    })
    if (kind === 'summary') task.runActivity = 'background'
    if (kind === 'approval') runtime.pendingQuestionByKey.set('question', {
      client: f.clients[0], taskId: id, requestId: 1, turnId: 'turn', block: {}, renderPayload: {},
    })
    await vi.advanceTimersByTimeAsync(delay)
    expect(f.clients[0].closed).toBe(false)
    runtime.taskViewGenerations.clear()
    runtime.clientByTask.clear()
    runtime.pendingTurnStartByTask.clear()
    runtime.backgroundJobById.clear()
    runtime.pendingQuestionByKey.clear()
    task.runActivity = 'idle'
    runtime.tasks.set(id, task)
    await vi.advanceTimersByTimeAsync(delay)
    expect(f.clients[0].closed).toBe(true)
  }
)

test('the old timer cannot release a replacement connection', async () => {
  const f = fixture()
  await f.git()
  await vi.advanceTimersByTimeAsync(delay / 2)
  f.clients[0].close()
  await f.models()
  await vi.advanceTimersByTimeAsync(delay / 2)
  expect(f.clients[1].closed).toBe(false)
  await vi.advanceTimersByTimeAsync(delay / 2)
  expect(f.clients[1].closed).toBe(true)
})

test('keeps non-chat, default, private, SSH and unverified command owners', async () => {
  const cases = [
    fixture(GatewayRuntimeCore, {}, 'C:\\project'),
    fixture(GatewayRuntimeCore, { workspacePath: chat }),
    fixture(GatewayRuntimeCore, { transport: 'ssh' }),
    fixture(GatewayRuntimeCore, { security: { identity: { mode: 'kcoder-account' } } }),
    fixture(), fixture(), fixture(),
  ]
  await Promise.all(cases.map(f => f.git()))
  cases[4].clients[0].initializedWorkspacePath = 'C:\\other'
  cases[5].task.projectKey = 'another-project'
  cases[6].runtime.tasks.clear()
  await vi.advanceTimersByTimeAsync(delay * 2)
  expect(cases.every(f => !f.clients[0].closed)).toBe(true)
})
