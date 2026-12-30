import { expect, test, vi } from 'vitest';
import { request } from './agent-messages';
import type { TaskRuntime } from './core';

test('mobile requires negotiated final delivery and rejects a missing or mismatched target observation', async () => {
  const capabilities = new Set(['crossSessionMessagesV1', 'peerAgentMessagesV1']);
  const send = vi.fn();
  const client = {
    getAppServerId: () => 'server', isTransportOpen: () => true,
    matchesRuntimeOwner: () => true, supportsExperimental: (name: string) => capabilities.has(name),
    request: send,
  };
  const runtime = {
    client, clientGeneration: 1,
    snapshot: { connected: true, threadId: 'source', cwd: '/owned' },
    reconnectContext: { profile: { id: 'profile' }, server: { id: 'server', transport: 'local' },
      isCurrentInteractionOwner: () => true },
  } as unknown as TaskRuntime;
  const message = { targetThreadId: 'peer', clientMessageId: 'cid', mode: 'wake_if_idle', response: 'final', text: 'question' };
  const invoke = () => request.call(runtime, 'send', { message });
  await expect(invoke()).rejects.toThrow('agent_messages_update_required');
  expect(send).not.toHaveBeenCalled();
  capabilities.add('crossSessionMessageFinalResponseV1');
  const receipt = { messageId: 'message', clientMessageId: 'cid', targetThreadId: 'peer', revision: 1, status: 'queued' };
  send.mockResolvedValueOnce(receipt);
  await expect(invoke()).rejects.toThrow('agent_messages_receipt_mismatch');
  send.mockResolvedValueOnce({ ...receipt, response: { status: 'completed', attempt: { threadId: 'wrong', turnId: 'turn', attemptId: 'attempt' } } });
  await expect(invoke()).rejects.toThrow('agent_messages_invalid_receipt');
  const accepted = { ...receipt, response: { status: 'pending' } };
  send.mockResolvedValueOnce(accepted);
  await expect(invoke()).resolves.toEqual(accepted);
  expect(send).toHaveBeenLastCalledWith('thread/agentMessage/send', { sourceThreadId: 'source', message });
});
