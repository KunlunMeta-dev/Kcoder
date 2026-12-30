import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_MESSAGE_METHODS, validAgentMessageRequest, validAgentMessageReceipt } from '../shared/agentMessageMethods.mjs';
import { attestationSigningBytes, ROUTER_PURPOSE } from './agent-message-router-private.js';
const sourceAddress = { targetId: 'target-a', workspaceId: 'workspace-a', threadId: 'source' };
const targetAddress = { targetId: 'target-b', workspaceId: 'workspace-b', threadId: 'target' };
const message = { targetThreadId: 'target', targetAddress, clientMessageId: 'client-message', mode: 'enqueue_only', text: 'Owned reply' };
const receipt = { messageId: 'message', clientMessageId: message.clientMessageId, targetThreadId: 'target',
  sourceAddress, targetAddress, status: 'queued', revision: 1 };
const claims = { version: 1, purpose: ROUTER_PURPOSE, operationId: 'operation', sourceAddress, destination: targetAddress,
  sourceIdentityEpoch: 'epoch', clientMessageId: message.clientMessageId, mode: message.mode, bodySha256: 'a'.repeat(64) };

test('one-shot send and receipt preserve only a valid optional original reply message ID', () => {
  assert.equal(validAgentMessageRequest(AGENT_MESSAGE_METHODS.send, { sourceThreadId: 'source', message: { ...message, replyToMessageId: 'received-original' } }), true);
  assert.equal(validAgentMessageReceipt({ ...receipt, replyToMessageId: 'received-original' }), true);
  for (const bad of ['', 'foreign/address', 'x'.repeat(129), 42, {}, '\n']) {
    assert.equal(validAgentMessageRequest(AGENT_MESSAGE_METHODS.send, { sourceThreadId: 'source', message: { ...message, replyToMessageId: bad } }), false);
    assert.equal(validAgentMessageReceipt({ ...receipt, replyToMessageId: bad }), false);
  }
});

test('reply signatures retain the old absent/null bytes and bind the original reply after bodySha256', () => {
  const old = attestationSigningBytes(claims);
  assert.deepEqual(attestationSigningBytes({ ...claims, replyToMessageId: null }), old);
  const reply = attestationSigningBytes({ ...claims, replyToMessageId: 'received-original' });
  assert.notDeepEqual(reply, old);
  assert.notDeepEqual(reply, attestationSigningBytes({ ...claims, replyToMessageId: 'different-original' }));
  assert.ok(reply.toString('utf8').endsWith('"bodySha256":"' + 'a'.repeat(64) + '","replyToMessageId":"received-original"}'));
});

test('final is opt-in, cannot recurse through replies, and stays in the signed canonical intent', () => {
  const send = extra => validAgentMessageRequest(AGENT_MESSAGE_METHODS.send, { sourceThreadId: 'source', message: { ...message, ...extra } });
  assert.equal(send({ response: 'final' }), true);
  assert.equal(send({ response: 'final', replyToMessageId: 'prior' }), false);
  for (const response of ['pending', 'Final', 1, { status: 'final' }, false]) assert.equal(send({ response }), false);
  assert.deepEqual(attestationSigningBytes({ ...claims, response: null }), attestationSigningBytes(claims));
  assert.ok(attestationSigningBytes({ ...claims, response: 'final' }).toString('utf8').endsWith('"response":"final"}'));
});

test('response receipts are closed, bounded and bound to the exact destination attempt', () => {
  const valid = response => validAgentMessageReceipt({ ...receipt, status: 'applied', response });
  const attempt = { threadId: 'target', turnId: 'turn 1', attemptId: '尝试-1' };
  for (const status of ['completed', 'no_response']) assert.equal(valid({ status, attempt }), true);
  for (const reasonCode of ['interrupted', 'failed', 'cancelled', 'shutdown', 'user_interrupt', 'turn_interrupted', 'peer_consumer_interrupted'])
    assert.equal(valid({ status: 'interrupted', attempt, reasonCode }), true);
  assert.equal(valid({ status: 'pending' }), true);
  for (const response of [{}, { status: 'pending', attempt }, { status: 'unexpected', attempt }, { status: 'completed' },
    { status: 'completed', attempt, reasonCode: 'failed' }, { status: 'interrupted', attempt },
    { status: 'interrupted', attempt, reasonCode: 'untrusted-error' }, { status: 'completed', attempt: { ...attempt, threadId: 'another' } },
    { status: 'completed', attempt: { ...attempt, token: 'private' } }, { status: 'no_response', attempt: { ...attempt, turnId: ' ' } },
    { status: 'completed', attempt: { ...attempt, attemptId: '界'.repeat(86) } }]) assert.equal(valid(response), false);
});
