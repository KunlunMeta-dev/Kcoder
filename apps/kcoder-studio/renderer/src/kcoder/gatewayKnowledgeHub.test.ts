import { expect, test, vi } from 'vitest'
import { createTestGatewayRuntime, FakeGatewayClient } from './gatewayRuntime.test-support'
import {
  KNOWLEDGE_HUB_OPERATIONS,
  parseKnowledgeHubChatEvent,
  parseKnowledgeHubConnectionChanged,
  parseKnowledgeHubOperationProgress,
  subscribeKnowledgeHubChatEvent,
  subscribeKnowledgeHubConnectionChanged,
  subscribeKnowledgeHubOperationProgress,
} from './gatewayKnowledgeHub'

function runtimeWith(client: FakeGatewayClient) {
  return createTestGatewayRuntime('token', {
    loadServers: async () => [
      {
        id: 'remote',
        label: 'Remote',
        description: '',
        transport: 'ssh',
        host: 'remote.test',
        workspacePath: '/remote',
      },
    ],
    createClient: () => client,
  })
}

test('Knowledge Hub requests use an explicit allow-list and the negotiated capability', async () => {
  const client = new FakeGatewayClient(null)
  const request = vi.spyOn(client, 'request').mockResolvedValue({ connections: [] } as never)
  const capability = vi
    .spyOn(client, 'supportsExperimental')
    .mockImplementation(name => name === 'knowledgeHubV1')
  const runtime = runtimeWith(client)
  try {
    expect(KNOWLEDGE_HUB_OPERATIONS).toContain('knowledgeHub/search/test')
    await expect(
      runtime.request('runtime.knowledgeHub.request', {
        serverId: 'remote',
        method: 'knowledgeHub/connection/list',
      })
    ).resolves.toEqual({ connections: [] })
    expect(request).toHaveBeenCalledWith('knowledgeHub/connection/list', {})
    request.mockClear()
    for (const method of ['knowledgeHub/doc/move', 'knowledge/list', 'thread/delete']) {
      await expect(
        runtime.request('runtime.knowledgeHub.request', { serverId: 'remote', method })
      ).rejects.toThrow()
    }
    expect(request).not.toHaveBeenCalled()
    capability.mockReturnValue(false)
    await expect(
      runtime.request('runtime.knowledgeHub.request', {
        serverId: 'remote',
        method: 'knowledgeHub/kb/list',
        params: { connectionId: 'c1' },
      })
    ).rejects.toMatchObject({ kind: 'knowledgeHubUnsupported' })
    expect(request).not.toHaveBeenCalled()
  } finally {
    await runtime.dispose()
  }
})

test('connection notifications are validated and published for their runtime target', async () => {
  expect(parseKnowledgeHubConnectionChanged('remote', { connectionId: 'c1', change: 'bogus' })).toBeNull()
  expect(
    parseKnowledgeHubConnectionChanged('remote', {
      connectionId: 'c1',
      change: 'updated',
      connection: { connectionId: 'other', revision: 2 },
    })
  ).toBeNull()
  expect(parseKnowledgeHubConnectionChanged(undefined, { connectionId: 'c1', change: 'removed' })).toBeNull()
  const client = new FakeGatewayClient(null)
  vi.spyOn(client, 'supportsExperimental').mockReturnValue(true)
  const runtime = runtimeWith(client)
  const received: unknown[] = []
  const stop = subscribeKnowledgeHubConnectionChanged(event => received.push(event))
  try {
    await runtime.forwardNotification(
      'knowledgeHub/connection/changed',
      { connectionId: 'c1', change: 'removed' },
      'remote'
    )
    expect(received).toEqual([
      { serverId: 'remote', connectionId: 'c1', change: 'removed', connection: null },
    ])
  } finally {
    stop()
    await runtime.dispose()
  }
})

test('Q&A methods need knowledgeHubChatV1 and stream events are validated per target', async () => {
  const client = new FakeGatewayClient(null)
  const request = vi.spyOn(client, 'request').mockResolvedValue({ items: [] } as never)
  vi.spyOn(client, 'supportsExperimental').mockImplementation(name => name === 'knowledgeHubV1')
  const runtime = runtimeWith(client)
  const received: unknown[] = []
  const stop = subscribeKnowledgeHubChatEvent(event => received.push(event))
  try {
    expect(KNOWLEDGE_HUB_OPERATIONS).toContain('knowledgeHub/chat/start')
    await expect(
      runtime.request('runtime.knowledgeHub.request', {
        serverId: 'remote',
        method: 'knowledgeHub/session/list',
        params: { connectionId: 'c1' },
      })
    ).rejects.toMatchObject({ kind: 'knowledgeHubChatUnsupported' })
    expect(request).not.toHaveBeenCalled()
    const frame = {
      streamId: 'khs-1',
      connectionId: 'c1',
      sessionId: 's1',
      seq: 3,
      event: { kind: 'answer', delta: 'hi' },
    }
    expect(parseKnowledgeHubChatEvent(undefined, frame)).toBeNull()
    expect(parseKnowledgeHubChatEvent('remote', { ...frame, seq: -1 })).toBeNull()
    expect(parseKnowledgeHubChatEvent('remote', { ...frame, streamId: '../x' })).toBeNull()
    expect(parseKnowledgeHubChatEvent('remote', { ...frame, event: { delta: 'x' } })).toBeNull()
    await runtime.forwardNotification('knowledgeHub/chat/event', frame, 'remote')
    expect(received).toEqual([{ serverId: 'remote', ...frame }])
  } finally {
    stop()
    await runtime.dispose()
  }
})

test('writes need knowledgeHubWriteV1, stage through the same client and report progress', async () => {
  const client = new FakeGatewayClient(null)
  const request = vi.spyOn(client, 'request').mockResolvedValue({ upload_id: 'up-1' } as never)
  const flags = new Set(['knowledgeHubV1'])
  vi.spyOn(client, 'supportsExperimental').mockImplementation(name => flags.has(name))
  const runtime = runtimeWith(client)
  const received: unknown[] = []
  const stop = subscribeKnowledgeHubOperationProgress(event => received.push(event))
  try {
    await expect(runtime.request('runtime.knowledgeHub.features', { serverId: 'remote' })).resolves.toEqual({
      supported: true,
      chat: false,
      write: false,
    })
    await expect(
      runtime.request('runtime.knowledgeHub.request', {
        serverId: 'remote',
        method: 'knowledgeHub/kb/create',
        params: { connectionId: 'c1', operationId: 'op-12345678', name: 'x' },
      })
    ).rejects.toMatchObject({ kind: 'knowledgeHubWriteUnsupported' })
    await expect(
      runtime.request('runtime.knowledgeHub.stage', { serverId: 'remote', op: 'start', filename: 'a.md', size: 3 })
    ).rejects.toMatchObject({ kind: 'knowledgeHubWriteUnsupported' })
    expect(request).not.toHaveBeenCalled()
    flags.add('knowledgeHubWriteV1')
    await expect(
      runtime.request('runtime.knowledgeHub.stage', { serverId: 'remote', op: 'start', filename: 'a.md', size: 3 })
    ).resolves.toEqual({ upload_id: 'up-1' })
    expect(request).toHaveBeenCalledWith('attachment/upload/start', { filename: 'a.md', size: 3 })
    await expect(
      runtime.request('runtime.knowledgeHub.stage', { serverId: 'remote', op: 'shell', path: '/' })
    ).rejects.toThrow()
    const frame = { connectionId: 'c1', operationId: 'op-12345678', phase: 'uploading', doneBytes: 5, totalBytes: 10 }
    expect(parseKnowledgeHubOperationProgress('remote', { ...frame, phase: 'parsing' })).toBeNull()
    expect(parseKnowledgeHubOperationProgress('remote', { ...frame, operationId: '../x' })).toBeNull()
    await runtime.forwardNotification('knowledgeHub/operation/progress', frame, 'remote')
    expect(received).toEqual([{ serverId: 'remote', ...frame }])
  } finally {
    stop()
    await runtime.dispose()
  }
})
