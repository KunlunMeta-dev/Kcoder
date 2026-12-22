import { afterEach, expect, test, vi } from 'vitest'
import { notifyAccountContextChange, verifiedAccountContextScopes } from '../../accountContextEvents'
import { fetchGatewayServers, type GatewayServer } from '../../gatewayRpc'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from '../../gatewayRuntime.test-support'
import { completeWorkspaceHints } from './completeWorkspaceHints'

const unavailable = 'ORIGINAL_TASK_INDEX_UNAVAILABLE'
const paths = (count: number) => Array.from({ length: count }, (_, i) => `/workspace-${i}`)
const hints = (count: number, truncated = false) => ({ version: 1 as const, paths: paths(count), truncated })
const local = () => localGatewayServer({ id: 'history-A', workspaceHints: hints(64, true) })
const current = async () => {}

afterEach(() => vi.unstubAllGlobals())

test('ordinary directories use their original snapshot and never consult the extended loader', async () => {
  const loadWorkspaceHints = vi.fn()
  const runtime = createTestGatewayRuntime('fixture', { loadWorkspaceHints })
  for (const [count, server] of [
    [0, localGatewayServer()], [64, localGatewayServer({ workspaceHints: hints(64) })],
  ] as const) {
    const value = await completeWorkspaceHints(runtime, server, current)
    expect(value).toEqual(paths(count))
    expect(value).not.toBe(server.workspaceHints?.paths)
  }
  expect(loadWorkspaceHints).not.toHaveBeenCalled()
})

test.each([0, 65, 100, 256])('a truncated snapshot gets one separate read for %i currently visible paths', async count => {
  const original = local()
  const loadServers = vi.fn(async () => [original])
  const loadWorkspaceHints = vi.fn(async () => [{ ...original, workspaceHints: hints(count) }])
  const runtime = createTestGatewayRuntime('fixture', { loadServers, loadWorkspaceHints })
  const [server] = await runtime.servers()
  const assertCurrent = vi.fn(current)
  expect(await completeWorkspaceHints(runtime, server, assertCurrent)).toEqual(paths(count))
  expect(loadWorkspaceHints.mock.calls).toEqual([[original.id]])
  expect(assertCurrent).toHaveBeenCalledTimes(2)
  expect((await runtime.servers())[0].workspaceHints).toEqual(hints(64, true))
  expect(loadServers.mock.calls).toEqual([[]])
  expect(await completeWorkspaceHints(runtime, server, current)).toEqual(paths(count))
  expect(loadWorkspaceHints).toHaveBeenCalledTimes(2)
})

test('injected ordinary directories cannot reach a page transport for expansion', async () => {
  const fetchImpl = vi.fn()
  vi.stubGlobal('fetch', fetchImpl)
  const loadServers = vi.fn(async () => [local()])
  const runtime = createTestGatewayRuntime('fixture', { loadServers })
  const [server] = await runtime.servers()
  await expect(completeWorkspaceHints(runtime, server, current)).rejects.toThrow(unavailable)
  expect(loadServers.mock.calls).toEqual([[]])
  expect(fetchImpl).not.toHaveBeenCalled()
})

test('over-budget ordinary snapshots and malformed paths fail before fetching', async () => {
  const loadWorkspaceHints = vi.fn()
  const runtime = createTestGatewayRuntime('fixture', { loadWorkspaceHints })
  for (const invalid of [hints(65), hints(65, true), { version: 2, paths: [] }, { version: 1, paths: 'x' },
    { ...hints(1), truncated: 1 }, ...['relative', '/a/../x', '/bad\nname', '', '/' + '中'.repeat(1400), 2, null]
      .map(value => ({ version: 1, paths: [value] }))]) {
    const bad = { ...local(), workspaceHints: invalid } as GatewayServer
    await expect(completeWorkspaceHints(runtime, bad, current)).rejects.toThrow(unavailable)
  }
  expect(loadWorkspaceHints).not.toHaveBeenCalled()
})

test('extended observations reject unavailable, ambiguous or changed target information', async () => {
  const original = local()
  const complete = { ...original, workspaceHints: hints(65) }
  const loadWorkspaceHints = vi.fn(async (): Promise<GatewayServer[]> => [])
  const runtime = createTestGatewayRuntime('fixture', { loadWorkspaceHints })
  for (const response of [[], [complete, complete], [{ ...complete, id: 'other' }], [{ ...complete, profile: 'other' }],
    [{ ...complete, command: '/other' }], [{ ...complete, observationTargetIdentity: 'other' }],
    [{ ...complete, remotePlatform: 'windows' as const }], [{ ...complete, workspacePath: '/other' }],
    [{ ...complete, workspaceHints: undefined }], [{ ...complete, workspaceHints: hints(256, true) }],
    [{ ...complete, workspaceHints: hints(257) }], [{ ...complete, workspaceHints: { ...hints(1), paths: ['/bad\0alias'] } }]]) {
    loadWorkspaceHints.mockResolvedValueOnce(response)
    await expect(completeWorkspaceHints(runtime, original, current)).rejects.toThrow(unavailable)
  }
  loadWorkspaceHints.mockRejectedValueOnce(new Error('server unavailable'))
  await expect(completeWorkspaceHints(runtime, original, current)).rejects.toThrow(unavailable)
})

test('the same target ID under a different account cannot supply additional candidate paths', async () => {
  const server = localGatewayServer({
    workspaceHints: hints(64, true), transport: 'ssh', security: { identity: { mode: 'kcoder-account' } },
    accountIdentity: { principalId: 'owner', role: 'user', username: 'owned' },
  })
  const loadWorkspaceHints = vi.fn(async () => [{
    ...server, workspaceHints: hints(100), accountIdentity: { ...server.accountIdentity!, principalId: 'other' },
  }])
  const runtime = createTestGatewayRuntime('fixture', { loadWorkspaceHints })
  await expect(completeWorkspaceHints(runtime, server, current)).rejects.toThrow(unavailable)
  await expect(completeWorkspaceHints(runtime, { ...server, accountIdentity: undefined }, current)).rejects.toThrow(unavailable)
  expect(loadWorkspaceHints).toHaveBeenCalledTimes(1)
})

test.each(['account', 'configuration', 'directory'] as const)(
  'a late extended read cannot cross a replacement %s', async change => {
    const server = local()
    const runtime = createTestGatewayRuntime('fixture', {
      loadWorkspaceHints: async () => {
        const reply = { ...server, workspaceHints: hints(100) }
        if (change === 'account') notifyAccountContextChange(server.id)
        if (change === 'configuration') runtime.configurationEpochByTarget.set(server.id, {})
        if (change === 'directory') server.command = '/replacement'
        return [reply]
      },
    })
    await expect(completeWorkspaceHints(runtime, server, current)).rejects.toThrow(unavailable)
  }
)

test('a targeted GET is separate from ordinary discovery, scoped and never published as a directory', async () => {
  const server = local()
  const fetchImpl = vi.fn(async (url: string) => Response.json(url.endsWith('?workspaceHintsFor=history-A')
    ? { workspaceHintsFor: server.id, servers: [{ ...server, workspaceHints: hints(100) }] }
    : { servers: [localGatewayServer({ id: 'ordinary' })] }))
  vi.stubGlobal('fetch', fetchImpl)
  const runtime = createTestGatewayRuntime()
  const before = verifiedAccountContextScopes().get(server.id)
  const [ordinary, extended] = await Promise.all([runtime.servers(), completeWorkspaceHints(runtime, server, current)])
  expect(ordinary.map(target => target.id)).toEqual(['ordinary'])
  expect(extended).toEqual(paths(100))
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(['/api/servers', '/api/servers?workspaceHintsFor=history-A'])
  expect(verifiedAccountContextScopes().get(server.id)).toBe(before)
})

test('older Gateway responses and wrong or repeated targets cannot impersonate an expanded response', async () => {
  const server = { ...local(), workspaceHints: hints(1) }
  const fetchImpl = vi.fn<typeof fetch>()
  for (const payload of [{ servers: [server] }, { workspaceHintsFor: 'other', servers: [server] },
    { workspaceHintsFor: server.id, servers: [server, server] },
    { workspaceHintsFor: server.id, servers: [{ ...server, id: 'other' }] }]) {
    fetchImpl.mockResolvedValueOnce(Response.json(payload))
    await expect(fetchGatewayServers(fetchImpl, { workspaceHintsFor: server.id })).rejects.toThrow(unavailable)
  }
  await expect(fetchGatewayServers(fetchImpl, { workspaceHintsFor: 'not-a-target&other=x' })).rejects.toThrow(unavailable)
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})

test.each([false, true])('the 65th workspace still needs a unique Native binding (conflicting retired hint: %s)', async conflict => {
  const original = local()
  const clients: FakeGatewayClient[] = []
  const loadWorkspaceHints = vi.fn(async () => [{
    ...original, workspaceHints: { ...hints(65), paths: paths(65).slice(1) },
  }])
  const runtime = createTestGatewayRuntime('fixture', {
    loadServers: async () => [original],
    loadWorkspaceHints,
    createClient: (_server, _token, _channel, path) => {
      const client = new FakeGatewayClient(null)
      client.threadResumeSupported = true
      if (path === '/workspace-64' || (conflict && path === '/workspace-0'))
        client.persistedThreads = [{ id: 'used', cwd: path, status: 'idle' }]
      clients.push(client)
      return client
    },
  })
  const taskId = `kcoder:${original.id}:used`
  const opening = runtime.request('runtime.tasks.transcript', {
    taskId, threadId: 'used', deviceId: original.id, attachToLiveTurn: true,
  })
  if (conflict) {
    await expect(opening).rejects.toThrow('ORIGINAL_TASK_INDEX_AMBIGUOUS')
    expect(runtime.tasks.has(taskId)).toBe(false)
  } else {
    await expect(opening).resolves.toMatchObject({ taskId, workspacePath: '/workspace-64' })
  }
  expect(loadWorkspaceHints).toHaveBeenCalledOnce()
  expect(clients.flatMap(client => client.requests).filter(row => row.method === 'thread/resume'))
    .toHaveLength(conflict ? 0 : 1)
})
