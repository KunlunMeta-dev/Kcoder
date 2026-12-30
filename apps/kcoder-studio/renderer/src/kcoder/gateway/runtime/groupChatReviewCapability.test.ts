import { expect, test, vi } from 'vitest'
import { workspacePathKey } from '@/lib/workspace-path-identity'
import { notifyAccountContextChange } from '../../accountContextEvents'
import { hookTargetScope } from '../../gatewayHookConfiguration'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from '../../gatewayRuntime.test-support'
import type { GatewayServer } from '../../gatewayRpc'
import type { GatewayClient } from '../../gatewayRuntimeTypes'

const method = 'runtime.groupChat.reviewCapability'
const capabilities = ['groupChatSetupV1', 'groupChatListV1', 'groupChatRuntimeV1']

class ReviewClient extends FakeGatewayClient {
  diagnosticConnection = { targetId: 'local', connectionId: 'review-test' }
  initializedWorkspacePath?: string
  flags = new Set(capabilities)
  override supportsExperimental(name: string) { return this.flags.has(name) }
  requestOnConnection: NonNullable<GatewayClient['requestOnConnection']> = async () => {
    throw new Error('review must not send a Native request')
  }
}

function fixture(overrides: Partial<GatewayServer> = {}) {
  const server = localGatewayServer(overrides)
  const clients: ReviewClient[] = []
  const paths: Array<string | undefined> = []
  const runtime = createTestGatewayRuntime('fixture', {
    loadServers: async () => [server],
    createClient: (_target, _token, _channel, workspace) => {
      const client = new ReviewClient(null)
      client.initializedWorkspacePath = workspace ?? server.workspacePath ?? '/native-default'
      paths.push(workspace)
      clients.push(client)
      return client
    },
  })
  const params = {
    deviceId: server.id,
    configurationScope: hookTargetScope({ ...server, workspacePath: workspacePathKey(server.workspacePath) || undefined }),
  }
  const review = (workspacePath?: string, signal?: AbortSignal) =>
    runtime.request(method, { ...params, workspacePath }, { signal })
  return { runtime, server, clients, paths, params, review }
}

test('group review borrows the matching local command and reads negotiated flags afresh', async () => {
  const f = fixture({ workspacePath: 'c:\\项目\\' })
  await f.runtime.commandClient(f.server)
  const client = f.clients[0]
  client.initializedWorkspacePath = 'C:/项目'
  const reads = vi.spyOn(client, 'supportsExperimental')
  await expect(f.review()).resolves.toBe(true)
  expect(reads.mock.calls.map(([name]) => name)).toEqual(capabilities)
  for (const name of capabilities) {
    client.flags.delete(name)
    await expect(f.review('C:/项目/')).resolves.toBe(false)
    client.flags.add(name)
  }
  await expect(f.review()).resolves.toBe(true)
  expect(f.clients).toHaveLength(1)
  expect(client.closed).toBe(false)
  expect(client.requests).toEqual([])
  expect(f.runtime.clientByTask.size).toBe(0)
})

test('a cold review and an override use their own transient readers without pooling', async () => {
  const f = fixture({ workspacePath: undefined })
  await expect(f.review()).resolves.toBe(true)
  await expect(f.review('/other')).resolves.toBe(true)
  expect(f.paths).toEqual([undefined, '/other'])
  expect(f.clients.every(client => client.closed && !client.requests.length)).toBe(true)
  expect(f.runtime.commandClientByServer.size).toBe(0)
  expect(f.runtime.connectionsByClient.size).toBe(0)
})

test('a different workspace cannot borrow a matching target with a different root', async () => {
  const f = fixture()
  await f.runtime.commandClient(f.server)
  await expect(f.review('/sibling')).resolves.toBe(true)
  expect(f.clients.map(client => client.closed)).toEqual([false, true])
  expect(f.paths).toEqual(['/workspace', '/sibling'])
  f.clients[0].initializedWorkspacePath = '/wrong'
  await expect(f.review()).rejects.toThrow('GROUP_CHAT_REVIEW_SCOPE_UNAVAILABLE')
  expect(f.clients[0].closed).toBe(false)
})

test('protected local and SSH targets require the separate group connection', async () => {
  for (const target of [
    localGatewayServer({ transport: 'ssh' }),
    localGatewayServer({ security: { identity: { mode: 'kcoder-account' } } }),
  ]) {
    const f = fixture(target)
    await expect(f.review()).rejects.toThrow('GROUP_CHAT_REVIEW_SCOPE_UNAVAILABLE')
    expect(f.clients).toHaveLength(0)
  }
})

test('missing, stale and malformed scopes fail before any transport creation', async () => {
  const f = fixture()
  for (const fields of [
    { deviceId: '' }, { deviceId: 'unknown' }, { configurationScope: undefined }, { configurationScope: 'stale' },
    { workspacePath: '' }, { workspacePath: 'relative' }, { workspacePath: '/origin/../other' },
    { workspacePath: '/bad\u0000path' }, { workspacePath: 123 },
  ]) await expect(f.runtime.request(method, { ...f.params, ...fields })).rejects.toThrow()
  expect(f.clients).toHaveLength(0)
})

test.each(['account', 'configuration', 'workspace', 'restart'] as const)(
  'a delayed review cannot publish a stale capability after %s changes',
  async change => {
    const f = fixture()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const connect = vi.spyOn(ReviewClient.prototype, 'connect').mockImplementationOnce(() => gate)
    try {
      const pending = f.review()
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
      if (change === 'account') notifyAccountContextChange(f.server.id)
      if (change === 'configuration') f.server.profile = 'replacement'
      if (change === 'workspace') f.server.workspacePath = '/new-default'
      if (change === 'restart') f.runtime.restartingAppServers = true
      release()
      await expect(pending).rejects.toThrow()
      expect(f.clients[0].closed).toBe(true)
      expect(f.clients[0].requests).toEqual([])
    } finally {
      f.runtime.restartingAppServers = false
      release()
      connect.mockRestore()
    }
  }
)

test('cancellation releases just the capability caller waiting on a shared handshake', async () => {
  const f = fixture()
  const controller = new AbortController()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const connect = vi.spyOn(ReviewClient.prototype, 'connect').mockImplementationOnce(() => gate)
  try {
    const original = f.runtime.commandClient(f.server)
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    const reads = vi.spyOn(f.runtime, 'withWorkspaceReadClient')
    const pending = f.review(undefined, controller.signal)
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    release()
    expect(await original).toBe(f.clients[0])
    expect(f.clients).toHaveLength(1)
    expect(f.clients[0].closed).toBe(false)
    expect(f.clients[0].requests).toEqual([])
  } finally {
    release()
    connect.mockRestore()
  }
})
