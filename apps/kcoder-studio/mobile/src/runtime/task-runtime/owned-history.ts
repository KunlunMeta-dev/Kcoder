import { GatewayRpcClient, MobileRpcError } from '@/gateway/rpc';
import type { GatewayProfile, KCoderServer } from '@/gateway/types';
import { THREAD_OWNERSHIP_ERRORS_CAPABILITY, threadOwnershipErrorData } from '../../../../shared/threadOwnership.mjs';
import { workspaceThreadScopeIdentity } from './workspaces';
import type { ThreadReadPage } from './types';

/** A refusal to own execution is never permission to read. The following
 * ordinary history request must still pass its Native authorization checks.
 */
export function isOwnedElsewhereRefusal(error: unknown, client: GatewayRpcClient, threadId: string): boolean {
  return error instanceof MobileRpcError && error.reason === 'remote' && error.code === -32022 &&
    client.supportsExperimental(THREAD_OWNERSHIP_ERRORS_CAPABILITY) === true &&
    threadOwnershipErrorData(error.threadOwnership, threadId) !== undefined;
}

export function restrictHistoryClient(client: GatewayRpcClient, threadId: string): void {
  if (client.supportsExperimental(THREAD_OWNERSHIP_ERRORS_CAPABILITY) !== true)
    throw new MobileRpcError('Thread ownership contract is unavailable', -1, 'protocol', 'not-sent');
  client.restrictToHistoryReads(threadId);
}

export function assertHistoryReadScope(client: GatewayRpcClient, input: {
  profile: GatewayProfile; server: KCoderServer; cwd?: string; threadId: string;
}, page: ThreadReadPage): void {
  if (!input.cwd || !client.matchesRetainedAttachmentOwner(input.profile, input.server, input.cwd) ||
    page.thread?.id !== input.threadId || typeof page.thread.cwd !== 'string' ||
    workspaceThreadScopeIdentity(page.thread.cwd) !== workspaceThreadScopeIdentity(input.cwd))
    throw new MobileRpcError('Original history scope changed', -1, 'protocol', 'not-sent');
}
