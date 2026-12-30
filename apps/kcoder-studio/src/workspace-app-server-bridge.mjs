import { captureNativeRemoteSourceClient } from './remotes/source-client-owner.mjs';
import { createAgentMessageClientDispatcher } from './agent-message-router-gateway.js';
import { BoundedReceiveBuffer } from './bounded-receive-buffer.js';
import { projectedTurnActivityObserver } from './runtime-activity-notifications.mjs';
import { createThreadExclusions } from './broker-thread-exclusions.js';
import { readsTeamReports, TEAM_REPORT_FRAME_BYTES } from './broker-team-work.mjs';

/** Existing socket lifecycle composed with authenticated source ownership. */
export function createWorkspaceAppServerBridge({ captureRetentionAuthority,
  mobileDeviceFamilies, serversById, workspaceBrokerKey, loginContexts, mcpCallbacks,
  maxMessageBytes, frame, decodeFrames, WebSocketLivenessLease,
  scheduleWorkspaceBrokerIdle, serverHealthSignature, verifySession, agentMessageRouter, getTarget,
  verifyDesktopFileUpgrade, defaultWorkspacePath, brokersFor }) {
return function bridgeWorkspaceAppServer(
  socket,
  target,
  channel,
  selectedBroker,
  initialData = Buffer.alloc(0),
  callbackOrigin,
  authorizationOwner,
  authSession,
  workspacePath,
  authSessionId,
  originalDeviceOwner,
  connectionQuery,
  upgradeRequest,
) {
  const { broker, key, nativeManagementOnly } = selectedBroker;
  const currentTarget = id => getTarget ? getTarget(id) : serversById.get(id);
  const externalFileTargetSignature = channel === 'runtime' && nativeManagementOnly &&
    target.transport === 'local' && target.runtime === 'kcoder' && !target.security &&
    (!workspacePath || workspacePath === defaultWorkspacePath?.(target)) &&
    verifyDesktopFileUpgrade?.(upgradeRequest, authSessionId, authSession)
    ? serverHealthSignature(target) : null;
  const standaloneIndexAuthority = channel === 'runtime' && !nativeManagementOnly &&
    authSessionId && authSession && authorizationOwner ? {
      signature: serverHealthSignature(target),
      accountGeneration: loginContexts.generation(authorizationOwner, target.id),
    } : null;
  const retentionAuthority = captureRetentionAuthority({
    includeWorkspaceAccount: true,
    session: authSession, familyFor: deviceId => mobileDeviceFamilies.get(deviceId),
    target, currentTarget: () => currentTarget(target.id), workspacePath,
    brokerSelection: key, currentBrokerSelection: () => workspaceBrokerKey(currentTarget(target.id), workspacePath),
    accountIdentity: () => loginContexts.identity(authorizationOwner, target.id),
    accountGeneration: () => loginContexts.generation(authorizationOwner, target.id),
  });
  let detached = false;
  const sendWithQueueStatus = (message, pending) => {
    if (detached || !socket.writable) return { queued: false, writable: false };
    const raw = typeof message === "string" ? message : JSON.stringify(message);
    const bytes = Buffer.byteLength(raw);
    if (bytes > maxMessageBytes) {
      if (!readsTeamReports(pending?.method) || pending.client !== client ||
          pending.expired || pending.clientId !== message?.id ||
          message.collectionScope !== 'team' || !Array.isArray(message.result?.outputs) ||
          bytes > TEAM_REPORT_FRAME_BYTES)
        throw new Error("Adapted app-server response is too large");
    }
    const writable = socket.write(frame(raw));
    if (!writable) broker.blockStdout(client);
    return { queued: true, writable };
  };
  const client = {
    channel,
    nativeManagementOnly,
    authorizationOwner,
    knowledgeHubMobile: Boolean(authSession?.deviceId),
    ...(standaloneIndexAuthority ? {
      standaloneThreadIndexOwnerCurrent: () => {
        const selected = currentTarget(target.id);
        return !detached && client.authorizationOwner === authorizationOwner && Boolean(selected) &&
          verifySession(authSessionId, authSession) &&
          authSession.allowedServerIds.has(target.id) && serverHealthSignature(selected) === standaloneIndexAuthority.signature &&
          loginContexts.generation(authorizationOwner, target.id) === standaloneIndexAuthority.accountGeneration;
      },
    } : {}),
    ...(externalFileTargetSignature ? {
      desktopExternalFileOwnerCurrent: () => !detached && verifySession(authSessionId, authSession) &&
        authSession.allowedServerIds.has(target.id) &&
        serverHealthSignature(currentTarget(target.id)) === externalFileTargetSignature,
    } : {}),
    projectedTurnActivityObserver: channel === 'runtime'
      ? projectedTurnActivityObserver(authSessionId, connectionQuery) : undefined,
    retentionAuthority,
    createMcpCallbackReceiver: options => mcpCallbacks.create(callbackOrigin, options),
    send(message) { return sendWithQueueStatus(message).writable; },
    sendWithQueueStatus,
    pause() {
      socket.pause();
    },
    resume() {
      if (!socket.destroyed) socket.resume();
    },
    close() {
      if (!socket.destroyed) socket.end();
    },
  };
  if (standaloneIndexAuthority) client.threadExclusions = createThreadExclusions({
    session: authSession, target, broker, client, signature: standaloneIndexAuthority.signature,
    accountGeneration: standaloneIndexAuthority.accountGeneration, key, brokersFor, workspaceBrokerKey,
  });
  client.nativeRemoteSourceOwner = captureNativeRemoteSourceClient({
    client, broker, sourceTarget: target, sourceWorkspace: workspacePath, authorizationOwner, session: authSession,
    verifySession: () => verifySession(authSessionId, authSession),
    getTarget: currentTarget, targetSignature: serverHealthSignature,
    accountIdentity: (owner, id) => loginContexts.identity(owner, id),
    accountGeneration: (owner, id) => loginContexts.generation(owner, id),
    originalDeviceOwner,
  });
  if (agentMessageRouter) client.routeAgentMessage = createAgentMessageClientDispatcher({
    router: agentMessageRouter, broker, client, session: authSession, workspacePath,
    verifySession: () => verifySession(authSessionId, authSession),
  });
  broker.attach(client);
  const buffered = new BoundedReceiveBuffer(maxMessageBytes + 14);
  buffered.append(initialData);
  const fragments = [];
  const releaseStdout = () => broker.releaseStdout(client);
  socket.on("drain", releaseStdout);
  let liveness;
  const detach = () => {
    if (detached) return;
    detached = true;
    buffered.clear(); fragments.length = 0;
    socket.off("drain", releaseStdout);
    liveness?.stop();
    broker.detach(client);
    scheduleWorkspaceBrokerIdle(key, broker);
  };
  liveness = new WebSocketLivenessLease({
    sendPing: payload => socket.write(frame(payload, 9)),
    canProbe: () => !socket.isPaused(),
    onExpired: () => { try { detach(); } finally { socket.destroy(); } },
  });
  liveness.start();
  // A local end or destroy can precede the socket close event.
  const canReceive = () => !detached && !socket.destroyed && socket.writable && broker.clients.has(client);
  socket.on("data", (chunk) => {
    if (!canReceive()) return;
    try {
      buffered.append(chunk);
      // Dispatch each complete message before decoding a later frame in this read.
      const decoded = decodeFrames(buffered.bytes, fragments, raw => {
        broker.receive(client, raw);
        // Explicit detach releases the broker binding before sending its receipt.
        return canReceive();
      });
      buffered.retain(decoded.rest);
      if (!canReceive()) return;
      for (const control of decoded.controls) {
        if (control.opcode === 8) {
          detach();
          socket.end(frame(control.payload, 8));
          return;
        }
        if (control.opcode === 9) socket.write(frame(control.payload, 10));
        if (control.opcode === 10) liveness.pong(control.payload);
      }
    } catch (error) {
      try {
        client.send({
          jsonrpc: "2.0",
          method: "server/transportError",
          params: { serverId: target.id, message: error.message },
        });
      } finally {
        detach();
        socket.end(frame(Buffer.from([0x03, 0xea]), 8));
      }
    }
  });
  if (buffered.length) socket.emit("data", Buffer.alloc(0));
  socket.on("end", () => {
    detach();
    if (!socket.destroyed) socket.destroy();
  });
  socket.on("close", detach);
  socket.on("error", detach);
};
}
