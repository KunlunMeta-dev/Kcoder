import {
  KNOWLEDGE_HUB_CAPABILITY, KNOWLEDGE_HUB_CHAT_CAPABILITY, KNOWLEDGE_HUB_CHAT_EVENT,
  KNOWLEDGE_HUB_CONNECTION_CHANGED, KNOWLEDGE_HUB_ERROR_CODE, KNOWLEDGE_HUB_OPERATION_PROGRESS,
  KNOWLEDGE_HUB_KB_SETTINGS_CAPABILITY,
  KNOWLEDGE_HUB_CONSOLE_CAPABILITY, KNOWLEDGE_HUB_CONSOLE_READ, KNOWLEDGE_HUB_CONSOLE_WRITE,
  KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY, KNOWLEDGE_HUB_WRITE_CAPABILITY, isKnowledgeHubChatMethod, isKnowledgeHubMethod,
  isKnowledgeHubMobileMethod, isKnowledgeHubSensitive, isKnowledgeHubWriteMethod,
  knowledgeHubConnectionIds,
} from '../shared/knowledgeHubMethods.mjs';

const MAX_OBSERVED_CONNECTIONS = 256;
const MAX_OWNED_STREAMS = 256;
const MAX_OWNED_OPERATIONS = 256;
const MAX_OWNED_DOWNLOADS = 256;
const DOWNLOAD_IDLE_MS = 60_000;
const MAX_DOWNLOAD_PART = 512 * 1024;
const MAX_DOWNLOAD_SIZE = 512 * 1024 * 1024;
const OPERATION_ID = /^[A-Za-z0-9-]{8,64}$/;
const DOWNLOAD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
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

function downloadNotOwned() {
  const message = 'This download is not open in this client';
  return { code: KNOWLEDGE_HUB_ERROR_CODE, message, data: { knowledgeHubError: { code: 'notFound', message, retryable: false } } };
}

function downloadRequest(message) {
  const params = message?.params;
  if (message?.method !== KNOWLEDGE_HUB_CONSOLE_READ || params?.action !== 'download') return null;
  const { connectionId, workspaceId, expectedRevision, input } = params;
  const { docId, downloadId, offset } = input ?? EMPTY_PARAMS;
  const boundedId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  if (![connectionId, workspaceId, docId].every(boundedId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_DOWNLOAD_SIZE ||
      (downloadId === undefined ? offset !== 0 : typeof downloadId !== 'string' || !DOWNLOAD_ID.test(downloadId))) return null;
  return { connectionId, workspaceId, revision: expectedRevision, docId, downloadId, offset };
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
 * The native host rechecks document access for each download part. On a shared
 * broker the Gateway additionally binds continuations to the initiating socket.
 *
 * Writes need `knowledgeHubWriteV1`. Progress of a write (`operation/progress`) goes only to
 * the client that submitted it, while the request is pending. A write is never resent by
 * the Gateway; a timeout leaves its outcome unknown for the client to reconcile.
 */
export class BrokerKnowledgeHub {
  #observers = new Map();
  #streams = new Map();
  #operations = new Map();
  #downloads = new Map();

  /** A refusal for a request the Gateway must not forward, or null to continue. */
  admissionError(message, experimental, client) {
    const method = message?.method;
    if (!isKnowledgeHubMethod(method)) return typeof method === 'string' && method.startsWith('knowledgeHub/')
      ? { code: -32601, message: 'Knowledge Hub method is not available through this Gateway' } : null;
    if (message.id === undefined || message.id === null)
      return { code: -32600, message: 'Knowledge Hub requires a JSON-RPC request' };
    if (experimental?.[KNOWLEDGE_HUB_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_CAPABILITY} is unsupported by this target` };
    if (client?.knowledgeHubMobile && !isKnowledgeHubMobileMethod(method))
      return { code: -32601, message: 'Knowledge Hub method is not available on Mobile' };
    if ((method === KNOWLEDGE_HUB_CONSOLE_READ || method === KNOWLEDGE_HUB_CONSOLE_WRITE ||
      (method === 'knowledgeHub/chat/start' && Object.hasOwn(message.params ?? EMPTY_PARAMS, 'retryMessageId')) ||
      (method === 'knowledgeHub/kb/create' && ['embeddingModelId', 'chatModelId', 'rerankModelId']
        .some(key => Object.hasOwn(message.params ?? EMPTY_PARAMS, key))) ||
      (['knowledgeHub/kb/create','knowledgeHub/kb/update'].includes(method) && Object.hasOwn(message.params ?? EMPTY_PARAMS, 'workspaceReadable'))) &&
      experimental?.[KNOWLEDGE_HUB_CONSOLE_CAPABILITY] !== true)
      return { code: -32601, message: `${KNOWLEDGE_HUB_CONSOLE_CAPABILITY} is unsupported by this target` };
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
    if (method === KNOWLEDGE_HUB_CONSOLE_READ && message.params?.action === 'download') {
      const download = downloadRequest(message);
      if (!download) return { code: -32602, message: 'Invalid Knowledge Hub download request' };
      this.#pruneDownloads();
      if (download.downloadId) {
        const owned = this.#downloads.get(download.downloadId);
        if (!owned || owned.client !== client || owned.connectionId !== download.connectionId ||
            owned.workspaceId !== download.workspaceId || owned.revision !== download.revision ||
            owned.docId !== download.docId || owned.offset !== download.offset) return downloadNotOwned();
      }
    }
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

  /** Claim only after admission and a pending-request budget slot. Never retain file bytes. */
  claimDownload(message) {
    const request = downloadRequest(message);
    if (!request?.downloadId) return request;
    const previous = this.#downloads.get(request.downloadId);
    this.#downloads.delete(request.downloadId);
    return { ...request, total: previous?.total };
  }

  #pruneDownloads(now = Date.now()) {
    for (const [id, entry] of this.#downloads)
      if (entry.expiresAt <= now) this.#downloads.delete(id);
  }

  #observeDownload(request, result, client) {
    const part = result?.data;
    if (result?.connectionId !== request.connectionId || result?.workspaceId !== request.workspaceId ||
        result?.connectionRevision !== request.revision || part?.offset !== request.offset ||
        typeof part.downloadId !== 'string' || !DOWNLOAD_ID.test(part.downloadId) ||
        (request.downloadId && request.downloadId !== part.downloadId) ||
        typeof part.base64 !== 'string' || part.base64.length > Math.ceil(MAX_DOWNLOAD_PART / 3) * 4 ||
        !Number.isSafeInteger(part.total) || part.total > MAX_DOWNLOAD_SIZE ||
        (request.total !== undefined && part.total !== request.total)) return;
    const length = Buffer.byteLength(part.base64, 'base64');
    const offset = request.offset + length;
    if (!length || length > MAX_DOWNLOAD_PART || offset >= part.total || this.#downloads.has(part.downloadId)) return;
    this.#pruneDownloads();
    if (this.#downloads.size >= MAX_OWNED_DOWNLOADS)
      this.#downloads.delete(this.#downloads.keys().next().value);
    this.#downloads.set(part.downloadId, { ...request, offset, total: part.total, client, expiresAt: Date.now() + DOWNLOAD_IDLE_MS });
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
    if (pending.knowledgeHubDownload) this.#observeDownload(pending.knowledgeHubDownload, message.result, pending.client);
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
    for (const [id, download] of this.#downloads) {
      if (download.connectionId === connectionId && (message.params?.change === 'removed' ||
          message.params?.connection?.revision > download.revision)) this.#downloads.delete(id);
    }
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
    for (const [downloadId, entry] of this.#downloads)
      if (entry.client === client) this.#downloads.delete(downloadId);
    const requests = [];
    for (const [streamId, owner] of this.#streams) {
      if (owner !== client) continue;
      this.#streams.delete(streamId);
      requests.push({ method: DETACH, params: { streamId } });
    }
    return requests;
  }

  clear() {
    this.#observers.clear();
    this.#streams.clear();
    this.#operations.clear();
    this.#downloads.clear();
  }
}
