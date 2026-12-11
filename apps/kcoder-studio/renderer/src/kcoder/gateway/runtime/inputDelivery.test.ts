import { expect, test, vi } from 'vitest'
import { inputDelivery } from './inputDelivery'
import type { GatewayRuntimeCore } from './core'
import type { GatewayClient } from '../../gatewayRuntimeTypes'
import { captureAccountContextRevision, notifyAccountContextChange } from '../../accountContextEvents'
import { NativeHistoryOnlyError, rememberHistoryOnlyTask } from './historyOnlyTask'
import { settleSteerNotification, trySteerRunningTurn } from './turnSteer'

function fixture() {
  const task = {
    taskId: 'task',
    serverId: 'delivery-server',
    threadId: 'thread',
    workspacePath: '/workspace',
  }
  let status: string | null = 'running'
  const client = {
    supportsExperimental: () => true,
    request: vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'turn/receipt/read')
        return { receipt: status ? { threadId: 'thread', turnId: 'original-turn', status } : null }
      status = 'interrupted'
      return { interrupted: true }
    }),
  }
  const generations = new Map<string, object>()
  const core = {
    tasks: new Map([['task', task]]),
    clientByTask: new Map([['task', client]]),
    appServerDisconnectedClients: new Set(),
    configurationEpochByTarget: generations,
    captureReadSource: (targetId: string) => {
      const current = generations.get(targetId)
      return () => current === generations.get(targetId)
    },
    resolveTaskId: (id: string) => id,
    taskConnection: vi.fn(async () => ({ taskId: 'task', task, client })),
  } as unknown as GatewayRuntimeCore
  const params = {
    address: {
      deviceId: task.serverId,
      taskId: task.taskId,
      threadId: task.threadId,
      workspacePath: '/workspace',
    },
    clientMessageId: 'input-one',
    action: 'cancel',
  }
  return {
    core,
    task,
    client,
    params,
    status: (value: string | null) => {
      status = value
    },
  }
}

test('cancellation reads the original receipt and interrupts only its exact turn', async () => {
  const f = fixture()
  expect(await inputDelivery(f.core, f.params)).toEqual({
    status: 'interrupted',
    turnId: 'original-turn',
  })
  expect(f.client.request).toHaveBeenCalledWith('turn/receipt/read', {
    threadId: 'thread',
    clientMessageId: 'input-one',
  })
  expect(f.client.request).toHaveBeenCalledWith('turn/interrupt', {
    threadId: 'thread',
    turnId: 'original-turn',
  })
})

test.each(['completed', 'failed', 'interrupted'])(
  'a %s input is never interrupted or replayed',
  async status => {
    const f = fixture()
    f.status(status)
    expect((await inputDelivery(f.core, f.params)).status).toBe(
      status === 'failed' ? 'execution_failed' : status
    )
    expect(f.client.request).toHaveBeenCalledTimes(1)
  }
)

test('absence or an unreadable receipt stays unknown and never authorizes a mutation', async () => {
  const f = fixture()
  f.status(null)
  expect(await inputDelivery(f.core, f.params)).toEqual({ status: 'unknown' })
  expect(f.client.request).toHaveBeenCalledTimes(1)
})

test('a known admission with an unknown outcome retains its original identity without interrupting', async () => {
  const f = fixture()
  f.status('unknown')
  expect(await inputDelivery(f.core, f.params)).toEqual({ status: 'unknown', turnId: 'original-turn' })
  expect(f.client.request).toHaveBeenCalledExactlyOnceWith('turn/receipt/read', {
    threadId: 'thread', clientMessageId: 'input-one',
  })
})

test('a dropped steer settles to rejection after this client refused an unsafe mode fallback', async () => {
  const f = fixture()
  const client = f.client as unknown as GatewayClient
  const guidance = {
    taskId: f.task.taskId, serverId: f.task.serverId, threadId: f.task.threadId,
    turnId: 'original-turn', guidanceId: f.params.clientMessageId,
    message: 'Refine the plan', prompt: 'Refine the plan',
  }
  const response = { threadId: guidance.threadId, turnId: guidance.turnId, clientMessageId: guidance.guidanceId }
  f.client.request.mockImplementation(async method => {
    if (method === 'turn/steer') return { status: 'queued', turnId: guidance.turnId, steerId: 7 }
    if (method === 'turn/steer/receipt/read') return { receipt: { ...response, status: 'dropped' } }
    return { receipt: null }
  })
  await expect(trySteerRunningTurn(f.core, client, guidance)).resolves.toMatchObject({ kind: 'queued' })
  const read = { ...f.params, action: 'read', deliveryMode: 'guidance' }
  await expect(inputDelivery(f.core, read)).resolves.toEqual({ status: 'unknown' })
  await settleSteerNotification(f.core, 'turn/steer/dropped', {
    ...response, steerId: 7, text: guidance.prompt,
  }, guidance.serverId, client)
  await expect(inputDelivery(f.core, read)).resolves.toMatchObject({ status: 'rejected', error: expect.any(String) })
  await expect(inputDelivery(f.core, { ...read, expectedTurnId: 'foreign-turn' }))
    .resolves.toMatchObject({ status: 'unknown' })
  expect(f.client.request.mock.calls.map(([method]) => method))
    .not.toContain('turn/start')
})

test('the original input receipt may be observed in a history-only task without reclaiming or stopping it', async () => {
  const f = fixture()
  const task = f.core.tasks.get(f.task.taskId)!
  const server = { id: task.serverId }
  f.core.clientByTask.delete(task.taskId)
  f.core.taskConnection = vi.fn(async () => { throw new NativeHistoryOnlyError() })
  f.core.taskDescriptor = vi.fn().mockResolvedValue({ taskId: task.taskId, task, server })
  f.core.assertCommandTarget = vi.fn(async () => undefined)
  f.core.withTransientClient = vi.fn(async (_server, operation) => operation(f.client as unknown as GatewayClient))
  rememberHistoryOnlyTask(f.core, task, captureAccountContextRevision())
  f.status('completed')
  await expect(inputDelivery(f.core, { ...f.params, action: 'read' })).resolves.toEqual({
    status: 'completed', turnId: 'original-turn',
  })
  expect(f.core.withTransientClient).toHaveBeenCalledExactlyOnceWith(server, expect.any(Function), task.workspacePath, false)
  await expect(inputDelivery(f.core, f.params)).rejects.toBeInstanceOf(NativeHistoryOnlyError)
  expect(f.client.request).toHaveBeenCalledExactlyOnceWith('turn/receipt/read', {
    threadId: 'thread', clientMessageId: 'input-one',
  })
})

test('completion racing with cancellation wins without stopping the new turn', async () => {
  const f = fixture()
  f.client.request.mockImplementation(async method => {
    if (method === 'turn/interrupt') {
      f.status('completed')
      return { interrupted: false }
    }
    return {
      receipt: {
        threadId: 'thread',
        turnId: 'original-turn',
        status: f.client.request.mock.calls.length === 1 ? 'running' : 'completed',
      },
    }
  })
  expect((await inputDelivery(f.core, f.params)).status).toBe('completed')
  expect(f.client.request.mock.calls.filter(([method]) => method === 'turn/interrupt')).toEqual([
    ['turn/interrupt', { threadId: 'thread', turnId: 'original-turn' }],
  ])
})

test('an interrupt acknowledgement alone is not proof of terminal cancellation', async () => {
  const f = fixture()
  f.client.request.mockImplementation(async method =>
    method === 'turn/interrupt'
      ? { interrupted: true }
      : { receipt: { threadId: 'thread', turnId: 'original-turn', status: 'running' } }
  )
  expect(await inputDelivery(f.core, f.params)).toEqual({
    status: 'running',
    turnId: 'original-turn',
  })
})

test.each(['device', 'thread', 'workspace'])(
  'a stale %s address cannot read or stop another owner',
  async field => {
    const f = fixture()
    if (field === 'device') f.params.address.deviceId = 'other'
    if (field === 'thread') f.params.address.threadId = 'other'
    if (field === 'workspace') f.params.address.workspacePath = '/other'
    await expect(inputDelivery(f.core, f.params)).rejects.toThrow('owner changed')
    expect(f.client.request).not.toHaveBeenCalled()
  }
)

test('an account change during receipt lookup prevents the subsequent interrupt', async () => {
  const f = fixture()
  f.client.request.mockImplementation(async () => {
    notifyAccountContextChange(f.task.serverId)
    return { receipt: { threadId: 'thread', turnId: 'original-turn', status: 'running' } }
  })
  await expect(inputDelivery(f.core, f.params)).rejects.toThrow('owner changed')
  expect(f.client.request).toHaveBeenCalledTimes(1)
})

test.each(['replacement', 'disconnect'])('a %s during the receipt read cannot project its result or interrupt', async change => {
  const f = fixture()
  f.client.request.mockImplementation(async () => {
    if (change === 'replacement') f.core.clientByTask.set(f.task.taskId, { ...f.client } as unknown as GatewayClient)
    else f.core.appServerDisconnectedClients.add(f.client as unknown as GatewayClient)
    return { receipt: { threadId: f.task.threadId, turnId: 'original-turn', status: 'running' } }
  })
  await expect(inputDelivery(f.core, f.params)).rejects.toThrow('owner changed')
  expect(f.client.request).toHaveBeenCalledTimes(1)
  expect(f.client.request).not.toHaveBeenCalledWith('turn/interrupt', expect.anything())
})

test('legacy pane addresses resolve their thread from the original task binding', async () => {
  const f = fixture()
  const address: Record<string, unknown> = { ...f.params.address }
  delete address.threadId
  expect((await inputDelivery(f.core, { ...f.params, address })).status).toBe('interrupted')
  expect(f.client.request).toHaveBeenCalledWith('turn/interrupt', {
    threadId: 'thread',
    turnId: 'original-turn',
  })
})

test('an original turn fence prevents a changed receipt mapping from stopping a replacement', async () => {
  const f = fixture()
  expect(await inputDelivery(f.core, { ...f.params, expectedTurnId: 'older-turn' })).toEqual({
    status: 'unknown',
    turnId: 'older-turn',
  })
  expect(f.client.request).toHaveBeenCalledTimes(1)
})

test.each([
  ['completed', 'completed'], ['failed', 'execution_failed'], ['interrupted', 'interrupted'],
])('a %s submission receipt resolves a stale turn fence without interrupting', async (status, expected) => {
  const f = fixture()
  f.status(status)
  expect(await inputDelivery(f.core, { ...f.params, expectedTurnId: 'stale-turn' })).toEqual({
    status: expected, turnId: 'original-turn', reconciledFromTurnId: 'stale-turn',
  })
  expect(f.client.request).toHaveBeenCalledExactlyOnceWith('turn/receipt/read', {
    threadId: 'thread', clientMessageId: 'input-one',
  })
})

test.each(['', 'x'.repeat(1025)])(
  'an invalid turn fence is rejected before any RPC',
  async expectedTurnId => {
    const f = fixture()
    await expect(inputDelivery(f.core, { ...f.params, expectedTurnId })).rejects.toThrow(
      'Invalid input delivery identity'
    )
    expect(f.core.taskConnection).not.toHaveBeenCalled()
    expect(f.client.request).not.toHaveBeenCalled()
  }
)

test.each([
  ['queued', 'accepted'], ['applied', 'applied'],
])('guidance %s uses its mailbox receipt without interrupting its containing turn', async (status, expected) => {
  const f = fixture()
  f.client.request.mockResolvedValue({ receipt: { threadId: 'thread', clientMessageId: 'input-one', turnId: 'original-turn', status } })
  expect(await inputDelivery(f.core, { ...f.params, action: 'read', deliveryMode: 'guidance' })).toEqual(expected === 'accepted' ? { status: expected } : { status: expected, turnId: 'original-turn' })
  expect(f.client.request).toHaveBeenCalledExactlyOnceWith('turn/steer/receipt/read', { threadId: 'thread', clientMessageId: 'input-one' })
})

test.each(['read', 'cancel'])('guidance %s resolves an applied receipt after the stored turn changed', async action => {
  const f = fixture()
  f.client.request.mockResolvedValue({ receipt: { threadId: 'thread', clientMessageId: 'input-one', turnId: 'original-turn', status: 'applied' } })
  expect(await inputDelivery(f.core, { ...f.params, action, deliveryMode: 'guidance', expectedTurnId: 'stale-turn' })).toEqual({
    status: 'applied', turnId: 'original-turn', reconciledFromTurnId: 'stale-turn',
  })
  expect(f.client.request).toHaveBeenCalledExactlyOnceWith('turn/steer/receipt/read', { threadId: 'thread', clientMessageId: 'input-one' })
})

test.each([{ threadId: 'other-thread' }, { clientMessageId: 'other-input' }, { status: 'queued' }])(
  'a guidance receipt with %j cannot replace the stale turn fence',
  async override => {
    const f = fixture()
    f.client.request.mockResolvedValueOnce({
      receipt: { threadId: 'thread', clientMessageId: 'input-one', turnId: 'original-turn', status: 'applied', ...override },
    })
    expect(await inputDelivery(f.core, { ...f.params, deliveryMode: 'guidance', expectedTurnId: 'stale-turn' })).toEqual({
      status: 'unknown', turnId: 'stale-turn',
    })
    expect(f.client.request.mock.calls.map(([method]) => method)).toEqual(['turn/steer/receipt/read', 'turn/receipt/read'])
  }
)

test('cancel intent on a queued steer does not interrupt its containing turn', async () => {
  const f = fixture()
  f.client.request.mockResolvedValue({ receipt: { threadId: 'thread', clientMessageId: 'input-one', turnId: 'original-turn', status: 'queued' } })
  expect(await inputDelivery(f.core, { ...f.params, deliveryMode: 'guidance' })).toEqual({ status: 'accepted' })
  expect(f.client.request).toHaveBeenCalledTimes(1)
})


test('a dropped steer does not prove that its automatic fallback was rejected', async () => {
  const f = fixture()
  f.client.request.mockImplementation(async method => method === 'turn/steer/receipt/read'
    ? { receipt: { threadId: 'thread', clientMessageId: 'input-one', turnId: 'original-turn', status: 'dropped' } }
    : { receipt: null })
  expect(await inputDelivery(f.core, { ...f.params, deliveryMode: 'guidance' })).toEqual({ status: 'unknown' })
  expect(f.client.request.mock.calls.map(([method]) => method)).toEqual(['turn/steer/receipt/read', 'turn/receipt/read'])
})

test('an unavailable guidance mailbox cannot hide a durable receipt for its fallback turn', async () => {
  const f = fixture()
  f.client.request.mockRejectedValueOnce(new Error('Mailbox unavailable')).mockResolvedValueOnce({
    receipt: { threadId: 'thread', turnId: 'fallback-turn', status: 'completed' },
  })
  await expect(inputDelivery(f.core, { ...f.params, action: 'read', deliveryMode: 'guidance' }))
    .resolves.toEqual({ status: 'completed', turnId: 'fallback-turn' })
  expect(f.client.request.mock.calls.map(([method]) => method)).toEqual(['turn/steer/receipt/read', 'turn/receipt/read'])
})


test('a dropped steer may resolve to its original-ID fallback on another turn', async () => {
  const f = fixture()
  f.client.request.mockImplementation(async method => method === 'turn/steer/receipt/read'
    ? { receipt: { threadId: 'thread', clientMessageId: 'input-one', turnId: 'original-turn', status: 'dropped' } }
    : { receipt: { threadId: 'thread', turnId: 'fallback-turn', status: 'running' } })
  expect(await inputDelivery(f.core, { ...f.params, action: 'read', deliveryMode: 'guidance' })).toEqual({ status: 'running', turnId: 'fallback-turn' })
})


test.each(['configuration', 'connection'] as const)('a changed %s during receipt lookup cannot publish or interrupt', async boundary => {
  const f = fixture()
  const connection = { connectionId: 'original-socket' }
  Object.assign(f.client, { diagnosticConnection: connection })
  f.client.request.mockImplementation(async () => {
    if (boundary === 'configuration') f.core.configurationEpochByTarget.set(f.task.serverId, {})
    else connection.connectionId = 'replacement-socket'
    return { receipt: { threadId: f.task.threadId, turnId: 'original-turn', status: 'running' } }
  })
  await expect(inputDelivery(f.core, f.params)).rejects.toThrow('owner changed')
  expect(f.client.request.mock.calls.map(([method]) => method)).toEqual(['turn/receipt/read'])
})


test('a configuration change while acquiring the task connection prevents the first receipt RPC', async () => {
  const f = fixture()
  f.core.taskConnection = vi.fn(async () => {
    f.core.configurationEpochByTarget.set(f.task.serverId, {})
    return { taskId: f.task.taskId, task: f.task, client: f.client }
  }) as unknown as typeof f.core.taskConnection
  await expect(inputDelivery(f.core, f.params)).rejects.toThrow('owner changed')
  expect(f.client.request).not.toHaveBeenCalled()
})
