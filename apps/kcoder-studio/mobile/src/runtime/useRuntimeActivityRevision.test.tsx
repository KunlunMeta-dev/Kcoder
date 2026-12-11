import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRuntimeActivityRevision } from './useRuntimeActivityRevision';
import { notifyRuntimeActivity } from '@/gateway/runtime-activity-events';
import type { GatewayProfile, KCoderServer } from '@/gateway/types';

const api = vi.hoisted(() => ({ connect: vi.fn(), state: 'active', listeners: new Set<() => void>() }));
vi.mock('@/gateway/rpc', () => ({ GatewayRpcClient: { connect: api.connect } }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, AppState: {
  get currentState() { return api.state; },
  addEventListener: (_: string, listener: () => void) => {
    api.listeners.add(listener); return { remove: () => api.listeners.delete(listener) };
  },
} }));
const profile: GatewayProfile = { id: 'owned', label: 'Owned', baseUrl: 'https://owned.invalid',
  accessToken: 'owned', rpcToken: 'owned', expiresAt: Number.MAX_SAFE_INTEGER, authorizationGeneration: 'grant-a', deviceId: 'device-a' };
const server: KCoderServer = { id: 'target', label: 'Target', description: '', runtime: 'kcoder', transport: 'local', workspacePath: '/owned' };
let revision = 0, view: ReactTestRenderer | undefined;
const closes: ReturnType<typeof vi.fn>[] = [];
function Page({ owner = profile, reading = false, enabled = true }) {
  revision = useRuntimeActivityRevision(owner, server, enabled, reading);
  return null;
}
beforeEach(() => {
  vi.useFakeTimers(); api.state = 'active'; api.listeners.clear(); closes.length = 0;
  api.connect.mockReset().mockImplementation(async () => {
    const close = vi.fn(); closes.push(close);
    return { close, subscribeClose: () => () => {} };
  });
});
afterEach(async () => { await act(async () => view?.unmount()); view = undefined; vi.useRealTimers(); });

it('the real list hook defers all invalidations during a read and performs one trailing refresh', async () => {
  await act(async () => { view = create(<Page reading />); await vi.advanceTimersByTimeAsync(100); });
  await act(async () => {
    for (let i = 0; i < 100; i++) notifyRuntimeActivity(profile);
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(revision).toBe(0); expect(api.connect).toHaveBeenCalledTimes(1);
  await act(async () => view!.update(<Page reading={false} />));
  expect(revision).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(revision).toBe(1); expect(api.connect).toHaveBeenCalledTimes(1);
});

it('token renewal retains the socket, while a replaced grant drops old events and closes only its observer', async () => {
  await act(async () => { view = create(<Page />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  await act(async () => view!.update(<Page owner={{ ...profile, accessToken: 'renewed' }} />));
  expect(api.connect).toHaveBeenCalledTimes(1);
  const next = { ...profile, authorizationGeneration: 'grant-b' };
  await act(async () => view!.update(<Page owner={next} />));
  expect(closes[0]).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  const previous = revision;
  await act(async () => { notifyRuntimeActivity(profile); await vi.advanceTimersByTimeAsync(100); });
  expect(revision).toBe(previous);
  await act(async () => { notifyRuntimeActivity(next); await vi.advanceTimersByTimeAsync(100); });
  expect(revision).toBe(previous + 1);
  expect(api.connect).toHaveBeenCalledTimes(2);
  expect(api.connect.mock.calls[1]![4]).toMatchObject({ priority: 'background', observeRuntimeActivity: true });
});

it('native background closes observation and foreground performs one fresh read', async () => {
  await act(async () => { view = create(<Page />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  const previous = revision;
  await act(async () => { api.state = 'background'; api.listeners.forEach(listener => listener()); });
  expect(closes[0]).toHaveBeenCalledOnce();
  await act(async () => { notifyRuntimeActivity(profile); await vi.advanceTimersByTimeAsync(60_000); });
  expect(revision).toBe(previous);
  await act(async () => { api.state = 'active'; api.listeners.forEach(listener => listener()); });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(revision).toBe(previous + 1); expect(api.connect).toHaveBeenCalledTimes(2);
});
