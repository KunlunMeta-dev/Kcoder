import { expect, test, vi } from 'vitest'
import { notifyAccountContextChange } from './accountContextEvents'
import {
  createTestGatewayRuntime,
  FakeGatewayClient,
  localGatewayServer,
} from './gatewayRuntime.test-support'

test('desktop status requires an explicit target and sends no action or authorization', async () => {
  const client = new FakeGatewayClient(null)
  const original = client.request.bind(client)
  client.request = async <T>(method: string, params: Record<string, unknown> = {}) => {
    if (method === 'computerUse/status') {
      client.requests.push({ method, params })
      return { availability: 'component_missing', canControl: false } as T
    }
    return original<T>(method, params)
  }
  const runtime = createTestGatewayRuntime('token', {
    loadServers: async () => [localGatewayServer()],
    createClient: () => client,
  })
  await expect(runtime.request('runtime.computerUse.status', {})).rejects.toThrow(
    'target is required'
  )
  await runtime.request('runtime.computerUse.status', { serverId: 'local', enabled: true })
  expect(client.requests).toContainEqual({ method: 'computerUse/status', params: {} })
})

test('older server cannot be reported as desktop ready', async () => {
  const client = new FakeGatewayClient(null)
  client.supportsExperimental = () => false
  const runtime = createTestGatewayRuntime('token', {
    loadServers: async () => [localGatewayServer()],
    createClient: () => client,
  })
  await expect(
    runtime.request('runtime.computerUse.status', { serverId: 'local' })
  ).resolves.toEqual({
    availability: 'unsupported_protocol',
    canControl: false,
  })
  expect(client.requests.some(request => request.method === 'computerUse/status')).toBe(false)
})

async function statusFixture() {
  const target = localGatewayServer()
  const remote = localGatewayServer({ id: 'remote-desktop-status', transport: 'ssh' })
  const other = localGatewayServer({ id: 'other-desktop-status' })
  const resident = new FakeGatewayClient('desktop-status-thread')
  const command = new FakeGatewayClient(null)
  const createClient = vi.fn().mockReturnValueOnce(resident).mockReturnValue(command)
  const runtime = createTestGatewayRuntime('token', { loadServers: async () => [target, remote, other], createClient })
  const { taskId } = await runtime.request('runtime.tasks.create', {
    taskId: 'status-task', executionRequest: { prompt: 'status fixture' },
  }) as { taskId: string }
  const status = { availability: 'ready', canControl: true }
  const invokeStatus = (params = { taskId, serverId: target.id }, signal?: AbortSignal) =>
    runtime.request('runtime.computerUse.status', params, { signal })
  return { target, remote, other, resident, command, createClient, runtime, taskId, status, invokeStatus }
}

test('desktop preflight reuses the active task socket and coalesces only a pending read', async () => {
  const f = await statusFixture()
  let finish!: (status: unknown) => void
  const status = vi.spyOn(f.resident, 'request')
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ availability: 'component_missing', canControl: false })
  const abort = new AbortController()
  const first = f.invokeStatus(undefined, abort.signal)
  const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' })
  const second = f.invokeStatus()
  await vi.waitFor(() => expect(status).toHaveBeenCalledExactlyOnceWith('computerUse/status', {}))
  abort.abort()
  await cancelled
  finish(f.status)
  await expect(second).resolves.toEqual(f.status)
  await expect(f.invokeStatus()).resolves.toEqual({ availability: 'component_missing', canControl: false })
  expect(status).toHaveBeenCalledTimes(2)
  expect(f.createClient).toHaveBeenCalledTimes(1)
})

test('desktop preflight ignores unknown task hints and refuses SSH and mismatched targets', async () => {
  const f = await statusFixture()
  const resident = vi.spyOn(f.resident, 'request')
  const command = vi.spyOn(f.command, 'request').mockResolvedValue(f.status)
  await expect(f.invokeStatus({ serverId: f.remote.id, taskId: 'unverified-task' })).rejects.toThrow()
  await expect(f.invokeStatus({ serverId: f.other.id, taskId: f.taskId })).rejects.toThrow('task target mismatch')
  expect(f.createClient).toHaveBeenCalledTimes(1)
  await expect(f.invokeStatus({ serverId: f.target.id, taskId: 'unverified-task' })).resolves.toEqual(f.status)
  expect(command).toHaveBeenCalledExactlyOnceWith('computerUse/status', {})
  expect(resident).not.toHaveBeenCalled()
})

test('desktop preflight binds to the original task socket generation', async () => {
  const f = await statusFixture()
  let finish!: (status: unknown) => void
  const boundRequest = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const connection = { targetId: f.target.id, connectionId: 'rpc-1-1' }
  Object.assign(f.resident, { diagnosticConnection: connection, requestOnConnection: boundRequest })
  const ordinaryRequest = vi.spyOn(f.resident, 'request')
  const outcome = expect(f.invokeStatus()).rejects.toThrow('Desktop status source changed')
  await vi.waitFor(() => expect(boundRequest).toHaveBeenCalledExactlyOnceWith('rpc-1-1', 'computerUse/status', {}))
  connection.connectionId = 'rpc-1-2'
  finish(f.status)
  await outcome
  expect(ordinaryRequest).not.toHaveBeenCalled()
  expect(f.createClient).toHaveBeenCalledTimes(1)
})

test('desktop preflight cannot adopt a replacement task socket during target discovery', async () => {
  const f = await statusFixture()
  const connection = { targetId: f.target.id, connectionId: 'rpc-1-1' }
  const boundRequest = vi.fn().mockResolvedValue(f.status)
  Object.assign(f.resident, { diagnosticConnection: connection, requestOnConnection: boundRequest })
  const command = vi.spyOn(f.command, 'request').mockResolvedValue(f.status)
  let found!: (target: typeof f.target) => void
  vi.spyOn(f.runtime, 'serverForParams').mockReturnValueOnce(new Promise(resolve => { found = resolve }))
  const outcome = f.invokeStatus()
  connection.connectionId = 'rpc-1-2'
  found(f.target)
  await expect(outcome).resolves.toEqual(f.status)
  expect(boundRequest).not.toHaveBeenCalled()
  expect(command).toHaveBeenCalledExactlyOnceWith('computerUse/status', {})
  expect(f.createClient).toHaveBeenCalledTimes(2)
})

test('a failed resident preflight returns its refusal without opening a fallback connection', async () => {
  const f = await statusFixture()
  const failure = new Error('Desktop status denied')
  const status = vi.spyOn(f.resident, 'request').mockRejectedValueOnce(failure).mockResolvedValueOnce(f.status)
  await expect(f.invokeStatus()).rejects.toBe(failure)
  expect(status).toHaveBeenCalledExactlyOnceWith('computerUse/status', {})
  expect(f.createClient).toHaveBeenCalledTimes(1)
  await expect(f.invokeStatus()).resolves.toEqual(f.status)
  expect(status).toHaveBeenCalledTimes(2)
})

test('desktop preflight discards a reply after its account is replaced', async () => {
  const f = await statusFixture()
  let finish!: (status: unknown) => void
  const status = vi.spyOn(f.resident, 'request').mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const outcome = expect(f.invokeStatus()).rejects.toThrow('Desktop status source changed')
  await vi.waitFor(() => expect(status).toHaveBeenCalledExactlyOnceWith('computerUse/status', {}))
  notifyAccountContextChange(f.target.id)
  finish(f.status)
  await outcome
  expect(f.createClient).toHaveBeenCalledTimes(1)
})

test('an approved desktop session keeps its original socket across view switches until revoked', async () => {
  const { computerUseConsent } = await import('./computerUseConsent')
  const client = new FakeGatewayClient('consented-thread')
  const request = client.request.bind(client)
  client.request = async <T>(method: string, params: Record<string, unknown> = {}) => {
    if (['gateway/thread/attach', 'gateway/thread/detach', 'computerUse/revoke'].includes(method)) {
      client.requests.push({ method, params })
      return { ok: true } as T
    }
    return request<T>(method, params)
  }
  const createClient = vi.fn(() => client)
  const runtime = createTestGatewayRuntime('token', {
    loadServers: async () => [localGatewayServer()],
    createClient,
  })
  const created = (await runtime.request('runtime.tasks.create', {
    taskId: 'consented-task',
    computerUse: { approved: true, target: 'local_windows_desktop' },
    executionRequest: { prompt: 'first desktop task' },
  })) as { taskId: string }
  expect(computerUseConsent.has('local', created.taskId)).toBe(true)
  const complete = async () => {
    client.emitNotification('turn/completed', {
      threadId: 'consented-thread',
      turnId: 'consented-thread-turn',
      turn: { id: 'consented-thread-turn', status: 'completed' },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  await complete()
  const { taskId } = created
  await runtime.request('runtime.tasks.view.attach', { taskId, viewId: 'first-pane' })
  await runtime.request('runtime.tasks.view.release', { taskId, viewId: 'first-pane' })
  expect(client.closed).toBe(false)
  await runtime.request('runtime.tasks.view.attach', { taskId, viewId: 'second-pane' })
  await runtime.request('runtime.tasks.send', {
    taskId,
    message: 'continue normally',
  })
  expect(client.requests.filter(r => r.method === 'turn/start').at(-1)?.params.computerUse).toEqual(
    { approved: true, target: 'local_windows_desktop', useSessionAuthorization: true }
  )
  expect(createClient).toHaveBeenCalledTimes(1)
  expect(client.requests.some(r => r.method === 'computerUse/status')).toBe(false)
  await complete()
  await runtime.request('runtime.tasks.send', {
    taskId: created.taskId,
    message: 'Plan the next changes',
    collaborationMode: 'plan',
  })
  const planningTurn = client.requests.filter(r => r.method === 'turn/start').at(-1)?.params
  expect(planningTurn?.collaborationMode).toBe('plan')
  expect(planningTurn).not.toHaveProperty('computerUse')
  expect(computerUseConsent.has('local', created.taskId)).toBe(true)
  await complete()
  await runtime.request('runtime.computerUse.revoke', { serverId: 'local', taskId })
  expect(computerUseConsent.has('local', taskId)).toBe(false)
  await runtime.request('runtime.tasks.send', { taskId: created.taskId, message: 'ordinary task' })
  expect(
    client.requests.filter(r => r.method === 'turn/start').at(-1)?.params.computerUse
  ).toBeUndefined()
})

test('retiring a connection removes its grant before another connects to the same task', async () => {
  const { computerUseConsent } = await import('./computerUseConsent')
  const { resident, runtime, target, taskId } = await statusFixture()
  computerUseConsent.grant(target.id, taskId, runtime, resident)
  runtime.releaseClient(resident)
  expect(resident.closed).toBe(true)
  expect(computerUseConsent.has(target.id, taskId)).toBe(false)
})
