import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayRequest } from '@/gateway/http';
import { ChannelBindingSource, emptyChannelBindings, readChannelBindings, taskChannelKey } from './channel-bindings';
import { notifyChannelBindings } from '@/gateway/channel-binding-events';
import type { GatewayProfile } from '@/gateway/types';

vi.mock('@/gateway/http', () => ({ gatewayRequest: vi.fn() }));
vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) } }));
const profile = { id: 'gateway-a', baseUrl: 'https://a.invalid', deviceId: 'a', authorizationGeneration: 'generation-a' } as GatewayProfile;
const row = { serverId: 'local', workspacePath: '/one', threadId: 'thread', platform: 'qq', connectionLabel: 'QQ' };
const tick = () => vi.advanceTimersByTimeAsync(1);
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('channel binding observations', () => {
  it('matches exact target, workspace and thread and keeps the first binding', () => {
    const parsed = readChannelBindings({ bindings: [row, { ...row, platform: 'feishu' }, { ...row, workspacePath: '/two' }] });
    expect(parsed.get(taskChannelKey('local', '/one', 'thread'))?.platform).toBe('qq');
    expect(parsed.get(taskChannelKey('local', '/two', 'thread'))?.platform).toBe('qq');
    expect(parsed.get(taskChannelKey('remote', '/one', 'thread'))).toBeUndefined();
    expect(() => readChannelBindings({ bindings: [{ ...row, workspacePath: null }] })).toThrow();
  });

  it('coalesces mounted rows and changes during an in-flight read without polling', async () => {
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    vi.mocked(gatewayRequest).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(gatewayRequest).mockResolvedValueOnce({ bindings: [] });
    const source = new ChannelBindingSource(profile);
    const first = vi.fn(), second = vi.fn();
    const stopFirst = source.subscribe(first), stopSecond = source.subscribe(second);
    await tick();
    expect(gatewayRequest).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) notifyChannelBindings(profile);
    finish({ bindings: [row] });
    await tick();
    expect(gatewayRequest).toHaveBeenCalledTimes(2);
    expect(source.snapshot().size).toBe(0);
    expect(first).toHaveBeenCalled(); expect(second).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gatewayRequest).toHaveBeenCalledTimes(2);
    stopFirst(); stopSecond();
    expect(source.observed).toBe(false);
  });

  it('ignores another Gateway or authorization generation and discards unmounted replies', async () => {
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    vi.mocked(gatewayRequest).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const source = new ChannelBindingSource(profile), listener = vi.fn();
    const stop = source.subscribe(listener); await tick();
    notifyChannelBindings({ ...profile, id: 'gateway-b' });
    notifyChannelBindings({ ...profile, authorizationGeneration: 'renewed' });
    stop(); finish({ bindings: [row] }); await tick();
    expect(listener).not.toHaveBeenCalled();
    expect(source.snapshot()).toBe(emptyChannelBindings);
    expect(gatewayRequest).toHaveBeenCalledTimes(1);
  });

  it('clears an old icon when the authorized read fails', async () => {
    vi.useFakeTimers();
    vi.mocked(gatewayRequest).mockResolvedValueOnce({ bindings: [row] }).mockRejectedValueOnce(new Error('unauthorized'));
    const source = new ChannelBindingSource(profile), stop = source.subscribe(() => {});
    await tick(); expect(source.snapshot().size).toBe(1);
    notifyChannelBindings(profile); await tick();
    expect(source.snapshot().size).toBe(0); stop();
  });
});
