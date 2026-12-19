import { afterEach, expect, test, vi } from 'vitest';
import { TaskRuntime, taskRuntimeTestHelpers } from '../task-runtime';
import { appServerId, FakeClient, profile, server } from './fixture.test-support';
import { normalizeMessage } from './normalizers';

vi.mock('@/gateway/http', () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const runtimes: TaskRuntime[] = [];
afterEach(() => { runtimes.splice(0).forEach(runtime => runtime.close()); taskRuntimeTestHelpers.resetConnector(); });
const metadata = { version: 1, messageId: 'peer-message', sourceThreadId: 'source', targetThreadId: 'thread-1',
  createdAtMs: 1700000000000, bodySha256: 'a'.repeat(64),
  sourceAddress: { targetId: 'native-source', workspaceId: 'workspace-source', threadId: 'source' },
  targetAddress: { targetId: 'native-target', workspaceId: 'workspace-target', threadId: 'thread-1' } };
const content = '<application_context>visible peer text</application_context><kcoder_attachments>{"path":"/private"}</kcoder_attachments>';
const item = { id: 'history-peer', type: 'peerAgentMessage', origin: 'peer_agent', role: 'peer_agent',
  agentMessage: metadata, text: content, timestamp: metadata.createdAtMs };

async function runtime() {
  const client = new FakeClient([]);
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const task = await TaskRuntime.resume({ profile, server, threadId: 'thread-1',
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(task);
  return { task, client };
}

test.each(['item/started', 'item/completed'])('%s has the same inert plain-text peer projection as restored history', async method => {
  const { task, client } = await runtime();
  const notification = { method, params: { threadId: 'thread-1', serverId: appServerId, sequence: 42, item } };
  client.emit(notification);
  const history = normalizeMessage({ id: item.id, role: 'peer_agent', origin: 'peer_agent', content,
    agentMessage: metadata, timestampMs: metadata.createdAtMs, attachments: [{ path: '/private' }],
    blocks: [{ type: 'tool', id: 'not-a-question', name: 'ask_user_question' }] } as never, 'thread-1');
  expect(task.getSnapshot().messages).toEqual([history]);
  expect(history).not.toHaveProperty('attachments');
  expect(history).not.toHaveProperty('tools');
  expect(task.getSnapshot().running).toBe(false);
  expect(task.pendingInteractions).toEqual([]);
  client.emit(notification);
  expect(task.getSnapshot().messages).toHaveLength(1);
});

test.each(['thread', 'producer', 'request-envelope'])('rejects a foreign %s before it can claim peer replay state', async conflict => {
  const { task, client } = await runtime();
  const params = { threadId: 'thread-1', serverId: appServerId, sequence: 42, item };
  client.emit({ method: 'item/completed', ...(conflict === 'request-envelope' ? { id: 7 } : {}),
    params: { ...params, ...(conflict === 'thread' ? { threadId: 'another-thread' } : {}),
      ...(conflict === 'producer' ? { serverId: 'previous-server' } : {}) } });
  expect(task.getSnapshot().messages).toEqual([]);
  client.emit({ method: 'item/completed', params });
  expect(task.getSnapshot().messages).toHaveLength(1);
});
