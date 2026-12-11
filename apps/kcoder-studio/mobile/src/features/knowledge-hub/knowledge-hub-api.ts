import {
  KNOWLEDGE_HUB_CAPABILITY,
  KNOWLEDGE_HUB_CHAT_CAPABILITY,
  KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY,
  isKnowledgeHubChatMethod,
  isKnowledgeHubMethod,
  isKnowledgeHubWriteMethod,
} from "../../../../shared/knowledgeHubMethods.mjs";
import { gatewayRequestTimeoutMs } from "../../../../shared/gatewayRequestDeadline.js";
import {
  knowledgeHubFailureKindOf,
  type KnowledgeHubFailure,
} from "../../../../shared/knowledgeHubLogic";
import type {
  KnowledgeHubCapabilitiesResult,
  KnowledgeHubChatAttachParams,
  KnowledgeHubChatDetachResult,
  KnowledgeHubChatMessagesParams,
  KnowledgeHubChatMessagesResult,
  KnowledgeHubChatSessionCreateParams,
  KnowledgeHubChatSessionDeleteResult,
  KnowledgeHubChatSessionListParams,
  KnowledgeHubChatSessionListResult,
  KnowledgeHubChatSessionResult,
  KnowledgeHubChatStartParams,
  KnowledgeHubChatStopResult,
  KnowledgeHubChatStreamResult,
  KnowledgeHubChunkListResult,
  KnowledgeHubCitationResolveResult,
  KnowledgeHubConnectionListResult,
  KnowledgeHubConnectionRefreshResult,
  KnowledgeHubConnectionRemoveResult,
  KnowledgeHubConnectionResult,
  KnowledgeHubDocListParams,
  KnowledgeHubDocListResult,
  KnowledgeHubDocPreviewResult,
  KnowledgeHubDocReadResult,
  KnowledgeHubDocStatusBatchResult,
  KnowledgeHubError,
  KnowledgeHubKbListParams,
  KnowledgeHubKbListResult,
  KnowledgeHubLoginParams,
  KnowledgeHubLoginResult,
  KnowledgeHubLogoutResult,
  KnowledgeHubSearchTestParams,
  KnowledgeHubSearchTestResult,
} from "../../../../shared/generated/contracts";

/** The negotiated Knowledge Hub features of the selected runtime target. */
export interface KnowledgeHubTargetFeatures {
  supported: boolean;
  chat: boolean;
  queryRewrite?: boolean;
}

export function knowledgeHubFeaturesOf(
  experimental: Readonly<Record<string, boolean>> | undefined,
): KnowledgeHubTargetFeatures {
  const supported = experimental?.[KNOWLEDGE_HUB_CAPABILITY] === true;
  return {
    supported, chat: supported && experimental?.[KNOWLEDGE_HUB_CHAT_CAPABILITY] === true,
    ...(supported && experimental?.[KNOWLEDGE_HUB_QUERY_REWRITE_CAPABILITY] === true ? { queryRewrite: true } : {}),
  };
}

/** A request refused locally; the screen explains the upgrade instead of an empty state. */
export class KnowledgeHubClientError extends Error {
  constructor(readonly kind: "unsupported" | "chatUnsupported" | "writeUnsupported" | "scopeChanged") {
    super(kind);
    this.name = "KnowledgeHubClientError";
  }
}

/** The Mobile transport: the selected target's Gateway runtime channel. */
export interface KnowledgeHubTransport {
  request<T>(method: string, params: unknown, options: { timeoutMs: number }): Promise<T>;
  features(): KnowledgeHubTargetFeatures;
  /** The owning view and target are still current. */
  isCurrent(): boolean;
}

/**
 * The client waits a little longer than the Gateway deadline, so a lost upstream receipt
 * arrives as the Gateway's structured unknown outcome rather than a local guess.
 */
export function knowledgeHubTimeoutMs(method: string): number {
  return gatewayRequestTimeoutMs(method) + 15_000;
}

/**
 * Typed, read-only `knowledgeHub/*` calls for Mobile. Writes are never sent from Mobile;
 * capability checks run before each request and every result re-checks the owner.
 */
export class MobileKnowledgeHubApi {
  constructor(private readonly transport: KnowledgeHubTransport) {}

  private async call<T>(method: string, params: object): Promise<T> {
    if (!isKnowledgeHubMethod(method) || isKnowledgeHubWriteMethod(method))
      throw new KnowledgeHubClientError("writeUnsupported");
    if (!this.transport.isCurrent()) throw new KnowledgeHubClientError("scopeChanged");
    const features = this.transport.features();
    if (!features.supported) throw new KnowledgeHubClientError("unsupported");
    if (method === "knowledgeHub/connection/refresh" && !features.queryRewrite) throw new KnowledgeHubClientError("unsupported");
    if (isKnowledgeHubChatMethod(method) && !features.chat) throw new KnowledgeHubClientError("chatUnsupported");
    const result = await this.transport.request<T>(method, params, { timeoutMs: knowledgeHubTimeoutMs(method) });
    if (!this.transport.isCurrent()) throw new KnowledgeHubClientError("scopeChanged");
    return result;
  }

  listConnections() { return this.call<KnowledgeHubConnectionListResult>("knowledgeHub/connection/list", {}); }
  refreshConnection(connectionId: string, expectedRevision: number) {
    return this.call<KnowledgeHubConnectionRefreshResult>("knowledgeHub/connection/refresh", { connectionId, expectedRevision });
  }
  login(params: KnowledgeHubLoginParams) { return this.call<KnowledgeHubLoginResult>("knowledgeHub/account/login", params); }
  logout(connectionId: string, expectedRevision: number) {
    return this.call<KnowledgeHubLogoutResult>("knowledgeHub/account/logout", { connectionId, expectedRevision });
  }
  remove(connectionId: string, expectedRevision: number) {
    return this.call<KnowledgeHubConnectionRemoveResult>("knowledgeHub/connection/remove", { connectionId, expectedRevision });
  }
  selectWorkspace(connectionId: string, workspaceId: string, expectedRevision: number) {
    return this.call<KnowledgeHubConnectionResult>("knowledgeHub/workspace/select", { connectionId, workspaceId, expectedRevision });
  }
  capabilities(connectionId: string, kbId?: string) {
    return this.call<KnowledgeHubCapabilitiesResult>("knowledgeHub/capabilities/read", kbId ? { connectionId, kbId } : { connectionId });
  }
  listKbs(params: KnowledgeHubKbListParams) { return this.call<KnowledgeHubKbListResult>("knowledgeHub/kb/list", params); }
  listDocs(params: KnowledgeHubDocListParams) { return this.call<KnowledgeHubDocListResult>("knowledgeHub/doc/list", params); }
  readDoc(connectionId: string, docId: string) { return this.call<KnowledgeHubDocReadResult>("knowledgeHub/doc/read", { connectionId, docId }); }
  statusBatch(connectionId: string, docIds: string[]) {
    return this.call<KnowledgeHubDocStatusBatchResult>("knowledgeHub/doc/statusBatch", { connectionId, docIds });
  }
  preview(connectionId: string, docId: string) { return this.call<KnowledgeHubDocPreviewResult>("knowledgeHub/doc/preview", { connectionId, docId }); }
  listChunks(params: { connectionId: string; docId: string; cursor?: string; pageSize?: number }) {
    return this.call<KnowledgeHubChunkListResult>("knowledgeHub/chunk/list", params);
  }
  searchTest(params: KnowledgeHubSearchTestParams) { return this.call<KnowledgeHubSearchTestResult>("knowledgeHub/search/test", params); }
  resolveCitation(handle: string) { return this.call<KnowledgeHubCitationResolveResult>("knowledgeHub/citation/resolve", { handle }); }
  listSessions(params: KnowledgeHubChatSessionListParams) { return this.call<KnowledgeHubChatSessionListResult>("knowledgeHub/session/list", params); }
  createSession(params: KnowledgeHubChatSessionCreateParams) { return this.call<KnowledgeHubChatSessionResult>("knowledgeHub/session/create", params); }
  deleteSession(connectionId: string, sessionId: string) {
    return this.call<KnowledgeHubChatSessionDeleteResult>("knowledgeHub/session/delete", { connectionId, sessionId });
  }
  messages(params: KnowledgeHubChatMessagesParams) { return this.call<KnowledgeHubChatMessagesResult>("knowledgeHub/session/messages", params); }
  /** Not read-only: after a lost response the run may exist; reconcile by attaching. */
  start(params: KnowledgeHubChatStartParams) { return this.call<KnowledgeHubChatStreamResult>("knowledgeHub/chat/start", params); }
  attach(params: KnowledgeHubChatAttachParams) { return this.call<KnowledgeHubChatStreamResult>("knowledgeHub/chat/attach", params); }
  /** Stops the run on the server; only for an explicit user action. */
  stop(streamId: string) { return this.call<KnowledgeHubChatStopResult>("knowledgeHub/chat/stop", { streamId }); }
  /** Closes the stream without stopping the run. */
  detach(streamId: string) { return this.call<KnowledgeHubChatDetachResult>("knowledgeHub/chat/detach", { streamId }); }
}

/** Login parameters for a new connection or a password-only sign-in of an existing one. */
export function knowledgeHubLoginParams(
  form: { address: string; username: string; password: string },
  relogin: { connectionId: string; baseUrl: string; login: string } | null,
  normalize: (address: string) => string,
): KnowledgeHubLoginParams {
  return relogin
    ? { baseUrl: relogin.baseUrl, username: relogin.login, password: form.password, connectionId: relogin.connectionId }
    : { baseUrl: normalize(form.address), username: form.username.trim(), password: form.password };
}

/** Map a Mobile request failure to one user-facing class; transport text never names params. */
export function classifyMobileKnowledgeHubFailure(cause: unknown): KnowledgeHubFailure {
  const message = (cause instanceof Error ? cause.message : String(cause)).slice(0, 2000);
  if (cause instanceof KnowledgeHubClientError) return { kind: cause.kind, error: null, message };
  const value = (cause ?? {}) as {
    code?: unknown; reason?: unknown; delivery?: unknown; knowledgeHubError?: KnowledgeHubError;
  };
  // The settings target (runtime target, profile or authorization) changed while in flight.
  if (value.code === "SETTINGS_TARGET_CHANGED" || value.code === "SETTINGS_TARGET_UNAVAILABLE")
    return { kind: "scopeChanged", error: null, message };
  const error = value.knowledgeHubError;
  if (error && typeof error.code === "string")
    return { kind: knowledgeHubFailureKindOf(error), error, message: error.message || message };
  if (value.code === -32601) return { kind: "unsupported", error: null, message };
  // Dispatched without a receipt (timeout, Gateway expiry or a dropped connection).
  if (value.reason === "transport" && value.delivery === "unknown") return { kind: "timeout", error: null, message };
  return { kind: "unknown", error: null, message };
}
