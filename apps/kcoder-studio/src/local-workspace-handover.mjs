const path = '/api/startup/local-workspace-handover';
const targetId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const brokerWorkspace = key => JSON.parse(key)[1];

const isLive = broker => !broker.closed && broker.child.exitCode === null && broker.child.signalCode === null;
const sameTarget = (broker, target, signature) =>
  broker.targetId === target.id && broker.agentMessageTargetSignature === signature;

/** Reserve admission for one explicit switch. The Native lock remains authoritative. */
export function createLocalWorkspaceHandover({ authorize, sameOrigin, readBody, respond,
  getTarget, matchesInstalledImage, workspaceFor, signature, brokersInWorkspace, connect }) {
  const reservations = new Map();
  const available = target => target?.transport === 'local' && target.runtime === 'kcoder' &&
    !target.security && matchesInstalledImage(target);
  function sharedDefaultWorkspaces(targets) {
    const groups = new Map();
    for (const target of targets) {
      if (!available(target)) continue;
      let workspace;
      try { workspace = workspaceFor(target); }
      catch { continue; } // Keep the existing startup diagnostic for an unresolved target.
      const group = groups.get(workspace);
      if (group) group.push(target);
      else groups.set(workspace, [target]);
    }
    for (const [workspace, group] of groups) {
      if (group.length < 2) groups.delete(workspace);
    }
    return groups;
  }
  const current = (target, sig, workspace) => getTarget(target.id) === target &&
    signature(target) === sig && available(target) && workspaceFor(target) === workspace;
  const ownsScope = (broker, target, sig, workspace) => {
    if (!isLive(broker) || !sameTarget(broker, target, sig) || broker.nativeManagementOnly ||
        broker.dedicatedGroup || !broker.ownsChannelHost || broker.idleShutdown.closing) return false;
    const initialized = broker.initializeResponse?.result;
    if (typeof initialized?.cwd !== 'string' || !initialized.cwd ||
        initialized.capabilities?.experimental?.integrationScopeV1 !== true ||
        initialized.capabilities?.experimental?.connectivityV1 !== true) return false;
    try { return workspaceFor(target, initialized.cwd) === workspace; }
    catch { return false; }
  };

  function restrictsAutomaticConnection(target, workspacePath, configuredTargets) {
    if (!available(target)) return false;
    const shared = sharedDefaultWorkspaces(configuredTargets);
    return shared.size > 0 && shared.has(workspaceFor(target, workspacePath));
  }

  function existingRuntimeForObservation(target, key, candidates) {
    const workspace = brokerWorkspace(key);
    if (getTarget(target.id) !== target || !available(target) || reservations.has(workspace)) return null;
    const sig = signature(target);
    return [...(candidates ?? [])].find(broker =>
      broker.acceptsClient && ownsScope(broker, target, sig, workspace)) ?? null;
  }

  function observeSharedWorkspaceHealth(groups, requestedTargets) {
    const observed = new Map();
    const requested = new Set(requestedTargets);
    for (const [workspace, group] of groups) {
      const wanted = group.filter(target => requested.has(target) && getTarget(target.id) === target);
      if (!wanted.length) continue;
      const members = new Set(group);
      const owners = new Map();
      for (const broker of brokersInWorkspace(workspace)) {
        const target = getTarget(broker.targetId);
        if (!members.has(target) || !available(target)) continue;
        if (ownsScope(broker, target, signature(target), workspace)) {
          owners.set(target, broker.initializeResponse.result);
        }
      }
      for (const target of wanted) {
        const connection = owners.get(target);
        if (connection) observed.set(target, connection);
        else if (owners.size === 1) observed.set(target, null);
        // With no witnessed owner, the catalog will show an unknown status.
      }
    }
    return observed;
  }

  function admit(target, key, permitted) {
    if (!reservations.size || target.transport !== 'local') return;
    const reserved = reservations.get(brokerWorkspace(key));
    if (reserved && (reserved !== permitted || target !== reserved.destination))
      throw new Error('LOCAL_WORKSPACE_HANDOVER_IN_PROGRESS');
  }

  async function handle(request, response, pathname) {
    if (pathname !== path) return false;
    let destinationTargetId;
    const reply = (code, status) => {
      respond(response, code, { status, ...(destinationTargetId ? { destinationTargetId } : {}) });
      return true;
    };
    if (request.method !== 'POST') return reply(405, 'unavailable');
    if (!sameOrigin(request)) return reply(403, 'unavailable');
    let owner;
    try { owner = await authorize(request); } catch { return reply(503, 'unavailable'); }
    if (!owner) return reply(403, 'unavailable');
    let intent;
    try { intent = JSON.parse(await readBody(request, 1024)); } catch { return reply(400, 'unavailable'); }
    if (!intent || typeof intent !== 'object' || Array.isArray(intent) ||
        Object.keys(intent).some(key => key !== 'sourceTargetId' && key !== 'destinationTargetId') ||
        typeof intent.destinationTargetId !== 'string' || !targetId.test(intent.destinationTargetId) ||
        (Object.hasOwn(intent, 'sourceTargetId') &&
          (typeof intent.sourceTargetId !== 'string' || !targetId.test(intent.sourceTargetId) ||
           intent.sourceTargetId === intent.destinationTargetId)))
      return reply(400, 'unavailable');
    destinationTargetId = intent.destinationTargetId;

    let workspace, reservation, startedHandover = false;
    try {
      const destination = getTarget(destinationTargetId);
      if (!available(destination)) return reply(409, 'unavailable');
      workspace = workspaceFor(destination);
      const requestedSource = intent.sourceTargetId && getTarget(intent.sourceTargetId);
      if (intent.sourceTargetId && (!available(requestedSource) || workspaceFor(requestedSource) !== workspace))
        return reply(409, 'unavailable');
      if (reservations.has(workspace)) return reply(409, 'busy');
      const destinationSignature = signature(destination);
      const liveBrokers = () => brokersInWorkspace(workspace).filter(isLive);
      const owns = (broker, target, sig) => ownsScope(broker, target, sig, workspace);
      const existing = liveBrokers();
      if (existing.length !== 1) return reply(409, existing.length ? 'busy' : 'unavailable');
      const original = existing[0];
      if (owns(original, destination, destinationSignature)) {
        if (await authorize(request) !== owner) return reply(403, 'unavailable');
        if (reservations.has(workspace)) return reply(409, 'busy');
        return current(destination, destinationSignature, workspace) && owns(original, destination, destinationSignature)
          ? reply(200, 'ready') : reply(409, 'unavailable');
      }
      const source = getTarget(original.targetId);
      if (!available(source) || (requestedSource && source !== requestedSource) ||
          workspaceFor(source) !== workspace) return reply(409, 'unavailable');
      const sourceSignature = signature(source);
      if (!owns(original, source, sourceSignature)) return reply(409, 'unavailable');
      if (original.hasProtectedIdleResources || original.idleShutdown.operation) return reply(409, 'busy');

      reservation = { destination };
      reservations.set(workspace, reservation);
      const isCurrent = async () => await authorize(request) === owner &&
        current(source, sourceSignature, workspace) && current(destination, destinationSignature, workspace);
      const mayStop = async () => await isCurrent() &&
        liveBrokers().every(broker => broker === original) &&
        isLive(original) && sameTarget(original, source, sourceSignature);
      if (!await mayStop()) return reply(409, 'unavailable');
      startedHandover = true;
      const release = await original.stopWhenIdle(mayStop);
      if (release.status === 'busy') return reply(409, 'busy');
      if (release.status === 'changed' || release.status === 'unsupported') return reply(409, 'unavailable');
      if (release.status !== 'stopped' || !original.closed) return reply(503, 'unknown');
      if (!await isCurrent() || liveBrokers().length) return reply(503, 'unknown');

      const started = await connect(destination, reservation);
      if (!await isCurrent()) return reply(503, 'unknown');
      if (!started || !liveBrokers().includes(started) || !owns(started, destination, destinationSignature))
        return reply(503, 'unknown');
      return reply(200, 'ready');
    } catch {
      return startedHandover ? reply(503, 'unknown') : reply(409, 'unavailable');
    } finally {
      if (reservation && reservations.get(workspace) === reservation) reservations.delete(workspace);
    }
  }
  return { admit, handle, sharedDefaultWorkspaces, observeSharedWorkspaceHealth,
    restrictsAutomaticConnection, existingRuntimeForObservation };
}
