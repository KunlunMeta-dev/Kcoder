import { isContract } from '../shared/generated/validator.mjs';

// A receipt identifies a process that exited cleanly. It never establishes
// absence of a thread. That requires another read from the live original profile.
const byBroker = new WeakMap();
const generations = new Map();
const maximumScopes = 1024;

export function bindStandaloneIdle(broker, key, verifyCurrent) {
  // Any subsequent launch, even a management process, retires the prior hint.
  generations.delete(key);
  if (!verifyCurrent) return;
  const generation = {};
  if (generations.size === maximumScopes) generations.delete(generations.keys().next().value);
  generations.set(key, generation);
  byBroker.set(broker, { key, generation, verifyCurrent });
}

export function standaloneRegistration(broker) {
  const binding = byBroker.get(broker);
  if (binding && generations.get(binding.key) === binding.generation) {
    binding.visited = true;
    return binding.generation;
  }
}

export function standaloneChatPath(cwd) {
  const path = cwd.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '').replaceAll('\\', '/');
  return /\/Documents\/KCoder\/\d{4}-\d{2}-\d{2}\/[a-z0-9][a-z0-9-]{0,19}-[a-z0-9]{8}$/.test(path);
}

export function standaloneIdleCandidate(broker) {
  const binding = byBroker.get(broker);
  const state = broker.initializeResponse?.result;
  const flags = state?.capabilities?.experimental;
  if (!binding?.visited || generations.get(binding.key) !== binding.generation ||
      broker.targetTransport !== 'local' || broker.nativeManagementOnly || broker.dedicatedGroup ||
      broker.clientCount || broker.closed || broker.restartRequest || broker.restartAdmissionRetired ||
      flags?.serverStandaloneIdleV1 !== true || flags.threadStandaloneCheckV1 !== true ||
      flags.threadStandaloneIndexV1 !== true || flags.threadListExactIdV1 !== true ||
      state.capabilities.threadResume !== true || typeof state.cwd !== 'string') return;
  if (!standaloneChatPath(state.cwd)) return;
  if (!binding.verifyCurrent(state.cwd)) return;
  return binding.generation;
}

export function confirmStandaloneIdle(generation, instanceId, response, exit) {
  if (exit?.code !== 0 || exit.signal != null || !instanceId ||
      response?.instanceId !== instanceId || response.accepted !== true ||
      typeof response.standaloneThreadId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(response.standaloneThreadId)) return;
  generation.anchor = response.standaloneThreadId;
}

/** Reuse no routing decision across requests, including for the same ID. */
export async function readRetiredExclusions({ broker, threadId, paths, lookup, active, brokersFor, keyFor, pathKey }) {
  if (broker.initializeResponse?.result?.capabilities?.experimental?.threadStandaloneCheckV1 !== true) return [];
  const eligible = (entry, path) => entry?.generation?.anchor && entry.generation.anchor !== threadId &&
    generations.get(entry.key) === entry.generation && !brokersFor(entry.key)?.size &&
    keyFor(path) === entry.key;
  const byAnchor = new Map();
  for (const [index, value] of paths.entries()) {
    const path = pathKey(value);
    const entry = lookup(path);
    if (!eligible(entry, path)) continue;
    const anchor = entry.generation.anchor;
    // Duplicate original identities cannot prove which directory was inspected.
    byAnchor.set(anchor, byAnchor.has(anchor) ? null : { index, path, entry });
  }
  const anchors = [...byAnchor.keys()].filter(id => byAnchor.get(id));
  const confirmed = [];
  for (let offset = 0; offset < anchors.length; offset += 64) {
    if (!active()) throw new Error('Workspace index retired');
    const params = { threadId, anchors: anchors.slice(offset, offset + 64) };
    if (!isContract('StandaloneThreadCheckParams', params)) continue;
    const reply = await new Promise(resolve => broker.sendInternalRequest('thread/standalone/check', params,
      { threadExclusionRead:true, onResponse:resolve }));
    if (reply?.error || !isContract('StandaloneThreadCheckResult', reply?.result) ||
        reply.result.threadId !== threadId) throw new Error('Workspace index unavailable');
    const pending = new Set(params.anchors);
    for (const row of reply.result.checked) {
      const item = byAnchor.get(row.threadId);
      if (!pending.delete(row.threadId) || !item || pathKey(row.workspacePath) !== item.path)
        throw new Error('Workspace index changed');
      confirmed.push(item);
    }
  }
  if (!active()) throw new Error('Workspace index retired');
  const excluded = [];
  for (const { index, path, entry } of confirmed) {
    if (!eligible(entry, path)) throw new Error('Workspace index changed');
    const current = lookup(path);
    // A new unrelated registration may have evicted an earlier page while
    // awaiting Native. Leave that path for a direct workspace-bound read.
    if (entry.evicted && !current) continue;
    if (entry !== current) throw new Error('Workspace index changed');
    excluded.push(index);
  }
  return excluded;
}
