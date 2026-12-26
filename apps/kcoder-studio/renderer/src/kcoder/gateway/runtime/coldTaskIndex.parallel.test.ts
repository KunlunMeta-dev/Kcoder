import { expect, test, vi } from 'vitest'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from '../../gatewayRuntime.test-support'
import { notifyAccountContextChange } from '../../accountContextEvents'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { GatewayRpcError } from '../../gatewayRpc'
import { hydratePersistedTask } from './coldTaskIndex'
import type { GatewayTask } from './contracts'

const paths = Array.from({ length: 12 }, (_, i) => '/owned-' + i)
const targetId = 'saved'
const taskId = 'kcoder:local:' + targetId
function gate() {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  return { pending, release }
}

async function fixture(held: number, before: (path: string, page: number) => Promise<void>, legacy = false) {
  const server = localGatewayServer({ workspacePath: paths[0], workspaceHints: { version: 1, paths } })
  const clients: FakeGatewayClient[] = []
  const counts = new Map<string, number>()
  const active = new Set<string>()
  let peak = 0, transient = 0, transientPeak = 0
  const runtime = createTestGatewayRuntime('fixture', {
    loadServers: async () => [server],
    createClient: (_id, _token, _channel, requested) => {
      const client = new FakeGatewayClient(null)
      const path = requested ?? paths[0]
      client.threadResumeSupported = true
      if (path === paths[1]) client.persistedThreads = [{ id: targetId, cwd: path, status: 'idle' }]
      if (clients.length >= held) {
        transientPeak = Math.max(transientPeak, ++transient)
        client.addEventListener('close', () => --transient, { once: true })
      }
      const request = client.request.bind(client)
      client.request = async (method, params) => {
        if (method !== 'thread/list') return request(method, params)
        const page = (counts.get(path) ?? 0) + 1
        counts.set(path, page)
        active.add(path)
        peak = Math.max(peak, active.size)
        try {
          await before(path, page)
          return await request(method, params)
        } finally { active.delete(path) }
      }
      if (!legacy) {
        const pinned: NonNullable<GatewayClient['requestOnConnection']> = (_id, method, params) =>
          client.request(method, params)
        Object.assign(client, {
          diagnosticConnection: { targetId: server.id, connectionId: 'session-' + clients.length },
          requestOnConnection: pinned,
        })
      }
      clients.push(client)
      return client
    },
  })
  for (const path of paths.slice(0, held)) await runtime.commandClient(server, path)
  return { clients, runtime, counts, active, get peak() { return peak },
    get transientPeak() { return transientPeak }, get transient() { return transient },
    load: () => hydratePersistedTask.call(runtime, taskId, { deviceId: server.id, threadId: targetId }) }
}

test('cold reads overlap up to four held channels without projecting the first match early', async () => {
  const hold = gate()
  const f = await fixture(12, () => hold.pending)
  const result = f.load()
  try {
    await vi.waitFor(() => expect(f.active.size).toBe(4), { timeout: 500 })
    expect(f.runtime.tasks.size).toBe(0)
    hold.release()
    await result
    expect(f.peak).toBe(4)
    expect(f.clients).toHaveLength(12)
    expect([...f.counts.values()]).toEqual(Array(12).fill(1))
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(paths[1])
  } finally { hold.release(); await result.catch(() => {}) }
})

test.each([false, true])('temporary clients are serial including legacy fallback (%s)', async legacy => {
  const f = await fixture(legacy ? 12 : 0, () => new Promise(resolve => setTimeout(resolve, 2)), legacy)
  await f.load()
  expect(f.transientPeak).toBe(1)
  expect(f.transient).toBe(0)
  expect(f.counts.size).toBe(12)
})

test('different cold requests on one target share read slots without sharing results', async () => {
  const hold = gate()
  let running = 0, peak = 0
  const f = await fixture(12, async () => {
    peak = Math.max(peak, ++running)
    await hold.pending
    running--
  })
  const missing = hydratePersistedTask.call(f.runtime, 'kcoder:local:missing',
    { deviceId: 'local', threadId: 'missing' }).catch(error => error)
  const saved = f.load()
  try {
    await vi.waitFor(() => expect(peak).toBe(4))
    hold.release()
    const [error] = await Promise.all([missing, saved])
    expect(error).toMatchObject({ message: 'ORIGINAL_TASK_NOT_FOUND' })
    expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(paths[1])
    expect(peak).toBe(4)
    expect([...f.counts.values()]).toEqual(Array(12).fill(2))
  } finally { hold.release(); await Promise.allSettled([missing, saved]) }
})

test('late duplicate in a different candidate prevents publication of the apparent match', async () => {
  const wait = gate()
  const f = await fixture(12, async path => { if (path === paths[11]) await wait.pending })
  f.clients[11].persistedThreads = [{ id: targetId, cwd: paths[11], status: 'idle' }]
  const result = f.load().catch(error => error)
  try {
    await vi.waitFor(() => expect(f.active).toContain(paths[11]))
    expect(f.runtime.tasks.size).toBe(0)
    wait.release()
    expect(await result).toMatchObject({ message: 'ORIGINAL_TASK_INDEX_AMBIGUOUS' })
    expect(f.runtime.tasks.size).toBe(0)
    expect(f.runtime.archivedTasks.size).toBe(0)
  } finally { wait.release(); await result }
})

test('a competing workspace binding that arrives during discovery cannot be overwritten', async () => {
  const hold = gate()
  const f = await fixture(12, async path => { if (path === paths[11]) await hold.pending })
  const result = f.load()
  try {
    await vi.waitFor(() => expect(f.active).toContain(paths[11]))
    const newer = { taskId, serverId: 'local', threadId: targetId, workspacePath: '/another',
      persisted: true, running: true } as GatewayTask
    f.runtime.tasks.set(taskId, newer)
    f.runtime.taskByThread.set(f.runtime.threadKey('local', targetId), taskId)
    hold.release()
    await expect(result).rejects.toThrow('ORIGINAL_TASK_INDEX_BINDING_CHANGED')
    expect(f.runtime.tasks.get(taskId)).toBe(newer)
  } finally { hold.release(); await result.catch(() => {}) }
})

test('failed parallel reads drain outstanding work and never publish a partial match', async () => {
  const hold = gate(), stop = gate()
  const f = await fixture(12, async path => {
    if (path === paths[2]) { await stop.pending; throw new Error('failed candidate') }
    await hold.pending
  })
  const finished = vi.fn()
  const result = f.load().catch(error => error).finally(finished)
  try {
    await vi.waitFor(() => expect(f.active.size).toBe(4))
    stop.release()
    await vi.waitFor(() => expect(f.active.size).toBe(3))
    expect(finished).not.toHaveBeenCalled()
    hold.release()
    expect(await result).toMatchObject({ message: 'failed candidate' })
    expect(f.counts.size).toBe(4)
    expect(f.runtime.tasks.has(taskId)).toBe(false)
  } finally { stop.release(); hold.release(); await result }
})

test('account replacement cancels queued temporary work before connecting', async () => {
  const hold = gate()
  const f = await fixture(0, () => hold.pending)
  const result = f.load().catch(error => error)
  try {
    await vi.waitFor(() => expect(f.active.size).toBe(1))
    const created = f.clients.length
    notifyAccountContextChange('local')
    hold.release()
    expect(await result).toBeInstanceOf(Error)
    expect(f.clients.length).toBe(created)
    expect(f.transient).toBe(0)
    expect(f.runtime.tasks.size).toBe(0)
  } finally { hold.release(); await result }
})

function startupFailure(code = 'native_startup_failed', signal?: string, target = 'local') {
  return new GatewayRpcError('owned failure', -32071, {
    startupDiagnostic: { version: 1, phase: 'initialize', code, signal },
  }, 'runtime-session', 'connection', target)
}

test.each(['recover', 'replacement', 'configuration', 'retired', 'fails-again', 'shutdown', 'wrong-target'] as const)(
  'cold discovery after a failed shared handshake (%s)', async mode => {
    const f = await fixture(1, async () => {})
    const server = (await f.runtime.servers())[0]
    let reject!: (reason: unknown) => void
    const connect = new Promise<void>((_, stop) => { reject = stop })
    const create = f.runtime.createClient
    let connections = 0
    vi.spyOn(f.runtime, 'createClient').mockImplementation((...args) => {
      const client = create(...args) as FakeGatewayClient
      if (args[3] === paths[1]) {
        if (++connections === 1) client.connectGate = connect
        else if (mode === 'fails-again') client.connect = async () => { throw startupFailure() }
      }
      return client
    })
    const command = f.runtime.commandClient(server, paths[1]).catch(error => error)
    await vi.waitFor(() => expect(connections).toBe(1))
    const opening = f.load().catch(error => error)
    await vi.waitFor(() => expect(f.counts.has(paths[0])).toBe(true))
    reject(startupFailure(mode === 'configuration' ? 'launcher_access_denied' : undefined,
      mode === 'shutdown' ? 'SIGTERM' : undefined, mode === 'wrong-target' ? 'other' : 'local'))
    await command
    if (mode === 'retired') notifyAccountContextChange(server.id)
    if (mode === 'replacement') await f.runtime.commandClient(server, paths[1])
    const result = await opening
    if (mode === 'recover' || mode === 'replacement') {
      expect(result).not.toBeInstanceOf(Error)
      expect(f.counts.get(paths[1])).toBe(1)
      expect(f.runtime.tasks.get(taskId)?.workspacePath).toBe(paths[1])
    } else {
      expect(result).toBeInstanceOf(Error)
      expect(f.counts.has(paths[1])).toBe(false)
      expect(f.runtime.tasks.has(taskId)).toBe(false)
    }
    if (['configuration', 'retired', 'shutdown', 'wrong-target'].includes(mode)) expect(connections).toBe(1)
    if (mode === 'replacement' || mode === 'fails-again') expect(connections).toBe(2)
    expect(f.clients.flatMap(client => client.requests).some(r =>
      ['thread/start', 'thread/resume', 'turn/start', 'turn/steer'].includes(r.method))).toBe(false)
  }
)

test('a disconnect after the first list request never repeats the request on a different socket', async () => {
  const f = await fixture(12, async path => { if (path === paths[1]) throw startupFailure() })
  await expect(f.load()).rejects.toMatchObject({ code: -32071 })
  expect(f.counts.get(paths[1])).toBe(1)
  expect(f.clients).toHaveLength(12)
  expect(f.runtime.tasks.size).toBe(0)
})
