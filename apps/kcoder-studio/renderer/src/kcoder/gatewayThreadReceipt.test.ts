import { describe, expect, test, vi } from 'vitest'
import { GatewayRpcError } from './gatewayRpc'
import { startThreadWithReceipt, ThreadCreationUnknownError } from './gatewayThreadReceipt'
import type { GatewayClient } from './gatewayRuntimeTypes'

function client(request: ReturnType<typeof vi.fn>) {
  return { request, close: vi.fn(), supportsExperimental: () => true } as unknown as GatewayClient
}
describe('thread creation acceptance recovery', () => {
  test('confirms the acknowledged creation before its caller can send another write', async () => {
    const request = vi.fn().mockResolvedValueOnce({ thread: { id: 'created-thread' } })
      .mockResolvedValueOnce({ receipt: {
        threadId: 'created-thread', status: 'ready', thread: { id: 'created-thread' },
      } })
    const first = client(request)
    const recover = vi.fn()
    await expect(startThreadWithReceipt(first, { clientRequestId: 'create-once' }, recover))
      .resolves.toMatchObject({ client: first, result: { thread: { id: 'created-thread' } } })
    expect(request.mock.calls).toEqual([
      ['thread/start', { clientRequestId: 'create-once' }],
      ['thread/creation/read', { clientRequestId: 'create-once' }],
    ])
    expect(recover).not.toHaveBeenCalled()
  })
  test.each(['created-thread', 'other-thread'])('settles a host switch after an acknowledged start: %s', async threadId => {
    const initial = vi.fn().mockResolvedValueOnce({ thread: { id: 'created-thread' } })
      .mockRejectedValueOnce(new GatewayRpcError('host switched', -1, undefined, 'runtime-session', 'connection'))
    const first = client(initial)
    const request = vi.fn().mockResolvedValueOnce({ receipt: {
      threadId, status: 'ready', thread: { id: threadId },
    } }).mockResolvedValueOnce({ thread: { id: threadId } })
    const recovered = client(request)
    const result = startThreadWithReceipt(first, { clientRequestId: 'create-once' }, async () => recovered)
    if (threadId === 'created-thread') {
      await expect(result).resolves.toMatchObject({ client: recovered })
      expect(request.mock.calls[1]).toEqual(['thread/resume', { threadId }])
    } else {
      await expect(result).rejects.toBeInstanceOf(ThreadCreationUnknownError)
      expect(request).toHaveBeenCalledTimes(1)
      expect(recovered.close).toHaveBeenCalledOnce()
    }
    expect(initial.mock.calls.map(([method]) => method)).toEqual(['thread/start', 'thread/creation/read'])
    expect(request.mock.calls.some(([method]) => ['thread/start', 'thread/delete'].includes(method))).toBe(false)
  })
})

describe.each(['thread/start', 'thread/fork'] as const)('%s acceptance recovery', method => {
  test('looks up then resumes the original creation without a second start', async () => {
    const first = client(vi.fn().mockRejectedValue(new GatewayRpcError('lost', -1)))
    const request = vi.fn().mockResolvedValueOnce({ receipt: {
      threadId: 'created-thread', status: 'ready', thread: { id: 'created-thread' },
    } }).mockResolvedValueOnce({ thread: { id: 'created-thread' } })
    const recovered = client(request)
    const result = await startThreadWithReceipt(first, { clientRequestId: 'create-once' }, async () => recovered, method)
    expect(result.client).toBe(recovered)
    expect(request.mock.calls).toEqual([
      ['thread/creation/read', { clientRequestId: 'create-once' }],
      ['thread/resume', { threadId: 'created-thread' }],
    ])
    expect(first.request).toHaveBeenCalledTimes(1)
    expect(first.request).toHaveBeenCalledWith(method, expect.any(Object))
  })
  test('reconnects once after late initialization and reconciles the same creation', async () => {
    const first = client(vi.fn().mockRejectedValue(new GatewayRpcError('lost', -1)))
    const request = vi.fn().mockResolvedValueOnce({ receipt: {
      threadId: 'created-thread', status: 'ready', thread: { id: 'created-thread' },
    } }).mockResolvedValueOnce({ thread: { id: 'created-thread' } })
    const recovered = client(request)
    const recover = vi.fn().mockRejectedValueOnce(
      new GatewayRpcError('late initialization', -1, undefined, 'runtime-session', 'connection')
    ).mockResolvedValueOnce(recovered)
    await expect(startThreadWithReceipt(first, { clientRequestId: 'create-once' }, recover))
      .resolves.toMatchObject({ client: recovered })
    expect(recover).toHaveBeenCalledTimes(2)
    expect(first.request).toHaveBeenCalledOnce()
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/creation/read', 'thread/resume'])
  })
  test('bounds failed initialization recovery without replaying a start', async () => {
    const first = client(vi.fn().mockRejectedValue(new GatewayRpcError('lost', -1)))
    const recover = vi.fn().mockRejectedValue(
      new GatewayRpcError('unavailable', -1, undefined, 'runtime-session', 'connection')
    )
    await expect(startThreadWithReceipt(first, { clientRequestId: 'id' }, recover))
      .rejects.toBeInstanceOf(ThreadCreationUnknownError)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(first.request).toHaveBeenCalledOnce()
  })
  test.each([
    new Error('target scope changed'),
    new GatewayRpcError('authorization refused', -32088, undefined, 'runtime-session', 'remote'),
    new DOMException('owner cancelled', 'AbortError'),
  ])('does not retry a scope, authorization or cancellation failure: %s', async failure => {
    const first = client(vi.fn().mockRejectedValue(new GatewayRpcError('lost', -1)))
    const recover = vi.fn().mockRejectedValue(failure)
    await expect(startThreadWithReceipt(first, { clientRequestId: 'id' }, recover))
      .rejects.toBeInstanceOf(ThreadCreationUnknownError)
    expect(recover).toHaveBeenCalledOnce()
    expect(first.request).toHaveBeenCalledOnce()
  })
  test.each([null, { threadId: 'a', status: 'unknown' }, {
    threadId: 'a', status: 'ready', thread: { id: 'b' },
  }])('keeps uncertain creation without resending or leaking its connection', async receipt => {
    const first = client(vi.fn().mockRejectedValue(new GatewayRpcError('lost', -1)))
    const request = vi.fn().mockResolvedValue({ receipt })
    const recovered = client(request)
    await expect(startThreadWithReceipt(first, { clientRequestId: 'id' }, async () => recovered, method))
      .rejects.toBeInstanceOf(ThreadCreationUnknownError)
    expect(request).toHaveBeenCalledTimes(1)
    expect(recovered.close).toHaveBeenCalledTimes(1)
    expect(first.request).toHaveBeenCalledTimes(1)
    expect(first.request).toHaveBeenCalledWith(method, expect.any(Object))
  })
  test('remote refusal never becomes a creation lookup', async () => {
    const refused = new GatewayRpcError('refused', -32602, undefined, undefined, 'remote')
    const recover = vi.fn()
    await expect(startThreadWithReceipt(client(vi.fn().mockRejectedValue(refused)), {}, recover, method)).rejects.toBe(refused)
    expect(recover).not.toHaveBeenCalled()
  })
})
