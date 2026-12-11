import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/gateway/http', () => ({ ensureGatewayAuthorization: vi.fn(async () => {}), gatewaySessionExpired: vi.fn(async () => false) }));
vi.mock('@/gateway/connection-routes', () => ({ resolveGatewayRoute: async (value: { baseUrl: string }) => value.baseUrl, invalidateGatewayRoute: vi.fn() }));
vi.mock('@/gateway/peer-transport', () => ({ isPeerTransportUrl: () => false, isPeerTransportAlive: () => true, createPeerSocket: vi.fn() }));
import { MobileRpcError, GatewayRpcClient, type JsonRecord } from '@/gateway/rpc';
import { TaskRuntime } from './core';
import { taskRuntimeTestHelpers } from './connectionFactory';
import { profile, server, FakeClient } from './fixture.test-support';
import { THREAD_OWNERSHIP_ERRORS_CAPABILITY } from '../../../../shared/threadOwnership.mjs';

const address = { targetId: 'original-target', workspaceId: 'original-workspace', threadId: 'thread-1' };
const refusal = (data: unknown = { version: 1, reason: 'ownedElsewhere', threadId: 'thread-1' }, code = -32022) =>
  new MobileRpcError('Untrusted message text is not an admission signal', code, 'remote', 'unknown', undefined, data);

class Reader extends FakeClient {
  calls: Array<{ method: string; params?: JsonRecord }> = [];
  gate: string | undefined;
  expected: typeof address | undefined;
  current = true;
  capability = true;
  failure: unknown = refusal();
  cwd = '/workspace';
  beforeRead: (() => void) | undefined;
  constructor() { super([]); }
  override supportsExperimental(name: string) { return name === THREAD_OWNERSHIP_ERRORS_CAPABILITY ? this.capability : name === 'threadIndexedPagesV1'; }
  expectSessionAddress(value: typeof address) { this.expected = value; this.calls.push({ method: 'expect' }); }
  restrictToHistoryReads(threadId: string) { this.gate = threadId; this.calls.push({ method: 'restrict' }); }
  matchesRetainedAttachmentOwner() { return this.current && !this.closed; }
  override matchesRuntimeOwner() { return this.current && !this.gate && !this.closed; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    if (this.gate && (!['thread/read', 'thread/read/indexed', 'thread/presence/read'].includes(method) || params.threadId !== this.gate)) throw Error('read_only_gate');
    this.calls.push({ method, params: { ...params, ...(this.expected ? { expectedSessionAddress: this.expected } : {}) } });
    if (method === 'thread/resume') throw this.failure;
    if (method === 'thread/read/indexed') {
      this.beforeRead?.();
      return { thread: { id: 'thread-1', title: 'Original', cwd: this.cwd, status: 'running' },
        messages: [{ id: 'original-user', role: 'user', content: 'Original user body' },
          { id: 'original-assistant', role: 'assistant', content: 'Original history body' }], hasMoreBefore: false } as T;
    }
    throw Error('unexpected_rpc');
  }
}
const open = (client: Reader, extra: Record<string, unknown> = {}) => {
  taskRuntimeTestHelpers.setConnector(async () => client as unknown as GatewayRpcClient);
  return TaskRuntime.resume({ profile, server, cwd: '/workspace', threadId: 'thread-1',
    expectedSessionAddress: address, isCurrentOwner: () => true, ...extra });
};
afterEach(() => taskRuntimeTestHelpers.resetConnector());

describe('new Native-owned-elsewhere online original history', () => {
  it('uses the typed refusal and normal constrained read, then blocks writes before RPC or local mutation', async () => {
    const client = new Reader();const runtime = await open(client);
    try {
      expect(runtime.isHistoryReadOnly()).toBe(true);expect(runtime.getSnapshot().historyReadOnly).toBe(true);
      expect(runtime.getSnapshot().messages.map(row => row.content)).toEqual(['Original user body', 'Original history body']);
      expect(runtime.getSnapshot().running).toBe(false);
      expect(client.calls.filter(row => row.method.startsWith('thread/')).map(row => row.method)).toEqual(['thread/resume', 'thread/read/indexed']);
      for (const row of client.calls.filter(row => row.method.startsWith('thread/'))) expect(row.params?.expectedSessionAddress).toEqual(address);
      const before = client.calls.length;
      await expect(runtime.send('Must not dispatch')).rejects.toThrow();
      await expect(runtime.rename('Must not persist')).rejects.toThrow();
      await expect(runtime.setTurnPreferences('another-model')).rejects.toThrow();
      await expect(runtime.request('turn/start', { threadId: 'thread-1' })).rejects.toThrow();
      expect(() => runtime.setPermissionMode('yolo')).toThrow();
      expect(client.calls).toHaveLength(before);
      runtime.patch({ historyReadOnly: false, running: true });
      expect(runtime.getSnapshot().historyReadOnly).toBe(true);expect(runtime.getSnapshot().running).toBe(false);
    } finally { runtime.close(); }
  });

  it.each(['missing-capability', 'plain-code', 'wrong-thread', 'extra-fields', 'wrong-code'])(
    'does not read history after %s rejection', async kind => {
      const client = new Reader();
      if (kind === 'missing-capability') client.capability = false;
      if (kind === 'plain-code') client.failure = new MobileRpcError('session is already active in another app-server: /must-not-parse', -32022, 'remote');
      if (kind === 'wrong-thread') client.failure = refusal({ version: 1, reason: 'ownedElsewhere', threadId: 'another-thread' });
      if (kind === 'extra-fields') client.failure = refusal({ version: 1, reason: 'ownedElsewhere', threadId: 'thread-1', grant: true });
      if (kind === 'wrong-code') client.failure = refusal(undefined, -32603);
      await expect(open(client)).rejects.toBeDefined();
      expect(client.calls.some(row => row.method === 'thread/read/indexed')).toBe(false);expect(client.closed).toBe(true);
    });

  it.each(['cwd', 'account', 'route-owner'])('rejects stale history after %s drift without adopting the reader', async kind => {
    const client = new Reader();let current = true;
    client.beforeRead = () => { if (kind === 'cwd') client.cwd = '/other';else if (kind === 'account') client.current = false;else current = false; };
    if (kind === 'cwd') client.cwd = '/other';
    await expect(open(client, { isCurrentOwner: () => current })).rejects.toBeDefined();expect(client.closed).toBe(true);
  });

  it('reinstalls the reader gate on reconnect and never resumes or promotes execution', async () => {
    const first = new Reader();const runtime = await open(first);const next = new Reader();
    taskRuntimeTestHelpers.setConnector(async () => next as unknown as GatewayRpcClient);
    try {
      await runtime.reconnectNow();
      expect(runtime.isHistoryReadOnly()).toBe(true);expect(runtime.getSnapshot().connected).toBe(true);
      expect(next.calls[0].method).toBe('expect');expect(next.calls[1].method).toBe('restrict');
      expect(next.calls.some(row => row.method === 'thread/resume')).toBe(false);
      expect(next.calls.filter(row => row.method.startsWith('thread/')).map(row => row.method)).toEqual(['thread/read/indexed']);
      await expect(runtime.send('Must stay read only')).rejects.toThrow();
    } finally { runtime.close(); }
  });

  it('rejects reconnect capability loss before any task RPC and retains the refusal latch', async () => {
    const first = new Reader();const runtime = await open(first);const next = new Reader();next.capability = false;
    taskRuntimeTestHelpers.setConnector(async () => next as unknown as GatewayRpcClient);
    try {
      await runtime.reconnectNow();
      expect(runtime.isHistoryReadOnly()).toBe(true);expect(runtime.getSnapshot().connected).toBe(false);
      expect(next.closed).toBe(true);expect(next.calls.some(row => row.method.startsWith('thread/'))).toBe(false);
    } finally { runtime.close(); }
  });

  it('handles the actual RPC connection closed lifecycle event without granting execution', async () => {
    const originalSocket = globalThis.WebSocket;
    class WireSocket {
      static OPEN = 1;static instances: WireSocket[] = [];
      readyState = 1;onopen: (() => void) | null = null;onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;onmessage: ((event: { data: string }) => void) | null = null;
      methods: string[] = [];
      constructor() { WireSocket.instances.push(this);queueMicrotask(() => this.onopen?.()); }
      send(raw: string) {
        const frame = JSON.parse(raw);this.methods.push(frame.method);
        if (frame.method === 'initialized') return;
        const reply = frame.method === 'initialize' ? { result: { protocolVersion: '2026-07-27', sessionId: 'original-reader',
          capabilities: { threadResume: true, experimental: { threadOwnershipErrorsV1: true, sessionAddressExpectationV1: true, threadIndexedPagesV1: true } } } }
          : frame.method === 'thread/resume' ? { error: { code: -32022, message: 'not parsed', data: { version: 1, reason: 'ownedElsewhere', threadId: 'thread-1' } } }
          : { result: { thread: { id: 'thread-1', cwd: '/workspace', status: 'running' }, messages: [{ id: 'history', role: 'assistant', content: 'Original body' }], hasMoreBefore: false } };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...reply }) }));
      }
      close() { this.readyState = 3; }
      remoteClose() { this.readyState = 3;this.onclose?.(); }
    }
    globalThis.WebSocket = WireSocket as unknown as typeof WebSocket;
    taskRuntimeTestHelpers.resetConnector();
    const runtime = await TaskRuntime.resume({ profile, server, cwd: '/workspace', threadId: 'thread-1', expectedSessionAddress: address });
    vi.useFakeTimers();
    try {
      WireSocket.instances[0].remoteClose(); // Real GatewayRpcClient.handleClose emits the lifecycle frame.
      expect(runtime.getSnapshot().connected).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(runtime.getSnapshot().connected).toBe(true);expect(runtime.isHistoryReadOnly()).toBe(true);
      expect(WireSocket.instances).toHaveLength(2);
      expect(WireSocket.instances[1].methods).toEqual(['initialize', 'initialized', 'thread/read/indexed']);
    } finally { runtime.close();vi.useRealTimers();globalThis.WebSocket = originalSocket; }
  });
});
