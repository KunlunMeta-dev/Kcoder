import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MobileRpcError, type JsonRecord } from '@/gateway/rpc';
import { TaskRuntime, taskRuntimeTestHelpers } from './task-runtime';
import { TaskRuntimeRegistry } from './task-runtime/registry';
import { FakeClient, profile, server } from './task-runtime/fixture.test-support';
import { parseExpectedSessionAddress } from './task-runtime/session-address-expectation';
import { startRuntimeTranscriptPublication } from './task-runtime/cache-publication';
import type { SessionAddress } from '../../../shared/peerAgentMessage';
import { resetTaskRuntimeAsyncStorage } from '@/test/task-runtime-async-storage-fixture';

vi.mock('@/gateway/http', () => ({ ensureGatewayAuthorization: vi.fn(async () => {}), gatewaySessionExpired: vi.fn(async () => false) }));
vi.mock('@react-native-async-storage/async-storage', async () => {
  const { taskRuntimeAsyncStorage } = await import('@/test/task-runtime-async-storage-fixture');
  return { default: taskRuntimeAsyncStorage };
});

const address = { targetId: 'native-target', workspaceId: 'native-workspace', threadId: 'thread-1' };
const runtimes: TaskRuntime[] = [];
class ExpectedClient extends FakeClient {
  readonly events: Array<{ kind: string; address?: SessionAddress }> = [];
  constructor(private readonly supported = true) { super([]); }
  expectSessionAddress(value: SessionAddress) {
    if (!this.supported) throw new MobileRpcError('Original address verification unavailable', -1, 'protocol', 'not-sent');
    this.events.push({ kind: 'expect', address: { ...value } });
  }
  async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.events.push({ kind: method });
    return super.request(method, params);
  }
}
beforeEach(() => { resetTaskRuntimeAsyncStorage(); });
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); taskRuntimeTestHelpers.resetConnector(); vi.restoreAllMocks(); });

it('keeps complete canonical route data and rejects malformed, duplicate or conflicting thread selectors', () => {
  const parsed = parseExpectedSessionAddress(JSON.stringify(address), address.threadId);
  expect(parsed).toEqual(address); expect(Object.isFrozen(parsed)).toBe(true);
  expect(parseExpectedSessionAddress(undefined, address.threadId)).toBeUndefined();
  for (const value of ['', '{', [JSON.stringify(address)], JSON.stringify({ ...address, threadId: 'other' }), JSON.stringify({ ...address, extra: true })])
    expect(() => parseExpectedSessionAddress(value, address.threadId)).toThrow();
});

it('constrains the initial connection and each replacement before resume or history requests', async () => {
  const clients = [new ExpectedClient(), new ExpectedClient()];
  let number = 0;
  taskRuntimeTestHelpers.setConnector(vi.fn(async () => clients[number++] as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: address.threadId, cwd: '/workspace', expectedSessionAddress: address });
  runtimes.push(runtime);
  expect(clients[0].events[0]).toEqual({ kind: 'expect', address });
  expect(runtime.reconnectContext?.expectedSessionAddress).toEqual(address);
  expect(Object.isFrozen(runtime.reconnectContext?.expectedSessionAddress)).toBe(true);
  await runtime.performReconnect();
  expect(clients[1].events[0]).toEqual({ kind: 'expect', address });
  expect(clients[1].events.some(event => event.kind === 'thread/resume')).toBe(true);
});

it('cannot drop the address constraint to resume through an old Gateway', async () => {
  const client = new ExpectedClient(false);
  taskRuntimeTestHelpers.setConnector(vi.fn(async () => client as never) as never);
  await expect(TaskRuntime.resume({ profile, server, threadId: address.threadId, cwd: '/workspace', expectedSessionAddress: address }))
    .rejects.toMatchObject({ reason: 'protocol', delivery: 'not-sent' });
  expect(client.events).toEqual([]); expect(client.closed).toBe(true);
});

it('keeps same-alias same-SID runtimes for different canonical targets separate', async () => {
  taskRuntimeTestHelpers.setConnector(vi.fn(async () => new ExpectedClient() as never) as never);
  const other = { ...address, targetId: 'other-native-target' };
  const first = await TaskRuntime.resume({ profile, server, threadId: address.threadId, cwd: '/workspace', expectedSessionAddress: address });
  const second = await TaskRuntime.resume({ profile, server, threadId: address.threadId, cwd: '/workspace', expectedSessionAddress: other });
  runtimes.push(first, second);
  const registry = new TaskRuntimeRegistry();
  registry.put(profile.id, server.id, first); registry.put(profile.id, server.id, second);
  expect(first.isDisposed()).toBe(false);
  expect(registry.getForTarget(profile, server, address.threadId, '/workspace', address)).toBe(first);
  expect(registry.getForTarget(profile, server, address.threadId, '/workspace', other)).toBe(second);
  expect(registry.getForTarget(profile, server, address.threadId, '/workspace')).toBeUndefined();
  registry.removeProfile(profile.id);
});

it('does not read or publish legacy alias-only transcript caches for a constrained navigation', () => {
  const cache = { captureWorkspacePublisherFence: vi.fn(), capturePublisherLease: vi.fn() };
  const publication = startRuntimeTranscriptPublication({ profile, server, cwd: '/workspace', threadId: address.threadId, expectedSessionAddress: address }, cache as never);
  publication.freeze(); publication.bind(TaskRuntime.demo(address.threadId), null);
  expect(cache.captureWorkspacePublisherFence).not.toHaveBeenCalled();
  expect(cache.capturePublisherLease).not.toHaveBeenCalled();
});
