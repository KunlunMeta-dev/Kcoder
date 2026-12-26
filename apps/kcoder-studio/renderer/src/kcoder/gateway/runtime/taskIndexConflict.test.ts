import { expect, test } from 'vitest'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from '../../gatewayRuntime.test-support'

const a = '/owned/one'
const b = '/owned/two'
const id = 'same_id'
const address = { deviceId: 'local', taskId: 'kcoder:local:' + id, threadId: id }

function fixture(modern = false) {
  const server = localGatewayServer({ workspacePath: a })
  const clients: { path: string; client: FakeGatewayClient }[] = []
  const copies = new Set([a])
  const runtime = createTestGatewayRuntime('fixture', {
    loadServers: async () => [server],
    createClient: (_serverId, _token, _channel, path) => {
      const current = path ?? a
      const client = new FakeGatewayClient(null)
      client.threadResumeSupported = true
      client.workspaceItems = [{ workspacePath: b }]
      const supports = client.supportsExperimental.bind(client)
      if (modern) client.supportsExperimental = capability => ['threadWorkspaceLookupV1', 'threadListCompleteness',
        'threadListExactIdV1'].includes(capability) || supports(capability)
      const original = client.request.bind(client)
      client.request = async (method, params) => {
        if (modern && method === 'thread/workspace/lookup') return {
          threadId:params?.threadId, scannedProjects:2, issueCount:0, completeness:'complete',
          candidates:[...copies].map(workspacePath => ({workspacePath})),
        } as never
        if (method === 'thread/list') client.persistedThreads = [
          { id: current === a ? 'other_a' : 'other_b', cwd: current, status: 'idle' },
          ...(copies.has(current) ? [{ id, title: current, cwd: current, status: 'idle' }] : []),
        ]
        const result = await original(method, params)
        if (modern && method === 'thread/list') {
          const selected = params?.threadId
          return { completeness:'complete', issueCount:0,
            threads:client.persistedThreads.filter(row => !selected || row.id === selected) } as never
        }
        return result
      }
      clients.push({ path: current, client })
      return client
    },
  })
  return {
    runtime, copies,
    list: () => runtime.request('runtime.tasks.list', {}),
    view: () => runtime.request('runtime.tasks.transcript', { ...address, attachToLiveTurn: true }),
    attempts: () => clients.flatMap(({ client, path }) => client.requests
      .filter(row => ['thread/resume', 'thread/read', 'turn/start', 'thread/metadata/update'].includes(row.method))
      .map(row => [path, row.method])),
  }
}

test('a subsequent list cannot replace the task owner or send to a duplicate', async () => {
  const f = fixture()
  try {
    await f.list()
    expect(f.runtime.tasks.get(address.taskId)?.workspacePath).toBe(a)
    f.copies.add(b)
    const listed = await f.list() as { workspaces: Array<{ tasks: Array<{ taskId: string }>; threadsComplete: boolean }> }
    expect(f.runtime.tasks.get(address.taskId)?.workspacePath).toBe(a)
    expect(listed.workspaces.some(w => !w.threadsComplete)).toBe(true)
    expect(listed.workspaces.flatMap(w => w.tasks).map(row => row.taskId)).toContain('kcoder:local:other_b')
    await expect(f.view()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    await expect(f.runtime.taskDescriptor(address)).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    await expect(f.runtime.storedTask(address)).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    await expect(f.runtime.sendTask({ ...address, message: 'never send' }, await f.runtime.server(), false))
      .rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.attempts()).toEqual([])
    f.copies.delete(b)
    await expect(f.view()).resolves.toMatchObject({ workspacePath: a })
    expect(f.attempts().map(row => row[0])).not.toContain(b)
  } finally { await f.runtime.disposeAsync() }
})

test('a repaired conflict can discard only a never-attached list projection', async () => {
  const f = fixture(true)
  try {
    await f.list()
    f.copies.add(b)
    await f.list()
    await expect(f.view()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.attempts()).toEqual([])
    f.copies.delete(a)
    await expect(f.view()).resolves.toMatchObject({ workspacePath:b })
    expect(f.runtime.tasks.get(address.taskId)?.workspacePath).toBe(b)
    expect(f.attempts().length).toBeGreaterThan(0)
    expect(f.attempts().every(row => row[0] === b)).toBe(true)
  } finally { await f.runtime.disposeAsync() }
})

test('a once verified owner cannot be replaced by a later copy even if its original is absent', async () => {
  const f = fixture(true)
  try {
    await f.list()
    await expect(f.view()).resolves.toMatchObject({ workspacePath:a })
    f.copies.add(b)
    await f.list()
    await expect(f.view()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    f.copies.delete(a)
    await expect(f.view()).rejects.toThrow()
    expect(f.runtime.tasks.get(address.taskId)?.workspacePath).toBe(a)
    expect(f.attempts().every(row => row[0] === a)).toBe(true)
  } finally { await f.runtime.disposeAsync() }
})

test('a cold duplicate seen before the first ordinary link cannot win by list completion order', async () => {
  const f = fixture()
  try {
    f.copies.add(b)
    await f.list()
    await expect(f.view()).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(f.attempts()).toEqual([])
  } finally { await f.runtime.disposeAsync() }
})
