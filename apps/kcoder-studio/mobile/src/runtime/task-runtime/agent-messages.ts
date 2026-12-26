import { AGENT_MESSAGE_METHODS, AGENT_MESSAGE_RECEIPTS_CAPABILITY, AGENT_MESSAGE_REPLIES_CAPABILITY, AGENT_MESSAGE_FINAL_RESPONSE_CAPABILITY, agentMessageReceiptQuery, validAgentMessageReceiptList, validAgentMessageReceipt, validAgentMessageRequest, validAgentMessagePolicy, validAgentMessageResolvedAddress, validAgentMessageTargetSelector } from '../../../../shared/agentMessageMethods.mjs';
import { sessionAddress, sessionAddressKey } from '../../../../shared/peerAgentMessage';
import type { AgentMessageOperation } from '../../../../shared/agentMessageController';
import { isCrossSessionMessageTargetsResult } from '../../../../shared/generated/contractGuards.mjs';
import { profileAuthorizationScopeKey } from '@/state/profile-coordinator';
import { interactionServerIdentity } from './threadDirectory';
import type { TaskRuntime } from './core';

function owner(runtime: TaskRuntime) {
  const client = runtime.client;
  const context = runtime.reconnectContext;
  const threadId = runtime.snapshot.threadId;
  const generation = runtime.clientGeneration;
  const appServer = client?.getAppServerId();
  if (!client || !context || !appServer || !threadId) return null;
  const authorization = { profileId: context.profile.id,
    profileAuthorizationScopeKey: profileAuthorizationScopeKey(context.profile), serverId: context.server.id,
    serverConfigIdentity: interactionServerIdentity(context.server), profileActivationEpoch: context.profileActivationEpoch ?? -1 };
  const cwd = context.threadCwd ?? runtime.snapshot.cwd;
  const scope = JSON.stringify([authorization.profileAuthorizationScopeKey, authorization.serverConfigIdentity, cwd, threadId]);
  const current = () => !runtime.disposed && runtime.client === client && runtime.clientGeneration === generation &&
    runtime.snapshot.connected && runtime.snapshot.threadId === threadId && runtime.reconnectContext === context &&
    client.getAppServerId() === appServer && client.isTransportOpen() &&
    client.matchesRuntimeOwner(context.profile, context.server, cwd) && context.isCurrentInteractionOwner?.(authorization) === true;
  return current() ? { client, context, threadId, scope, current } : null;
}
export function support(this: TaskRuntime) {
  const original = owner(this);
  return { scope: original?.scope ?? '', sourceThreadId: original?.threadId ?? this.snapshot.threadId,
    receipts: original?.client.supportsExperimental(AGENT_MESSAGE_RECEIPTS_CAPABILITY) === true,
    replies: original?.client.supportsExperimental(AGENT_MESSAGE_REPLIES_CAPABILITY) === true,
    ...(original?.client.supportsExperimental(AGENT_MESSAGE_FINAL_RESPONSE_CAPABILITY) === true ? { finalResponse: true } : {}),
    discovery: original?.client.supportsExperimental('crossSessionDiscoveryV1') === true,
    messages: original?.client.supportsExperimental('crossSessionMessagesV1') === true && original.client.supportsExperimental('peerAgentMessagesV1') === true };
}
// No formal default after `this`: Hermes would shift the native argument indices.
export async function request(this: TaskRuntime, operation: AgentMessageOperation, requested?: Record<string, unknown>, expectedScope?: string): Promise<unknown> {
  const input = requested ?? {};
  const original = owner(this);
  if (!original || expectedScope !== undefined && expectedScope !== original.scope) throw new Error('agent_messages_source_changed');
  const capabilities = support.call(this);
  if (!(['targets', 'resolve'].includes(operation) ? capabilities.discovery : capabilities.messages)) throw new Error('agent_messages_update_required');
  if (operation === 'listReceipts' && !capabilities.receipts ||
      operation === 'send' && (input.message as Record<string, unknown> | undefined)?.response === 'final' && !capabilities.finalResponse ||
      operation === 'send' && (input.message as Record<string, unknown> | undefined)?.replyToMessageId != null && !capabilities.replies)
    throw new Error('agent_messages_update_required');
  const method = AGENT_MESSAGE_METHODS[operation];
  const wire = operation === 'targets' ? { sourceThreadId: original.threadId, ...(input.cursor ? { cursor: input.cursor } : {}) }
    : operation === 'listReceipts' ? { sourceThreadId: original.threadId, ...agentMessageReceiptQuery(input) }
    : operation === 'send' ? { sourceThreadId: original.threadId, message: input.message }
    : operation === 'resolve' ? { sourceThreadId: original.threadId, address: input.destinationAddress }
    : operation === 'policyRead' ? { sourceThreadId: original.threadId }
    : operation === 'policySave' ? { sourceThreadId: original.threadId, expectedRevision: input.expectedRevision, enabled: input.enabled, wakeIdle: input.wakeIdle }
    : { sourceThreadId: original.threadId, query: input.query };
  if (!validAgentMessageRequest(method, wire)) throw new Error('agent_messages_invalid_request');
  if (!original.current()) throw new Error('agent_messages_source_changed');
  const value: unknown = await original.client.request(method, wire);
  if (!original.current()) throw new Error('agent_messages_source_changed');
  if (operation === 'listReceipts') {
    if (!validAgentMessageReceiptList(value, original.threadId)) throw new Error('agent_messages_invalid_response');
    return value;
  }
  if (operation === 'resolve') {
    const destination = sessionAddress(input.destinationAddress);
    if (!destination || !validAgentMessageResolvedAddress(value) || sessionAddressKey(value.address) !== sessionAddressKey(destination))
      throw new Error('agent_messages_invalid_navigation');
    return value;
  }
  if (operation === 'policyRead' || operation === 'policySave') {
    if (!validAgentMessagePolicy(value)) throw new Error('agent_messages_invalid_policy');
    return value;
  }
  if (operation === 'targets') {
    if (!isCrossSessionMessageTargetsResult(value) || value.targets.some(target => !validAgentMessageTargetSelector(target))) throw new Error('agent_messages_invalid_response');
    return value;
  }
  const receipt = operation === 'get' && value && typeof value === 'object' && Object.hasOwn(value, 'receipt')
    ? (value as { receipt: unknown }).receipt : operation === 'send' ? value : undefined;
  if (operation === 'get' && receipt === null) return { receipt: null };
  if (!validAgentMessageReceipt(receipt)) throw new Error('agent_messages_invalid_receipt');
  const expected = (operation === 'send' ? input.message : input.query) as Record<string, unknown>;
  if (expected.clientMessageId && receipt.clientMessageId !== expected.clientMessageId || expected.messageId && receipt.messageId !== expected.messageId ||
      operation === 'send' && expected.response === 'final' && receipt.response == null ||
      operation === 'send' && (expected.replyToMessageId ?? null) !== (receipt.replyToMessageId ?? null) ||
      expected.targetThreadId && receipt.targetThreadId !== expected.targetThreadId) throw new Error('agent_messages_receipt_mismatch');
  return operation === 'get' ? { receipt } : receipt;
}
