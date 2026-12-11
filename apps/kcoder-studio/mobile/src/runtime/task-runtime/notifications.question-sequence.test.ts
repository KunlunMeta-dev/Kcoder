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

const invalidSequences = [null, -1, 1.5, '42', {}, Number.MAX_SAFE_INTEGER + 1];
for (const mode of ['live', 'buffered']) {
  for (const method of ['turn/started', 'turn/completed']) {
    test.each(invalidSequences)(`${mode}: ${method} sequence %j preserves the original question`, async sequence => {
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
      client.emit({ method, params: { ...binding, sequence,
        turn: { id: 'turn', attemptId: method === 'turn/started' ? 'false-attempt' : 'current',
          status: method === 'turn/started' ? 'running' : 'completed' },
      } });
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(true);
      expect(runtime.getSnapshot()).toMatchObject({ running: true, interactionCount: 1 });
      // Corrected events must still settle the original attempt and card.
      client.emit({ method: 'turn/completed', params: { ...binding, sequence: 42,
        turn: { id: 'turn', attemptId: 'current', status: 'completed' } } });
      expect(runtime.pendingInteractions[0]?.turnEnded).toBe(true);
      expect(runtime.getSnapshot()).toMatchObject({ running: false, interactionCount: 0 });
    });
  }
}

test('invalid lifecycle sequences cannot exhaust original-question recovery capacity', () => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  try {
    for (let index = 0; index < 513; index++) client.emit({ method: index % 2 ? 'turn/started' : 'turn/completed',
      params: { threadId: 'thread-1', turnId: 'turn', sequence: invalidSequences[index % invalidSequences.length] } });
    expect(buffered.hasOverflowed()).toBe(false);
    const question = { id: 41, method: 'question/request', params: { threadId: 'thread-1', turnId: 'turn',
      questionId: 'original', questions: [{ id: 'item', prompt: 'Continue?', options: [] }] } };
    client.emit(question);
    const delivered = vi.fn(); buffered.activate(delivered);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(question);
  } finally { buffered.cancel(); client.close(); }
});

test.each([undefined, 0, Number.MAX_SAFE_INTEGER])('legacy omission and valid sequence %s remain deliverable', sequence => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  try {
    const started = { method: 'turn/started', params: { threadId: 'thread-1', turnId: 'turn', sequence } };
    const completed = { method: 'turn/completed', params: { threadId: 'thread-1', turnId: 'turn', sequence } };
    client.emit(started); client.emit(completed);
    const delivered = vi.fn(); buffered.activate(delivered);
    expect(delivered.mock.calls).toEqual([[started], [completed]]);
  } finally { buffered.cancel(); client.close(); }
});
