import { expect, test } from 'vitest'
import { notifyAccountContextChange } from './accountContextEvents'
import { KCoderGatewayRuntime } from './gatewayRuntime'
import { FakeGatewayClient, localGatewayServer } from './gatewayRuntime.test-support'
import { GatewayRpcError } from './gatewayRpc'
import { TaskCreationRejectedError } from './runtimeTaskCreationError'

const selection = [
  { connectionId: 'connection-1', workspaceId: 'workspace-1', kbIds: ['kb-2', 'kb-1'] },
]
const confirmedSelection = [{ ...selection[0], kbIds: ['kb-1', 'kb-2'] }]
const request = {
  deviceId: 'local',
  workspacePath: '/workspace',
  taskId: 'first-create-request',
  clientMessageId: 'first-message',
  message: 'Use the selected knowledge bases',
  initialKnowledgeHubSelection: { deviceId: 'local', selection },
}

function fixture(
  readSaved: (params: Record<string, unknown>) => Promise<unknown>,
  { supported = true, turnFailure }: { supported?: boolean; turnFailure?: GatewayRpcError } = {}
) {
  const clients: FakeGatewayClient[] = []
  const runtime = new KCoderGatewayRuntime('test-token', {
    loadServers: async () => [localGatewayServer({ workspacePath: '/workspace' })],
    createClient: () => {
      const client = new FakeGatewayClient(`thread-${clients.length + 1}`)
      clients.push(client)
      const request = client.request.bind(client)
      const supports = client.supportsExperimental.bind(client)
      client.supportsExperimental = capability =>
        capability === 'knowledgeHubAgentToolV1' ? supported : supports(capability)
      client.request = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'turn/start' && turnFailure) {
          client.requests.push({ method, params })
          throw turnFailure
        }
        if (method !== 'thread/metadata/update' || !Object.hasOwn(params, 'knowledgeHubSelection')) {
          return request<T>(method, params)
        }
        client.requests.push({ method, params })
        return (await readSaved(params)) as T
      }
      return client
    },
  })
  return { runtime, clients }
}

test('the first turn waits for the same thread to acknowledge the saved selection', async () => {
  let acknowledge!: () => void
  const pending = new Promise<void>(resolve => { acknowledge = resolve })
  let observe!: (params: Record<string, unknown>) => void
  const observed = new Promise<Record<string, unknown>>(resolve => { observe = resolve })
  const { runtime, clients } = fixture(async params => {
    observe(params)
    await pending
    return { thread: { id: params.threadId, knowledgeHubSelection: confirmedSelection } }
  })
  const creation = runtime.request('runtime.tasks.create', request)
  try {
    expect(await observed).toEqual({ threadId: 'thread-1', knowledgeHubSelection: selection })
    const methods = clients[0].requests.map(call => call.method)
    expect(methods).toContain('thread/start')
    expect(methods).not.toContain('turn/start')
  } finally {
    acknowledge()
  }
  await expect(creation).resolves.toMatchObject({ accepted: true, initialTurnAccepted: true })
  expect(clients[0].requests.find(call => call.method === 'turn/start')?.params)
    .toMatchObject({ threadId: 'thread-1', clientMessageId: 'first-message' })
})

test.each(['missing selection', 'incorrect thread', 'lost acknowledgment'])(
  'stops before sending and permits a fresh attempt after %s',
  async failure => {
    let fail = true
    const { runtime, clients } = fixture(async params => {
      if (!fail) return { thread: { id: params.threadId, knowledgeHubSelection: confirmedSelection } }
      if (failure === 'lost acknowledgment') throw new Error('metadata reply timed out')
      if (failure === 'incorrect thread') return { thread: { id: 'other', knowledgeHubSelection: confirmedSelection } }
      return { thread: { id: params.threadId } }
    })
    await expect(runtime.request('runtime.tasks.create', request)).rejects.toBeInstanceOf(TaskCreationRejectedError)
    expect(clients[0].requests.map(call => call.method)).toContain('thread/delete')
    expect(clients[0].requests.map(call => call.method)).not.toContain('turn/start')
    fail = false
    await expect(runtime.request('runtime.tasks.create', { ...request, taskId: 'retry-create-request' }))
      .resolves.toMatchObject({ accepted: true })
    expect(clients.flatMap(client => client.requests).filter(call => call.method === 'turn/start')).toHaveLength(1)
  }
)

test('blocks a selection from another target and an unnegotiated target before creating a thread', async () => {
  const { runtime, clients } = fixture(async () => ({}), { supported: false })
  await expect(runtime.request('runtime.tasks.create', {
    ...request, initialKnowledgeHubSelection: { deviceId: 'ssh-peer', selection },
  })).rejects.toBeInstanceOf(TaskCreationRejectedError)
  expect(clients).toHaveLength(0)
  await expect(runtime.request('runtime.tasks.create', request)).rejects.toBeInstanceOf(TaskCreationRejectedError)
  expect(clients[0].requests.map(call => call.method)).not.toContain('thread/start')
})

test('creating a session does not confirm a rejected first turn', async () => {
  const { runtime } = fixture(
    async params => ({ thread: { id: params.threadId, knowledgeHubSelection: confirmedSelection } }),
    { turnFailure: new GatewayRpcError('Rejected first turn', -32003, undefined, 'runtime-session', 'remote') }
  )
  await expect(runtime.request('runtime.tasks.create', request))
    .resolves.toMatchObject({ accepted: true, initialTurnAccepted: false })
})

test('an account replacement during the write cannot send the turn', async () => {
  const { runtime, clients } = fixture(async params => {
    notifyAccountContextChange('local')
    return { thread: { id: params.threadId, knowledgeHubSelection: confirmedSelection } }
  })
  await expect(runtime.request('runtime.tasks.create', request)).rejects.toBeInstanceOf(TaskCreationRejectedError)
  expect(clients.flatMap(client => client.requests).filter(call => call.method === 'turn/start')).toHaveLength(0)
})
