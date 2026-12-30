/** Pin all async reads and writes to the authenticated task connection.
 * A reconnect can change the principal without replacing the client object.
 */
import { profileAuthorizationScopeKey } from "@/state/profile-coordinator";
import { interactionServerIdentity } from "./threadDirectory";
import type { TaskRuntime } from "./core";

export function captureTaskOwner(runtime: TaskRuntime) {
  const client = runtime.client;
  const context = runtime.reconnectContext;
  const threadId = runtime.snapshot.threadId;
  const generation = runtime.clientGeneration;
  const appServer = client?.getAppServerId();
  if (!client || !context || !appServer || !threadId) return null;
  const authorization = {
    profileId: context.profile.id,
    profileAuthorizationScopeKey: profileAuthorizationScopeKey(context.profile),
    serverId: context.server.id,
    serverConfigIdentity: interactionServerIdentity(context.server),
    profileActivationEpoch: context.profileActivationEpoch ?? -1,
  };
  const cwd = context.threadCwd ?? runtime.snapshot.cwd;
  const scope = JSON.stringify([
    authorization.profileAuthorizationScopeKey,
    authorization.serverConfigIdentity,
    cwd,
    threadId,
  ]);
  const current = () =>
    !runtime.disposed &&
    runtime.client === client &&
    runtime.clientGeneration === generation &&
    runtime.snapshot.connected &&
    runtime.snapshot.threadId === threadId &&
    runtime.reconnectContext === context &&
    client.getAppServerId() === appServer &&
    client.isTransportOpen() &&
    client.matchesRuntimeOwner(context.profile, context.server, cwd) &&
    context.isCurrentInteractionOwner?.(authorization) === true;
  return current() ? { client, context, threadId, scope, current } : null;
}
