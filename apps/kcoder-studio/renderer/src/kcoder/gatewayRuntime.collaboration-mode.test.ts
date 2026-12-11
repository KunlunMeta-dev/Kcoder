import { describe, expect, test, vi } from 'vitest'
import { KCoderGatewayRuntime as Runtime } from './gatewayRuntime'
import { KCoderGatewayRuntime as InstalledRuntime } from './installGatewayRuntime'
import { FakeGatewayClient, localGatewayServer } from './gatewayRuntime.test-support'
import { TURN_COLLABORATION_MODE_CAPABILITY } from './gatewayTurnCollaborationMode'

describe.each([Runtime, InstalledRuntime])('Studio planning mode adapter', RuntimeClass => {
  function setup(supported = true) {
    const client = new FakeGatewayClient('plan-thread')
    const supports = client.supportsExperimental.bind(client)
    client.supportsExperimental = capability =>
      capability === TURN_COLLABORATION_MODE_CAPABILITY ? supported : supports(capability)
    const runtime = new RuntimeClass('token', {
      loadServers: async () => [localGatewayServer()],
      createClient: () => client,
    })
    const request = (taskId: string, message: string, mode?: 'plan' | 'default') => ({
      taskId,
      deviceId: 'local',
      message,
      executionRequest: { prompt: message, collaborationMode: mode, model_config: { permission_mode: 'yolo' } },
    })
    const create = async (mode?: 'plan' | 'default') => (await runtime.request(
      'runtime.tasks.create', request('draft-task', 'Plan the change', mode)
    )) as { taskId: string }
    const starts = () => client.requests.filter(row => row.method === 'turn/start')
    return { client, runtime, create, request, starts }
  }

  test('transmits the selected mode for both creation and later inputs without overriding permissions', async () => {
    const { runtime, create, request, starts } = setup()
    try {
      const created = await create('plan')
      await runtime.request('runtime.tasks.send', request(created.taskId, 'Refine the plan', 'plan'))
      await runtime.request('runtime.tasks.send', request(created.taskId, 'Implement it', 'default'))
      await runtime.request('runtime.tasks.send', request(created.taskId, 'Legacy input'))
      expect(starts().map(row => [row.params.collaborationMode, row.params.permissionMode])).toEqual([
        ['plan', 'yolo'], ['plan', 'yolo'], ['default', 'yolo'], [undefined, 'yolo'],
      ])
      expect(starts()[3].params).not.toHaveProperty('collaborationMode')
    } finally {
      await runtime.disposeAsync()
    }
  })

  test('rejects legacy Plan selection before creating a thread, interrupting, or rolling back', async () => {
    const { client, runtime, create, request, starts } = setup(false)
    try {
      await expect(create('plan')).rejects.toMatchObject({
        name: 'TaskCreationRejectedError', recovery: { kind: 'creation-rejected' },
      })
      expect(client.requests.some(row => row.method === 'thread/start')).toBe(false)
      expect(starts()).toHaveLength(0)

      // Starting a thread after the rejected submission may require a fresh connection.
      client.closed = false
      const created = await create('default')
      expect(starts()[0].params).not.toHaveProperty('collaborationMode')
      const offset = client.requests.length
      await expect(runtime.request('runtime.tasks.interrupt_and_send',
        request(created.taskId, 'Plan this next', 'plan')
      )).rejects.toMatchObject({ name: 'RuntimeInputRejectedError' })
      expect(runtime.activeTurnByTask.get(created.taskId)?.turnId).toBe('plan-thread-turn')
      client.emitNotification('turn/completed', {
        threadId: 'plan-thread',
        turn: { id: 'plan-thread-turn', status: 'completed' },
      })
      await vi.waitFor(() => expect(runtime.activeTurnByTask.has(created.taskId)).toBe(false))
      await expect(runtime.request('runtime.tasks.rollback',
        request(created.taskId, 'Plan a replacement', 'plan')
      )).rejects.toMatchObject({ name: 'RuntimeInputRejectedError' })
      expect(client.requests.slice(offset).filter(row =>
        ['turn/start', 'turn/interrupt', 'thread/rollback'].includes(row.method)
      )).toEqual([])
    } finally {
      await runtime.disposeAsync()
    }
  })

  test('retries a failed turn with its saved mode rather than the current draft', async () => {
    const { runtime, create, request, starts } = setup()
    try {
      const created = await create('plan')
      await runtime.request('runtime.tasks.send', {
        ...request(created.taskId, '', 'default'),
        retryFromTurnId: 'plan-thread-turn',
      })
      expect(starts()).toHaveLength(2)
      expect(starts()[1].params).toMatchObject({ retryFromTurnId: 'plan-thread-turn', input: [] })
      expect(starts()[1].params).not.toHaveProperty('collaborationMode')
    } finally {
      await runtime.disposeAsync()
    }
  })

  test.each([
    { computerUse: { approved: true, target: 'local_windows_desktop' } },
    { turnMode: 'moa-plan' },
  ])('rejects incompatible options before a planning thread or replacement starts (%j)', async conflicting => {
    const { client, runtime, create, request, starts } = setup()
    try {
      await expect(runtime.request('runtime.tasks.create', {
        ...request('planning-conflict', 'Plan complex work', 'plan'), ...conflicting,
      })).rejects.toMatchObject({ name: 'TaskCreationRejectedError' })
      expect(client.requests.some(row => row.method === 'thread/start')).toBe(false)
      expect(starts()).toHaveLength(0)

      const created = await create('default')
      await expect(runtime.request('runtime.tasks.interrupt_and_send', {
        ...request(created.taskId, 'Plan the next change', 'plan'), ...conflicting,
      })).rejects.toMatchObject({ name: 'RuntimeInputRejectedError' })
      expect(starts()).toHaveLength(1)
      expect(client.requests.some(row => row.method === 'turn/interrupt')).toBe(false)
    } finally {
      await runtime.disposeAsync()
    }
  })
})
