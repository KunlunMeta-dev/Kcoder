import type { TaskRuntime } from './core';
import { validAgentMessageResolvedAddress } from '../../../../shared/agentMessageMethods.mjs';
import { sessionAddressKey, type SessionAddress } from '../../../../shared/peerAgentMessage';

/** Resolve opaque native selectors through the authenticated Gateway before using normal task navigation. */
export async function resolveAgentMessageNavigation(task: TaskRuntime, destination: SessionAddress | undefined, legacyThreadId: string) {
  const context = task.reconnectContext;
  const scope = task.agentMessageSupport().scope;
  if (!context || !scope) throw new Error('agent_message_navigation_unavailable');
  const current = () => !task.disposed && task.reconnectContext === context && task.agentMessageSupport().scope === scope;
  if (!destination) {
    if (!current() || !/^[A-Za-z0-9_-]{1,128}$/.test(legacyThreadId)) throw new Error('agent_message_navigation_unavailable');
    return { profileId: context.profile.id, serverId: context.server.id, threadId: legacyThreadId, cwd: task.getSnapshot().cwd };
  }
  const result = await task.agentMessageRequest('resolve', { destinationAddress: { ...destination } }, scope);
  if (!current() || !validAgentMessageResolvedAddress(result) || sessionAddressKey(result.address) !== sessionAddressKey(destination))
    throw new Error('agent_message_navigation_unavailable');
  return { profileId: context.profile.id, serverId: result.serverId, threadId: result.threadId, cwd: result.workspacePath,
    expectedSessionAddress: JSON.stringify({ ...destination }) };
}
