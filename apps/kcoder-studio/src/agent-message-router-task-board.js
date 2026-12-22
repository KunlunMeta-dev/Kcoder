import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isContract } from '../shared/generated/validator.mjs';
import { validAgentMessageAddress } from '../shared/agentMessageMethods.mjs';
import { AgentMessageRouterError, ROUTER_METHODS, requireRouter, routeProof, sameAddress } from './agent-message-router-private.js';

export const TASK_BOARD_READ_CAPABILITY = 'taskBoardReadV1';
const MAX_WORKSPACES = 32;
const MAX_ROWS_PER_WORKSPACE = 100;
const MAX_SNAPSHOT_ROWS = 1024;
const MAX_ENDPOINT_BYTES = 112 * 1024;
const MAX_RESULT_BYTES = 32 * 1024;
const MAX_CURSORS = 64;
const MAX_CURSORS_PER_SOURCE = 8;
const CURSOR_TTL_MS = 120_000;
const MAX_PARALLEL = 4;
const COLLECTION_BUDGET_MS = 8_000;
const AUTHORIZATION_BUDGET_MS = 4_000;
const bounded = (text, bytes) => typeof text === 'string' && text.trim() !== '' &&
  Buffer.byteLength(text) <= bytes && !/[\p{Cc}]/u.test(text);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value));
const scopeOf = endpoint => ({ targetId: endpoint.identity.targetId, workspaceId: endpoint.identity.workspaceId });
const scopeKey = workspace => JSON.stringify([workspace.targetId, workspace.workspaceId]);
const outcome = (reason, code) => new AgentMessageRouterError('AGENT_MESSAGES_TASK_BOARD_' + reason, code);

export function validTaskBoardRequest(input) {
  if (!isContract('TaskBoardRequest', input)) return false;
  const { scope, states, query, cursor, updatedFromMs, updatedBeforeMs, limit } = input;
  return (scope?.targetId == null || bounded(scope.targetId, 256)) &&
    (scope?.workspaceId == null || bounded(scope.workspaceId, 256)) &&
    (states == null || states.length === new Set(states).size) &&
    (query == null || bounded(query, 256)) &&
    (cursor == null || bounded(cursor, 2048)) &&
    (limit == null || Number.isInteger(limit) && limit >= 1 && limit <= 10) &&
    (updatedFromMs == null || timestamp(updatedFromMs)) &&
    (updatedBeforeMs == null || timestamp(updatedBeforeMs)) &&
    (updatedFromMs == null || updatedBeforeMs == null || updatedFromMs < updatedBeforeMs);
}

function matches(item, request) {
  return (!request.states?.length || request.states.includes(item.state)) &&
    (request.query == null || item.title?.toLowerCase().includes(request.query.toLowerCase())) &&
    (request.updatedFromMs == null || item.updatedAtMs != null && item.updatedAtMs >= request.updatedFromMs) &&
    (request.updatedBeforeMs == null || item.updatedAtMs != null && item.updatedAtMs < request.updatedBeforeMs);
}

function validEndpointResult(result, request, source) {
  if (!isContract('TaskBoardEndpointResult', result) ||
      !isDeepStrictEqual(result.workspace, request.workspace) ||
      result.items.length > MAX_ROWS_PER_WORKSPACE || encodedBytes(result) > MAX_ENDPOINT_BYTES) return false;
  const observable = result.status === 'observed' || result.status === 'partial';
  if (observable ? !timestamp(result.observedAtMs) : result.observedAtMs != null) return false;
  if ((!observable || request.verifyOnly) && result.items.length !== 0) return false;
  const seen = new Set();
  for (const item of result.items) {
    if (!validAgentMessageAddress(item.address) || item.address.threadId !== item.threadId ||
        scopeKey(item.address) !== scopeKey(request.workspace) || sameAddress(item.address, source.address) ||
        request.onlyThreadId != null && item.threadId !== request.onlyThreadId ||
        item.title != null && !bounded(item.title, 512) ||
        item.updatedAtMs != null && (!timestamp(item.updatedAtMs) || item.updatedAtMs === 0) ||
        !matches(item, request.request)) return false;
    const key = JSON.stringify([item.threadId, item.work?.workId ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function withinSignal(signal, work) {
  if (signal.aborted) return Promise.reject(outcome('CANCELLED'));
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(outcome('CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([Promise.resolve().then(work), aborted])
    .finally(() => signal.removeEventListener('abort', onAbort));
}

async function batch(entries, signal, operation) {
  const values = new Array(entries.length).fill(null);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, entries.length) }, async () => {
    while (index < entries.length && !signal.aborted) {
      const slot = index++;
      values[slot] = await operation(entries[slot], signal);
    }
  }));
  return values;
}

const rowKey = row => JSON.stringify([row.address.targetId, row.address.workspaceId, row.threadId, row.work?.workId ?? null]);
const ascending = (left, right) => left === right ? 0 : left < right ? -1 : 1;
const compareRows = (left, right) => (right.updatedAtMs ?? -1) - (left.updatedAtMs ?? -1) ||
  ascending(rowKey(left), rowKey(right));

/** Snapshots store observed rows only. Every page reauthorizes their owners. */
export function createTaskBoardReader({ candidateEndpoints, refreshEndpoint, nativeRequest,
  endpointFeatureCapabilities, acquireEndpoint, authorityStamp, restrictedThread = () => undefined, now = Date.now }) {
  const cursors = new Map();

  async function atEndpoint(source, endpoint, request, signal, verifyOnly, verifyThreadIds = []) {
    const workspace = scopeOf(endpoint);
    const unavailable = { workspace, status: 'unavailable', observedAtMs: null, items: [] };
    let lease;
    try {
      return await withinSignal(signal, async () => {
        source.verify();
        await refreshEndpoint(source, endpoint);
        source.verify();
        const features = await endpointFeatureCapabilities(endpoint);
        if (!features.has(TASK_BOARD_READ_CAPABILITY)) return { ...unavailable, status: 'unsupported' };
        if (signal.aborted) throw outcome('CANCELLED');
        lease = acquireEndpoint(endpoint);
        lease.verify();
        const onlyThreadId = restrictedThread(source, endpoint);
        const payload = { sourceThreadId: source.sourceThreadId, workspace, request, verifyOnly,
          ...(onlyThreadId ? { onlyThreadId } : {}),
          ...(verifyThreadIds.length ? { verifyThreadIds } : {}) };
        const value = await nativeRequest(endpoint, ROUTER_METHODS.taskBoard, payload,
          routeProof(source.endpoint.identity, endpoint.identity, source.authorizationId));
        lease.verify();
        source.verify();
        requireRouter(validEndpointResult(value, payload, source), 'AGENT_MESSAGES_INVALID_TASK_BOARD_RESPONSE');
        return value;
      });
    } catch {
      source.verify();
      return unavailable;
    } finally {
      lease?.release();
    }
  }

  async function reauthorize(source, records, request, callerSignal, items = []) {
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(AUTHORIZATION_BUDGET_MS)]);
    const endpoints = records.filter(record => ['observed', 'partial'].includes(record.status));
    const threads = new Map();
    for (const item of items) {
      const key = scopeKey(item.address);
      if (!threads.has(key)) threads.set(key, new Set());
      threads.get(key).add(item.threadId);
    }
    const checks = await batch(endpoints, signal,
      (record, active) => atEndpoint(source, record.endpoint, request, active, true,
        [...(threads.get(scopeKey(record.workspace)) ?? [])]));
    return new Map(endpoints.map((record, index) => [record.endpoint, checks[index]?.status]));
  }

  function page(snapshot, offset) {
    const { request } = snapshot;
    const selected = [];
    const itemScopes = new Map();
    const tentativeCursor = '0'.repeat(48);
    let end = offset;
    while (end < snapshot.items.length && selected.length < request.limit) {
      const row = snapshot.items[end];
      const key = scopeKey(row.address);
      const scope = snapshot.scopes.find(scope => scopeKey(scope.workspace) === key);
      if (!scope) throw outcome('INVALID_OBSERVATION');
      const nextScopes = new Map(itemScopes).set(key, scope);
      const nextRows = [...selected, row];
      if (encodedBytes({ coverage: 'partial', scopes: [...nextScopes.values()], items: nextRows, nextCursor: tentativeCursor }) > MAX_RESULT_BYTES) break;
      selected.push(row);
      itemScopes.set(key, scope);
      end++;
    }
    if (end === offset && end < snapshot.items.length) throw outcome('RESULT_LIMIT');
    const nextCursor = end < snapshot.items.length ? randomBytes(24).toString('hex') : null;
    const result = { coverage: snapshot.complete ? 'complete' : 'partial',
      scopes: [...itemScopes.values()], items: selected, nextCursor };
    for (const scope of snapshot.scopes) {
      if (itemScopes.has(scopeKey(scope.workspace))) continue;
      if (encodedBytes({ ...result, scopes: [...result.scopes, scope] }) > MAX_RESULT_BYTES)
        result.coverage = 'partial';
      else result.scopes.push(scope);
    }
    return { result, end };
  }

  return async function readTaskBoard(source, input, callerSignal = new AbortController().signal) {
    requireRouter(validTaskBoardRequest(input), 'AGENT_MESSAGES_TASK_BOARD_INVALID_REQUEST');
    const { cursor, ...filters } = input;
    const request = { ...filters, limit: filters.limit ?? 10, scope: filters.scope ?? { kind: 'current_workspace' } };
    await source.checkCurrentAuthority(); source.verify();
    requireRouter(!callerSignal.aborted, 'AGENT_MESSAGES_TASK_BOARD_CANCELLED');
    const stamp = authorityStamp(source);
    let snapshot, offset = 0, prior, continuation;
    if (cursor != null) {
      prior = cursors.get(cursor);
      requireRouter(prior && prior.owner === source.bindingHandle && prior.expires > now() &&
        prior.stamp === stamp && isDeepStrictEqual(prior.snapshot.request, request),
      'AGENT_MESSAGES_TASK_BOARD_CURSOR_INVALID');
      snapshot = prior.snapshot; offset = prior.offset;
      continuation = page(snapshot, offset);
      const checks = await reauthorize(source, snapshot.records, request, callerSignal, continuation.result.items);
      requireRouter(!callerSignal.aborted, 'AGENT_MESSAGES_TASK_BOARD_CANCELLED');
      requireRouter([...checks.values()].every(status => status === 'observed'),
        'AGENT_MESSAGES_TASK_BOARD_CURSOR_INVALID');
    } else {
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(COLLECTION_BUDGET_MS)]);
      const matchesScope = endpoint => {
        const workspace = scopeOf(endpoint);
        if (request.scope.kind === 'current_workspace') return scopeKey(workspace) === scopeKey(source.address);
        return (request.scope.targetId == null || request.scope.targetId === workspace.targetId) &&
          (request.scope.workspaceId == null || request.scope.workspaceId === workspace.workspaceId);
      };
      let candidates;
      try {
        const boundedSource = { ...source, verify() {
          if (signal.aborted) throw outcome('CANCELLED');
          source.verify();
        } };
        candidates = await withinSignal(signal, () => candidateEndpoints(boundedSource, request.scope.targetId));
      } catch {
        source.verify();
        candidates = { entries: [source.endpoint], complete: false };
      }
      const found = candidates.entries.filter(matchesScope);
      if (!found.length && request.scope.kind !== 'visible') throw outcome('ROUTE_UNAVAILABLE');
      const entries = found.slice(0, MAX_WORKSPACES);
      let complete = candidates.complete && found.length <= entries.length;
      const observations = await batch(entries, signal, (endpoint, active) => atEndpoint(source, endpoint, request, active, false));
      const collected = entries.map((endpoint, index) => ({
        ...(observations[index] ?? { workspace: scopeOf(endpoint), status: 'unavailable', observedAtMs: null, items: [] }), endpoint,
      }));
      const checks = await reauthorize(source, collected, request, callerSignal);
      const records = collected.flatMap(record => {
        const status = checks.has(record.endpoint) && checks.get(record.endpoint) !== 'observed'
          ? checks.get(record.endpoint) === 'denied' ? 'denied' : 'unavailable'
          : record.status;
        if (status !== 'observed') complete = false;
        if (status === 'denied') return [];
        return [status === record.status ? record : { ...record, status, observedAtMs: null, items: [] }];
      });
      if (entries.length && !records.length && request.scope.kind !== 'visible') throw outcome('NOT_PERMITTED');
      const items = records.flatMap(record => record.items).sort(compareRows);
      if (items.length > MAX_SNAPSHOT_ROWS) { items.length = MAX_SNAPSHOT_ROWS; complete = false; }
      snapshot = { request, complete, items, records: records.map(({ items: _items, ...record }) => record),
        scopes: records.map(({ workspace, status, observedAtMs }) => ({ workspace, status, observedAtMs })) };
    }

    source.verify(); await source.checkCurrentAuthority(); source.verify();
    requireRouter(!callerSignal.aborted, 'AGENT_MESSAGES_TASK_BOARD_CANCELLED');
    requireRouter(stamp === authorityStamp(source), 'AGENT_MESSAGES_TASK_BOARD_AUTHORITY_CHANGED');
    if (cursor != null) requireRouter(cursors.get(cursor) === prior, 'AGENT_MESSAGES_TASK_BOARD_CURSOR_INVALID');
    const { result, end } = continuation ?? page(snapshot, offset);
    if (result.nextCursor) {
      for (const [key, value] of cursors) if (value.expires <= now()) cursors.delete(key);
      const owned = [...cursors.entries()].filter(([, value]) => value.owner === source.bindingHandle);
      if (!prior && owned.length >= MAX_CURSORS_PER_SOURCE) cursors.delete(owned[0][0]);
      requireRouter(cursors.size < MAX_CURSORS || prior, 'AGENT_MESSAGES_TASK_BOARD_CURSOR_LIMIT');
      cursors.set(result.nextCursor, { snapshot, stamp, offset: end,
        owner: source.bindingHandle, expires: prior?.expires ?? now() + CURSOR_TTL_MS });
    }
    if (cursor != null) cursors.delete(cursor);
    return result;
  };
}
