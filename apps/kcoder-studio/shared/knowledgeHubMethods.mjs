/**
 * Knowledge Hub (`knowledgeHub/*`) RPC surface for Gateway clients.
 *
 * Mirrors `KNOWLEDGE_HUB_METHODS` and `KNOWLEDGE_HUB_SENSITIVE_METHODS` in
 * `crates/kcoder_app_protocol/src/knowledge_hub.rs`; a Node test keeps both in sync.
 * A method missing here is never forwarded, even when it shares the prefix.
 */
export const KNOWLEDGE_HUB_CAPABILITY = 'knowledgeHubV1';
/** Per-session knowledge base selection (`thread/metadata/update`) and the `local_knowledge_search` tool. */
export const KNOWLEDGE_HUB_AGENT_TOOL_CAPABILITY = 'knowledgeHubAgentToolV1';
/** Standalone query rewriting and explicit refresh of saved server capabilities. */
export const KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY = 'knowledgeHubQueryRewriteV1';
/** Workspace Q&A: sessions, streamed answers, stop, attach and detach. */
export const KNOWLEDGE_HUB_CHAT_CAPABILITY = 'knowledgeHubChatV1';
/** Journaled writes: knowledge bases, documents, chunk edits and the operation journal. */
export const KNOWLEDGE_HUB_WRITE_CAPABILITY = 'knowledgeHubWriteV1';
/** Advanced knowledge base settings on knowledgeHub/kb/update. */
export const KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY = 'knowledgeHubKbSettingsV1';
export const KNOWLEDGE_HUB_CONNECTION_CHANGED = 'knowledgeHub/connection/changed';
/** Stream event notification; delivered only to the client that owns the stream. */
export const KNOWLEDGE_HUB_CHAT_EVENT = 'knowledgeHub/chat/event';
/** Upload progress; delivered only to the client that submitted the operation. */
export const KNOWLEDGE_HUB_OPERATION_PROGRESS = 'knowledgeHub/operation/progress';
export const KNOWLEDGE_HUB_ERROR_CODE = -32040;

/** `[method, readOnly]`; a request that is not read-only reports an unknown outcome on timeout. */
export const KNOWLEDGE_HUB_METHODS = Object.freeze([
  ['knowledgeHub/connection/list', true],
  ['knowledgeHub/account/login', false],
  ['knowledgeHub/account/logout', false],
  ['knowledgeHub/connection/remove', false],
  ['knowledgeHub/connection/rename', false],
  ['knowledgeHub/connection/refresh', false],
  ['knowledgeHub/workspace/select', false],
  ['knowledgeHub/capabilities/read', true],
  ['knowledgeHub/kb/list', true],
  ['knowledgeHub/kb/read', true],
  ['knowledgeHub/doc/list', true],
  ['knowledgeHub/doc/read', true],
  ['knowledgeHub/doc/statusBatch', true],
  ['knowledgeHub/doc/preview', true],
  ['knowledgeHub/chunk/list', true],
  ['knowledgeHub/chunk/read', true],
  ['knowledgeHub/search/test', true],
  ['knowledgeHub/citation/resolve', true],
  ['knowledgeHub/session/list', true],
  ['knowledgeHub/session/create', false],
  ['knowledgeHub/session/messages', true],
  ['knowledgeHub/session/delete', false],
  ['knowledgeHub/chat/start', false],
  ['knowledgeHub/chat/stop', false],
  ['knowledgeHub/chat/attach', true],
  ['knowledgeHub/chat/detach', false],
  ['knowledgeHub/kb/create', false],
  ['knowledgeHub/kb/update', false],
  ['knowledgeHub/kb/delete', false],
  ['knowledgeHub/doc/upload', false],
  ['knowledgeHub/doc/update', false],
  ['knowledgeHub/doc/delete', false],
  ['knowledgeHub/doc/reparse', false],
  ['knowledgeHub/doc/cancel', false],
  ['knowledgeHub/chunk/update', false],
  ['knowledgeHub/operation/list', true],
  ['knowledgeHub/operation/read', true],
  ['knowledgeHub/operation/reconcile', false],
].map(entry => Object.freeze(entry)));

/** Methods that also need `knowledgeHubChatV1`; mirrors `KNOWLEDGE_HUB_CHAT_METHODS`. */
export const KNOWLEDGE_HUB_CHAT_METHODS = Object.freeze([
  'knowledgeHub/session/list',
  'knowledgeHub/session/create',
  'knowledgeHub/session/messages',
  'knowledgeHub/session/delete',
  'knowledgeHub/chat/start',
  'knowledgeHub/chat/stop',
  'knowledgeHub/chat/attach',
  'knowledgeHub/chat/detach',
]);

/** Methods that also need `knowledgeHubWriteV1`; mirrors `KNOWLEDGE_HUB_WRITE_METHODS`. */
export const KNOWLEDGE_HUB_WRITE_METHODS = Object.freeze([
  'knowledgeHub/kb/create',
  'knowledgeHub/kb/update',
  'knowledgeHub/kb/delete',
  'knowledgeHub/doc/upload',
  'knowledgeHub/doc/update',
  'knowledgeHub/doc/delete',
  'knowledgeHub/doc/reparse',
  'knowledgeHub/doc/cancel',
  'knowledgeHub/chunk/update',
  'knowledgeHub/operation/list',
  'knowledgeHub/operation/read',
  'knowledgeHub/operation/reconcile',
]);

/** Methods whose params carry a secret; logs and retained request state drop the params entirely. */
export const KNOWLEDGE_HUB_SENSITIVE_METHODS = Object.freeze(['knowledgeHub/account/login']);

const methods = new Map(KNOWLEDGE_HUB_METHODS);
const sensitive = new Set(KNOWLEDGE_HUB_SENSITIVE_METHODS);
const chatMethods = new Set(KNOWLEDGE_HUB_CHAT_METHODS);
const writeMethods = new Set(KNOWLEDGE_HUB_WRITE_METHODS);
const notifications = new Set([
  KNOWLEDGE_HUB_CONNECTION_CHANGED, KNOWLEDGE_HUB_CHAT_EVENT, KNOWLEDGE_HUB_OPERATION_PROGRESS,
]);

export function isKnowledgeHubMethod(method) {
  return typeof method === 'string' && methods.has(method);
}

/** Uses the `knowledgeHub/` namespace without being an allow-listed method. */
export function isUnlistedKnowledgeHubMethod(method) {
  return typeof method === 'string' && method.startsWith('knowledgeHub/') &&
    !notifications.has(method) && !methods.has(method);
}

export function isKnowledgeHubChatMethod(method) {
  return typeof method === 'string' && chatMethods.has(method);
}

export function isKnowledgeHubWriteMethod(method) {
  return typeof method === 'string' && writeMethods.has(method);
}

export function isKnowledgeHubReadOnly(method) {
  return methods.get(method) === true;
}

export function isKnowledgeHubSensitive(method) {
  return sensitive.has(method);
}

/** Loggable or retainable params: sensitive methods keep nothing, not even field names. */
export function redactKnowledgeHubParams(method, params) {
  return sensitive.has(method) ? '[redacted]' : params;
}

/** The scoped connection IDs a request or its result refers to. */
export function knowledgeHubConnectionIds(params, result) {
  const ids = new Set();
  const add = value => {
    if (typeof value === 'string' && value && value.length <= 128) ids.add(value);
  };
  add(params?.connectionId);
  add(result?.connectionId);
  add(result?.connection?.connectionId);
  if (Array.isArray(result?.connections)) {
    for (const connection of result.connections.slice(0, 256)) add(connection?.connectionId);
  }
  return [...ids];
}
