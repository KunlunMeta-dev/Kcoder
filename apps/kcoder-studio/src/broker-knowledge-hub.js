import {
  KNOWLEDGE_HUB_CAPABILITY, KNOWLEDGE_HUB_CHAT_CAPABILITY, KNOWLEDGE_HUB_CHAT_EVENT,
  KNOWLEDGE_HUB_CONNECTION_CHANGED, KNOWLEDGE_HUB_ERROR_CODE, KNOWLEDGE_HUB_OPERATION_PROGRESS,
  KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY,
  KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY, KNOWLEDGE_HUB_WRITE_CAPABILITY, isKnowledgeHubChatMethod, isKnowledgeHubMethod,
  isKnowledgeHubSensitive, isKnowledgeHubWriteMethod, isUnlistedKnowledgeHubMethod,
  knowledgeHubConnectionIds,
} from '../shared/knowledgeHubMethods.mjs';

const MAX_OBSERVED_CONNECTIONS = 256;
const MAX_OWNED_STREAMS = 256;
const MAX_OWNED_OPERATIONS = 256;
const OPERATION_ID = /^[A-Za-z0-9-]{8,64}$/;
const EMPTY_PARAMS = Object.freeze({});
const STREAM_OPENERS = new Set(['knowledgeHub/chat/start', 'knowledgeHub/chat/attach']);
const STREAM_CONTROLS = new Set(['knowledgeHub/chat/stop', 'knowledgeHub/chat/detach']);
const DETACH = 'knowledgeHub/chat/detach';
const TERMINAL_EVENTS = new Set(['complete', 'interrupted']);

/** `chat/start` and `chat/attach` responses may name a stream that must be owned or closed. */
export function opensKnowledgeHubStream(method) {
  return STREAM_OPENERS.has(method);
}

function streamNotOwned() {
  const message = 'This answer stream is not open in this client';
  return { code: KNOWLEDGE_HUB_ERROR_CODE, message, data: { knowledgeHubError: {
    code: 'notFound', message, retryable: false, reason: 'streamNotFound',
  } } };
}

/**
 * Gateway admission, retained-state redaction and notification routing for `knowledgeHub/*`.
 *
 * Knowledge Hub connections belong to the target profile, but a connection-change
 * notification is delivered only to the clients that requested or listed that
 * connection through this broker. Other clients reconcile with `connection/list`.
 *
 * Q&A streams belong to the client whose `chat/start` or `chat/attach` opened them: their
 * events reach only that client, only it may stop or detach them, and when it detaches the
 * Gateway closes its streams with `chat/detach`. Detaching never stops a run; the server
 * finishes and saves the answer.
 *
 * Writes need `knowledgeHubWriteV1`. Progress of a write (`operation/progress`) goes only to
 * the client that submitted it, while the request is pending. A write is never resent by
 * the Gateway; a timeout leaves its outcome unknown for the client to reconcile.
 */
export class BrokerKnowledgeHub {
  #observers = new Map();
  #streams = new Map();
  #operations = new Map();

  /** A refusal for a request the Gateway must not forward, or null to continue. */
  admissionError(message, experimental, client) {
    const method = message?.method;
    if (isUnlistedKnowledgeHubMethod(method))
      return { code: -32601, message: 'Knowledge Hub method is not available through this Gateway' };
    if (!isKnowledgeHubMethod(method)) return null;
    if (experimental?.[KNOWLEDGE_HUB_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_CAPABILITY} is unsupported by this target` };
    const needsQueryRewrite = method === 'knowledgeHub/connection/refresh' ||
      (method === 'knowledgeHub/search/test' && Object.hasOwn(message.params ?? EMPTY_PARAMS, 'queryRewrite'));
    if (needsQueryRewrite && experimental?.[KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY} is unsupported by this target` };
    if (isKnowledgeHubChatMethod(method) && experimental?.[KNOWLEDGE_HUB_CHAT_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_CHAT_CAPABILITY} is unsupported by this target` };
    if (isKnowledgeHubWriteMethod(method) && experimental?.[KNOWLEDGE_HUB_WRITE_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_WRITE_CAPABILITY} is unsupported by this target` };
    if (method === 'knowledgeHub/kb/update' && Object.hasOwn(message.params ?? EMPTY_PARAMS, 'settings') &&
        experimental?.[KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY} is unsupported by this target` };
    if (STREAM_CONTROLS.has(method) && this.#streams.get(message.params?.streamId) !== client)
      return streamNotOwned();
    const operationId = message.params?.operationId;
    if (isKnowledgeHubWriteMethod(method) && typeof operationId === 'string' && OPERATION_ID.test(operationId)) {
      // Admission is the last check before forwarding: progress may arrive before the response.
      this.#operations.delete(operationId);
      this.#operations.set(operationId, client);
      while (this.#operations.size > MAX_OWNED_OPERATIONS)
        this.#operations.delete(this.#operations.keys().next().value);
    }
    return null;
  }

  /** Params retained in broker request state after forwarding; secrets keep no fields at all. */
  retainedParams(method, params) {
    return isKnowledgeHubSensitive(method) ? EMPTY_PARAMS : params;
  }

  /**
   * Bind the responding client to each connection a successful response refers to, and to
   * each stream it opened. Returns internal requests to send: a stream opened for a client
   * that already left is detached at once.
   */
  response(pending, message, attached) {
    const operationId = pending?.params?.operationId;
    if (isKnowledgeHubWriteMethod(pending?.method) && typeof operationId === 'string' &&
        this.#operations.get(operationId) === pending.client)
      this.#operations.delete(operationId);
    if (!isKnowledgeHubMethod(pending?.method) || message?.error) return [];
    const streamId = message?.result?.streamId;
    if (STREAM_OPENERS.has(pending.method) && typeof streamId === 'string' && streamId) {
      if (!attached) return [{ method: DETACH, params: { streamId } }];
      this.#streams.set(streamId, pending.client);
      while (this.#streams.size > MAX_OWNED_STREAMS)
        this.#streams.delete(this.#streams.keys().next().value);
    }
    if (pending.method === DETACH && typeof pending.params?.streamId === 'string')
      this.#streams.delete(pending.params.streamId);
    if (!attached) return [];
    for (const connectionId of knowledgeHubConnectionIds(pending.params, message?.result)) {
      const observers = this.#observers.get(connectionId) ?? new Set();
      observers.add(pending.client);
      this.#observers.delete(connectionId);
      this.#observers.set(connectionId, observers);
    }
    while (this.#observers.size > MAX_OBSERVED_CONNECTIONS)
      this.#observers.delete(this.#observers.keys().next().value);
    return [];
  }

  /** Whether the broker routes this server notification through `notificationTargets`. */
  routes(message) {
    return message?.id === undefined &&
      (message?.method === KNOWLEDGE_HUB_CONNECTION_CHANGED || message?.method === KNOWLEDGE_HUB_CHAT_EVENT ||
        message?.method === KNOWLEDGE_HUB_OPERATION_PROGRESS);
  }

  /** Attached clients that should receive the notification; anything else is dropped. */
  notificationTargets(message, clients) {
    if (message?.id !== undefined) return [];
    if (message?.method === KNOWLEDGE_HUB_OPERATION_PROGRESS) {
      const owner = this.#operations.get(message.params?.operationId);
      return owner && clients.has(owner) ? [owner] : [];
    }
    if (message?.method === KNOWLEDGE_HUB_CHAT_EVENT) {
      const streamId = message.params?.streamId;
      const owner = typeof streamId === 'string' ? this.#streams.get(streamId) : undefined;
      if (owner && TERMINAL_EVENTS.has(message.params?.event?.kind)) this.#streams.delete(streamId);
      return owner && clients.has(owner) ? [owner] : [];
    }
    if (message?.method !== KNOWLEDGE_HUB_CONNECTION_CHANGED) return [];
    const connectionId = message.params?.connectionId;
    const observers = typeof connectionId === 'string' ? this.#observers.get(connectionId) : undefined;
    if (!observers) return [];
    const targets = [...observers].filter(client => clients.has(client));
    if (message.params?.change === 'removed') this.#observers.delete(connectionId);
    return targets;
  }

  /** Forget the client; returns the `chat/detach` requests that close its streams. */
  detach(client) {
    for (const [connectionId, observers] of this.#observers) {
      observers.delete(client);
      if (!observers.size) this.#observers.delete(connectionId);
    }
    for (const [operationId, owner] of this.#operations)
      if (owner === client) this.#operations.delete(operationId);
    const requests = [];
    for (const [streamId, owner] of this.#streams) {
      if (owner !== client) continue;
      this.#streams.delete(streamId);
      requests.push({ method: DETACH, params: { streamId } });
    }
    return requests;
  }
}
