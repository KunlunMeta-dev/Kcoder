import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntimeActivityObserver, type ActivityConnection } from './runtime-activity-observer';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
function connection() {
  let closed: (() => void) | undefined;
  return { close: vi.fn(), subscribeClose: (listener: () => void) => {
    closed = listener; return () => { closed = undefined; };
  }, disconnect: () => closed?.() };
}

it('coalesces events with one observer and no idle polling, and refreshes after reconnect', async () => {
  const clients = [connection(), connection()];
  const connect = vi.fn(async () => clients[connect.mock.calls.length - 1]!);
  const changed = vi.fn();
  const observer = createRuntimeActivityObserver({ connect, changed });
  observer.wake(); observer.wake(); await vi.advanceTimersByTimeAsync(100);
  expect(connect).toHaveBeenCalledTimes(1); expect(changed).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 100; i++) observer.changed();
  await vi.advanceTimersByTimeAsync(100);
  expect(changed).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connect).toHaveBeenCalledTimes(1); expect(changed).toHaveBeenCalledTimes(2);
  clients[0]!.disconnect(); await vi.advanceTimersByTimeAsync(1100);
  expect(connect).toHaveBeenCalledTimes(2); expect(changed).toHaveBeenCalledTimes(3);
  observer.dispose(); expect(clients[1]!.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000); expect(connect).toHaveBeenCalledTimes(2);
});

it('late connections cannot publish after profile switch or page sleep, including an A to B to A revisit', async () => {
  const first = connection(), second = connection();
  let settle!: (value: ActivityConnection) => void;
  const connect = vi.fn().mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
    .mockResolvedValue(second);
  const changed = vi.fn();
  const observer = createRuntimeActivityObserver({ connect, changed });
  observer.wake(); observer.changed(); observer.sleep();
  expect(connect.mock.calls[0]![0].aborted).toBe(true);
  observer.wake(); settle(first); await vi.advanceTimersByTimeAsync(100);
  expect(first.close).toHaveBeenCalledOnce(); expect(changed).toHaveBeenCalledOnce();
  observer.dispose(); observer.changed(); second.disconnect();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(changed).toHaveBeenCalledOnce(); expect(connect).toHaveBeenCalledTimes(2);
});

it('retries failed read-only connections with bounded backoff and cancels retries on disposal', async () => {
  const connect = vi.fn(async () => { throw new Error('offline'); });
  const changed = vi.fn();
  const observer = createRuntimeActivityObserver({ connect, changed }); observer.wake();
  let calls = 1;
  for (const delay of [1000, 2000, 5000, 10000, 30000, 30000]) {
    await vi.advanceTimersByTimeAsync(delay); expect(connect).toHaveBeenCalledTimes(++calls);
  }
  observer.dispose(); await vi.advanceTimersByTimeAsync(60_000);
  expect(connect).toHaveBeenCalledTimes(calls); expect(changed).not.toHaveBeenCalled();
});
