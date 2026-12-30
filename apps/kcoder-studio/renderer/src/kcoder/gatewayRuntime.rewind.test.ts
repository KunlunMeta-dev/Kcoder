import '@/i18n'
import { expect, test, vi } from 'vitest'
import { createTestGatewayRuntime, FakeGatewayClient, localGatewayServer } from './gatewayRuntime.test-support'

const threadId = 'thread-1'
const address = { taskId: 'kcoder:local:thread-1', threadId, deviceId: 'local', workspacePath: '/workspace' }
const previewId = '00000000-0000-4000-8000-000000000001'
const picked = { previewId, turn: 8 }
const preview = { threadId, previewId, turns: [{ turn: 8, preview: 'the prompt', restoreFiles: 1, deleteFiles: 0 }] }
const result = { threadId, turn: 8, restoredFiles: 1, deletedFiles: 0, failedFiles: 0, removedMessages: 4 }

async function setup() {
  const client = new FakeGatewayClient(threadId)
  const runtime = createTestGatewayRuntime('token', {
    loadServers: async () => [localGatewayServer()], createClient: () => client,
  })
  await runtime.request('runtime.tasks.create', {
    taskId: 'source-draft', executionRequest: { prompt: 'first turn' },
  })
  client.emitNotification('turn/completed', {
    threadId, turnId: 'thread-1-turn', turn: { id: 'thread-1-turn', status: 'completed' },
  })
  const send = vi.fn(async (method: string, _params: Record<string, unknown>) => method.endsWith('preview') ? preview : result)
  const original = client.request.bind(client)
  client.request = <T>(method: string, params = {}) => method.startsWith('thread/rewind/')
    ? send(method, params) as Promise<T>
    : original<T>(method, params)
  return { client, runtime, send }
}

test('rewind forwards only the host prompt number and preview identity, without sending a turn', async () => {
  const { runtime, client, send } = await setup()
  await expect(runtime.request('runtime.tasks.rewind_preview', { address, beforeTurn: 17 })).resolves.toEqual(preview)
  await expect(runtime.request('runtime.tasks.rewind_apply', { address, ...picked })).resolves.toEqual(result)
  expect(send.mock.calls).toEqual([
    ['thread/rewind/preview', { threadId, beforeTurn: 17 }],
    ['thread/rewind/apply', { threadId, ...picked }],
  ])
  expect(client.requests.filter(request => request.method === 'turn/start')).toHaveLength(1)
})

test('rewind blocks unsupported, stale and inconsistent targets', async () => {
  const { runtime, client, send } = await setup()
  for (const changed of [{ threadId: 'different' }, { deviceId: 'other' }, { workspacePath: '/elsewhere' }]) {
    await expect(runtime.request('runtime.tasks.rewind_apply', { ...picked, address: { ...address, ...changed } })).rejects.toThrow()
  }
  client.supportsExperimental = capability => capability !== 'threadRewindV1'
  await expect(runtime.request('runtime.tasks.rewind_apply', { address, ...picked })).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

test('rewind never replays an uncertain apply or treats a mismatched receipt as success', async () => {
  const { runtime, send } = await setup()
  send.mockRejectedValueOnce(new Error('lost receipt'))
  await expect(runtime.request('runtime.tasks.rewind_apply', { address, ...picked })).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
  send.mockResolvedValueOnce({ ...result, threadId: 'another' })
  await expect(runtime.request('runtime.tasks.rewind_apply', { address, ...picked })).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})
