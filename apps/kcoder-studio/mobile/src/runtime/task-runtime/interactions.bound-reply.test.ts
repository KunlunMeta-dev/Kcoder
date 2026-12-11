import { afterEach, expect, test, vi } from 'vitest';
import { TaskRuntime, taskRuntimeTestHelpers } from '../task-runtime';
import { FakeClient, profile, server } from './fixture.test-support';

vi.mock('@/gateway/http', () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});
for (const action of ['answer', 'approval', 'cancel'] as const) {
  test(`${action} echoes the original card and app-server lifetime`, async () => {
    const client = new FakeClient([]);
    client.respond = vi.fn();
    client.respondError = vi.fn();
    client.supportsExperimental = capability => capability === 'interactionBindingV1';
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: 'thread-1',
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const kind = action === 'approval' ? 'approval' : 'question';
    const binding = { threadId: 'thread-1', turnId: 'turn-1', appServerEpoch: 'epoch-1',
      [`${kind}Id`]: 'original-input' };
    client.emit({ id: 41, method: `${kind}/request`, params: {
      serverId: client.getAppServerId(), ...binding,
      ...(kind === 'question' ? { questions: [{ id: 'item', prompt: 'Continue?', options: [] }] }
        : { action: { type: 'command', command: 'echo fixture' } }),
    } });
    expect(runtime.pendingInteractions).toHaveLength(1);
    if (action === 'answer') {
      runtime.respondQuestions({ item: ['original answer'] });
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, {
        answers: { item: { answers: ['original answer'] } }, ...binding,
      });
    } else if (action === 'approval') {
      runtime.respondApproval('accept');
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, { decision: 'accept', ...binding });
    } else {
      runtime.cancelQuestions();
      expect(client.respondError).toHaveBeenCalledExactlyOnceWith(41, -32800,
        'the user cancelled the question request', { interactionBinding: binding });
    }
  });
}

test('a same-thread turn and request reused in a new app-server epoch keeps the new reply binding', async () => {
  const client = new FakeClient([]);
  client.respond = vi.fn();
  client.respondError = vi.fn();
  client.supportsExperimental = capability => capability === 'interactionBindingV1';
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: 'thread-1',
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);

  const older = { threadId: 'thread-1', turnId: 'turn-1', appServerEpoch: 'epoch-1',
    questionId: 'reused-question' };
  const current = { ...older, appServerEpoch: 'epoch-2' };
  const request = { id: 41, method: 'question/request', params: {
    serverId: client.getAppServerId(), ...older, questions: [{ id: 'item', prompt: 'Continue?', options: [] }],
  } };
  client.emit(request);
  client.emit({ ...request, params: { serverId: client.getAppServerId(), ...current,
    questions: [{ id: 'item', prompt: 'Continue?', options: [] }] } });

  expect(runtime.pendingInteractions.map(item => item.owner.appServerEpoch)).toEqual(['epoch-1', 'epoch-2']);
  expect(runtime.resolveInteraction('question', { ...older, requestId: 41 })).toBe(true);
  expect(runtime.pendingInteractions.map(item => item.owner.appServerEpoch)).toEqual(['epoch-2']);

  const newInteraction = runtime.pendingInteractions[0]!;
  runtime.markInteractionResponding(newInteraction.requestId);
  client.emit({ method: 'gateway/interaction/replyRejected', params: {
    ...older, requestId: 41, reason: 'invalid_response',
  } });
  expect(runtime.pendingInteractions[0]?.responding).toBe(true);

  runtime.markInteractionResponding(newInteraction.requestId, false);
  runtime.respondQuestions({ item: ['new epoch answer'] });
  expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, {
    answers: { item: { answers: ['new epoch answer'] } }, ...current,
  });
});
