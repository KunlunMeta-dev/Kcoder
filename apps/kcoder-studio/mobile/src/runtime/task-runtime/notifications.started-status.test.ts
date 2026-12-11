import { afterEach, expect, test, vi } from 'vitest';
import { TaskRuntime, taskRuntimeTestHelpers } from '../task-runtime';
import { FakeClient, appServerId, profile, server } from './fixture.test-support';
import { bufferNotifications } from './notificationBuffer';

vi.mock('@/gateway/http', () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const mode of ['live', 'buffered']) {
  for (const status of ['completed', 'failed', 'interrupted', 'unknown', null, 7]) {
    test(`${mode}: start status ${JSON.stringify(status)} cannot strand the original question on a false attempt`, async () => {
      const client = new FakeClient([]);
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: 'thread-1',
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      let buffered: ReturnType<typeof bufferNotifications> | undefined;
      if (mode === 'buffered') {
        runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
        buffered = bufferNotifications(client as never);
      }
      const binding = { serverId: appServerId, threadId: 'thread-1', turnId: 'turn' };
      client.emit({ method: 'turn/started', params: { ...binding,
        turn: { id: 'turn', attemptId: 'current', status: 'running' } } });
      client.emit({ id: 41, method: 'question/request', params: { ...binding,
        appServerEpoch: 'epoch', questionId: 'original',
        questions: [{ id: 'item', prompt: 'Continue?', options: [] }],
      } });
      client.emit({ method: 'turn/started', params: { ...binding, sequence: 41,
        turn: { id: 'turn', attemptId: 'false-attempt', status } } });
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(true);
      client.emit({ method: 'turn/completed', params: { ...binding, sequence: 42,
        turn: { id: 'turn', attemptId: 'current', status: 'completed' } } });
      expect(runtime.pendingInteractions[0]?.turnEnded).toBe(true);
      expect(runtime.getSnapshot()).toMatchObject({ running: false, interactionCount: 0 });
    });
  }
}

test('nonrunning starts cannot exhaust original-question recovery capacity', () => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  try {
    for (let sequence = 0; sequence < 513; sequence++) client.emit({ method: 'turn/started', params: {
      threadId: 'thread-1', turnId: 'turn', sequence, turn: { id: 'turn', status: 'completed' },
    } });
    expect(buffered.hasOverflowed()).toBe(false);
    const started = { method: 'turn/started', params: { threadId: 'thread-1', turnId: 'turn' } };
    client.emit(started);
    const delivered = vi.fn(); buffered.activate(delivered);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(started);
  } finally { buffered.cancel(); client.close(); }
});
