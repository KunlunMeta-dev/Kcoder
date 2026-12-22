import { isContract } from '../shared/generated/validator.mjs';

export const STANDALONE_SEARCH_CAPABILITY = 'threadStandaloneSearchV1';
export const STANDALONE_THREAD_INDEX_CAPABILITY = 'threadStandaloneIndexV1';
export const STANDALONE_THREAD_LIST_METHOD = 'thread/standalone/list';
const MAX_CLIENT_CURSORS = 64;
const clientCursors = new WeakMap();

export function ownsStandaloneThreadIndex(client) {
  if (client?.channel !== 'runtime' || client.nativeManagementOnly) return false;
  try { return client.standaloneThreadIndexOwnerCurrent?.() === true; }
  catch { return false; }
}

export function standaloneThreadListAdmissionError(request, client, backend) {
  if (request.method !== STANDALONE_THREAD_LIST_METHOD) return null;
  if (!ownsStandaloneThreadIndex(client)) {
    return { code: -32023, message: 'Standalone thread list requires an authenticated runtime target' };
  }
  const capability = STANDALONE_THREAD_INDEX_CAPABILITY;
  if (client.initialized !== true || client[capability] !== true || backend?.[capability] !== true) {
    return { code: -32602, message: `${capability} negotiation is required` };
  }
  const validId = typeof request.id === 'string' || (Number.isSafeInteger(request.id) && request.id >= 0);
  if (!validId || (request.jsonrpc !== undefined && request.jsonrpc !== '2.0')) {
    return { code: -32600, message: 'Standalone thread list requires a valid JSON-RPC request ID' };
  }
  const params = request.params === undefined ? {} : request.params;
  if (!isContract('StandaloneThreadListParams', params)) {
    return { code: -32602, message: 'Invalid standalone thread list parameters' };
  }
  if (params.searchQuery != null && (client[STANDALONE_SEARCH_CAPABILITY] !== true ||
      backend?.[STANDALONE_SEARCH_CAPABILITY] !== true || !params.searchQuery.trim())) {
    return { code: -32602, message: 'An explicit query and threadStandaloneSearchV1 negotiation are required' };
  }
  if (typeof params.cursor === 'string' && !clientCursors.get(client)?.has(params.cursor)) {
    return { code: -32602, message: 'Standalone thread list cursor does not belong to this connection' };
  }
  return null;
}

export function projectStandaloneThreadListResponse(response, pending) {
  if (pending.method !== STANDALONE_THREAD_LIST_METHOD) return response;
  const refuse = (code, message) => ({ jsonrpc: '2.0', id: response.id, error: { code, message } });
  if (!ownsStandaloneThreadIndex(pending.client)) {
    clientCursors.delete(pending.client);
    return refuse(-32023, 'Standalone thread list target is no longer authorized');
  }
  const cursors = clientCursors.get(pending.client) ?? new Set();
  if (typeof pending.params?.cursor === 'string') cursors.delete(pending.params.cursor);
  if (response.error) return response;
  if (!isContract('StandaloneThreadListResult', response.result)) {
    return refuse(-32057, 'Invalid standalone thread list response');
  }
  // Native binds cursors to its shared stdio connection. Gateway additionally
  // binds a delivered cursor to this individual authenticated WebSocket.
  if (typeof response.result.nextCursor === 'string') {
    if (cursors.size >= MAX_CLIENT_CURSORS) cursors.delete(cursors.values().next().value);
    cursors.add(response.result.nextCursor);
    clientCursors.set(pending.client, cursors);
  }
  return response;
}
