import { ownsStandaloneThreadIndex } from './broker-standalone-thread-index.js';
import { readRetiredExclusions, standaloneChatPath, standaloneRegistration } from './broker-standalone-idle.js';
import { retainThreadExclusionReader } from './workspace-broker-release.js';

// Remember only which Native processes this browser session has initialized.
// Every exclusion needs a fresh Native read; no inventory or permission is cached.
const sessions = new WeakMap();
const capability = 'gatewayThreadExclusionsV1';
const maxWorkspaces = 256;
const openBatches = new WeakSet();

function pathKey(path) {
  if (typeof path !== 'string' || Buffer.byteLength(path) > 4096 || /[\p{Cc}]/u.test(path)) return null;
  if (process.platform === 'win32') {
    if (path.startsWith('\\\\?\\') && (path.includes('/') ||
        path.slice(4).split('\\').some(part => /[. ]$/.test(part)))) return null;
    path = path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '').replaceAll('\\', '/');
    if (!/^[A-Za-z]:\//.test(path)) return null;
    path = path[0].toUpperCase() + path.slice(1);
  } else if (!path.startsWith('/')) return null;
  if (path.split('/').some(segment => segment === '.' || segment === '..')) return null;
  return path;
}

function current(broker, client) {
  return broker.clients.has(client) && client.initialized === true && !client.knowledgeHubMobile &&
    client[capability] === true && client.threadListExactIdV1 === true && ownsStandaloneThreadIndex(client);
}

function eligible(broker, target, signature) {
  const capabilities = broker.initializeResponse?.result?.capabilities;
  const flags = capabilities?.experimental;
  return broker.reusable && broker.acceptsClient && !broker.dedicatedGroup && !broker.nativeManagementOnly &&
    broker.targetTransport === 'local' && broker.targetId === target.id && broker.serverId === target.id &&
    broker.agentMessageTargetSignature === signature && broker.child?.exitCode === null &&
    broker.child.signalCode === null && capabilities?.threadResume === true &&
    flags?.threadListExactIdV1 === true && flags.threadListCompleteness === true;
}

export function createThreadExclusions({ session, target, broker, client, signature, accountGeneration,
  key, brokersFor, workspaceBrokerKey }) {
  const owner = client.authorizationOwner;
  if (!session || session.deviceId || target.transport !== 'local' || target.runtime !== 'kcoder' || target.security ||
      !owner || !Number.isSafeInteger(accountGeneration) || accountGeneration < 0 ||
      !signature || typeof brokersFor !== 'function' || client.nativeManagementOnly || client.channel !== 'runtime') return;
  const known = sessions.get(session) ?? new Map();
  sessions.set(session, known);
  const scope = JSON.stringify([target.id, signature, accountGeneration]);
  const identity = path => JSON.stringify([target.id, signature, accountGeneration, path]);
  const active = () => !session.deviceId && client.authorizationOwner === owner && current(broker, client) &&
    eligible(broker, target, signature) && brokersFor(key)?.has(broker);
  const select = (path, entry = known.get(identity(path))) => {
    if (entry?.owner !== owner) return;
    const peer = entry.broker.deref();
    if (!peer || peer === broker || !eligible(peer, target, signature)) return;
    const dir = peer.initializeResponse.result.cwd;
    if (pathKey(dir) !== path) return;
    const peers = brokersFor(entry.key);
    if (!peers || !peers.has(peer) || peers.size !== 1) return;
    // Resolve only a previously admitted path from Native, never a client path.
    if (workspaceBrokerKey(target, dir) !== entry.key) return;
    return peer;
  };
  const evictionCandidate = () => {
    const oldest = known.keys().next().value;
    const first = known.get(oldest);
    if (!first.generation?.anchor || first.owner !== owner || first.scope !== scope) return oldest;
    // A retired chat needs its registration to request a fresh Native proof.
    // Prefer a recent chat still held by a registered client of this session.
    for (const [id, entry] of [...known].reverse()) {
      if (!entry.generation || entry.owner !== owner || entry.scope !== scope) continue;
      const peer = entry.broker.deref();
      if (!peer?.clientCount) continue;
      const path = pathKey(peer.initializeResponse?.result?.cwd);
      if (!path || !standaloneChatPath(path) || select(path, entry) !== peer) continue;
      for (const member of peer.clients) {
        if (entry.members.has(member) && member.authorizationOwner === owner && current(peer, member)) return id;
      }
    }
    return oldest;
  };
  return {
    register() {
      if (!active()) return false;
      const path = pathKey(broker.initializeResponse.result.cwd);
      if (!path) return false;
      const id = identity(path);
      const previous = known.get(id);
      const members = previous?.owner === owner && previous.broker.deref() === broker
        ? previous.members : new WeakSet();
      members.add(client);
      known.delete(id);
      if (known.size >= maxWorkspaces) {
        const victim = evictionCandidate();
        // An in-flight read still holds the entry. It must drop this negative
        // result without treating capacity pressure as a change of authority.
        known.get(victim).evicted = true;
        known.delete(victim);
      }
      known.set(id, { key, owner, scope, members, broker: new WeakRef(broker), generation: standaloneRegistration(broker) });
      return true;
    },
    async read({ threadId, workspacePaths }) {
      if (!active()) throw new Error('Workspace scope retired');
      if (openBatches.has(session)) return { threadId, excluded: [] };
      openBatches.add(session);
      const readers = new Set();
      try {
        const confirmed = new Map();
        let next = 0, failed = false;
        const inspect = async () => {
          try {
            while (!failed && next < workspacePaths.length) {
              const index = next++;
              const path = pathKey(workspacePaths[index]);
              if (!active()) throw new Error('Workspace scope retired');
              const entry = known.get(identity(path));
              const peer = select(path, entry);
              if (!peer) continue;
              const release = retainThreadExclusionReader(peer);
              readers.add(release);
              const response = await new Promise(resolve => peer.sendInternalRequest('thread/list',
                { threadId, allowPartial: true, limit: 1 }, { threadExclusionRead: true, onResponse: resolve }));
              const result = response?.result;
              if (response?.error || result?.completeness !== 'complete' || result.issueCount !== 0 ||
                  result.nextCursor != null || !Array.isArray(result.threads) || result.threads.length > 1 ||
                  result.threads.some(row => row?.id !== threadId)) throw new Error('Workspace index unavailable');
              // A possible match always goes through the original workspace-bound client.
              if (!result.threads.length) confirmed.set(index, { peer, entry });
              else {
                readers.delete(release);
                release();
              }
            }
          } catch { failed = true; }
        };
        await Promise.all(Array.from({ length: Math.min(4, workspacePaths.length) }, inspect));
        if (failed || !active()) throw new Error('Workspace index unavailable');
        const excluded = await readRetiredExclusions({
          broker, threadId, paths:workspacePaths, active, brokersFor, pathKey,
          keyFor:path => workspaceBrokerKey(target, path),
          lookup:path => {
            const entry = known.get(identity(path));
            return entry?.owner === owner ? entry : null;
          },
        });
        for (const [index, { peer, entry }] of confirmed) {
          const path = pathKey(workspacePaths[index]);
          if (entry.evicted && !known.has(identity(path)) && select(path, entry) === peer) continue;
          if (select(path) !== peer) throw new Error('Workspace scope retired');
          excluded.push(index);
        }
        return { threadId, excluded: excluded.sort((a,b) => a-b) };
      } finally {
        openBatches.delete(session);
        for (const release of readers) release();
      }
    },
  };
}

export function handleThreadExclusions(broker, client, request) {
  if (request.method !== 'gateway/thread/exclusions') return false;
  const validId = typeof request.id === 'string' || (Number.isSafeInteger(request.id) && request.id >= 0);
  const send = fields => {
    if (broker.clients.has(client)) client.send({ jsonrpc:'2.0', id:validId ? request.id : null, ...fields });
  };
  const reject = code => send({ error:{ code, message:'Original workspace index unavailable' } });
  const { threadId, workspacePaths } = request.params ?? {};
  if (!client.threadExclusions || !current(broker, client)) reject(-32601);
  else if (!validId || (request.jsonrpc !== undefined && request.jsonrpc !== '2.0')) reject(-32600);
  else if (typeof threadId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(threadId) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(threadId) ||
      !Array.isArray(workspacePaths) || !workspacePaths.length || workspacePaths.length > maxWorkspaces ||
      Object.keys(request.params).length !== 2 || workspacePaths.some(path => !pathKey(path)) ||
      new Set(workspacePaths.map(pathKey)).size !== workspacePaths.length) reject(-32602);
  else void client.threadExclusions.read(request.params).then(result => {
    if (current(broker, client)) send({ result });
    else reject(-32023);
  }, () => reject(-32020));
  return true;
}
