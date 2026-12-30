import { parseRetentionAdmission, RETENTION_CAPABILITY, type RetentionUploadAdmissionV1 } from "@/protocol/attachment-retention";
import { ensureGatewayAuthorization } from "./http";
import { ThreadRuntimeHandoffClient, THREAD_RUNTIME_HANDOFF_CAPABILITY } from '../../../shared/threadRuntimeHandoff.mjs';
import { isGatewayUnknownOutcome } from "../../../shared/gatewayRequestDeadline.js";
import { hasInvalidTaskNotificationEnvelope } from "../../../shared/turnNotificationIdentity";
import { createGatewayRpcQuery, WORKSPACE_RUNTIME_OBSERVATION_DEFERRED_CLOSE_CODE } from "../../../shared/gatewayRpcQuery.js";
import { gatewayConnectionBudget } from '../../../shared/gatewayConnectionBudget';
import { SESSION_ADDRESS_EXPECTATION_CAPABILITY, SESSION_ADDRESS_EXPECTATION_FIELD, sessionAddressExpectation } from '../../../shared/sessionAddressExpectation.mjs';
import { sessionAddressKey, type SessionAddress } from '../../../shared/peerAgentMessage';
import { AGENT_MESSAGE_METHODS } from '../../../shared/agentMessageMethods.mjs';
import { agentMessageDiagnosticData } from '../../../shared/agentMessageReadDiagnostic.mjs';
import { THREAD_OWNERSHIP_ERRORS_CAPABILITY, threadOwnershipErrorData } from '../../../shared/threadOwnership.mjs';
import { Platform } from "react-native";
import { KNOWLEDGE_HUB_ERROR_CODE } from '../../../shared/knowledgeHubMethods.mjs';
import { knowledgeHubErrorFromData } from '../../../shared/knowledgeHubLogic';
import type { KnowledgeHubError } from '../../../shared/generated/contracts';
import { CHANNEL_INVENTORY_CHANGED } from '../../../shared/channelInventoryEvents.js';
import { RUNTIME_ACTIVITY_CHANGED } from '../../../shared/runtimeActivityEvents.js';
import { notifyRuntimeActivity } from './runtime-activity-events';
import { mobileChannelObserverId, notifyChannelBindings } from './channel-binding-events';
import { t } from "@/i18n";
import { getMobileClientVersion } from "@/runtime/mobile-client-version";
import type { GatewayProfile, KCoderServer } from "./types";
import { invalidateGatewayRoute, resolveGatewayRoute } from "./connection-routes";
import {
  createPeerSocket,
  isPeerTransportAlive,
  isPeerTransportUrl,
} from "./peer-transport";

export type JsonRecord = Record<string, unknown>;

export interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: JsonRecord;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

type MessageListener = (message: RpcMessage) => void;

export interface GatewayConnectOptions {
  signal?: AbortSignal;
  priority?: "foreground" | "background";
  observeRuntimeActivity?: boolean;
  runtimeMode?: "observe";
}

interface PendingRequest {
  method: string;
  threadId?: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface InitializeResult {
  attachmentUploadAdmission?: unknown;
  protocolVersion?: string;
  sessionId?: string;
  capabilities?: GatewayServerCapabilities;
}

const KCODER_APP_SERVER_PROTOCOL_VERSION = "2026-07-27";

export interface GatewayServerCapabilities {
  readonly approvals?: boolean;
  readonly questions?: boolean;
  readonly threadResume?: boolean;
  readonly experimental?: Readonly<Record<string, boolean>>;
}

type NativeWebSocketConstructor = new (
  url: string,
  protocols?: string | string[] | null,
  options?: { headers?: Record<string, string> },
) => WebSocket;

export function buildGatewayRpcUrl(
  profile: GatewayProfile,
  server: KCoderServer,
  workspacePath?: string,
  channel: "runtime" | "browser" = "runtime",
  transportBaseUrl = profile.baseUrl,
  observeRuntimeActivity = false,
  runtimeMode?: GatewayConnectOptions["runtimeMode"],
): string {
  const url = new URL(transportBaseUrl);
  if (!isPeerTransportUrl(transportBaseUrl)) url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/rpc`;
  url.search = createGatewayRpcQuery({
    token: profile.rpcToken,
    server: server.id,
    channel,
    channelObserver: channel === 'runtime' ? mobileChannelObserverId : undefined,
    workspace: workspacePath || undefined,
    runtimeObserver: channel === 'runtime' ? observeRuntimeActivity ? mobileChannelObserverId : 'none' : undefined,
    runtimeMode: channel === 'runtime' && server.runtimeObservationModeV1 === true ? runtimeMode : undefined,
  }).toString();
  return url.toString();
}

export class MobileRpcError extends Error {
  readonly data?: { reason: string };
  readonly threadOwnership?: ReturnType<typeof threadOwnershipErrorData>;
  /** Structured `knowledgeHub/*` failure from the target, when it reported one. */
  knowledgeHubError?: KnowledgeHubError;
  constructor(
    message: string,
    readonly code = -1,
    readonly reason: "transport" | "remote" | "protocol" | "observation-deferred" = "transport",
    readonly delivery: "not-sent" | "unknown" = "unknown",
    data?: unknown,
    ownership?: unknown,
  ) {
    super(message); this.name = 'MobileRpcError';
    if (data !== undefined) this.data = agentMessageDiagnosticData({ data });
    if (ownership !== undefined && ownership !== null && typeof ownership === 'object') {
      const threadId = (ownership as { threadId?: unknown }).threadId;
      if (typeof threadId === 'string') this.threadOwnership = threadOwnershipErrorData(ownership, threadId);
    }
  }
}

export function isRuntimeObservationDeferred(error: unknown): error is MobileRpcError {
  return error instanceof MobileRpcError && error.reason === 'observation-deferred' &&
    error.code === WORKSPACE_RUNTIME_OBSERVATION_DEFERRED_CLOSE_CODE;
}

export function retainedConnectionOwner(profile: GatewayProfile, server: KCoderServer, workspacePath: string | undefined, channel: "runtime" | "browser"): string {
  return JSON.stringify([profile.id, profile.baseUrl, profile.authorizationGeneration ?? `legacy:${profile.id}`, profile.deviceId,
    server.id, server.runtime, server.transport, [server.workspacePath === undefined ? "absent" : "value", server.workspacePath ?? ""],
    server.host, server.user, server.port, server.command, server.profile, server.settingsFile, server.accountIdentity?.principalId, server.accountIdentity?.username, server.accountIdentity?.role,
    server.chromiumBin, server.chromiumNoSandbox, server.acceptNewHostKey,
    [workspacePath === undefined ? "absent" : "value", workspacePath ?? ""], channel]);
}

export class GatewayRpcClient {
  private socket: WebSocket | null = null;
  private selectedTransportUrl: string | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<MessageListener>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;
  private observationDeferred?: MobileRpcError;
  private cancelOpening: (() => void) | null = null;
  private experimentalCapabilities: Record<string, boolean> = {};
  private threadResumeCapability = false;
  private appServerId: string | null = null;
  private serverCapabilities: GatewayServerCapabilities | undefined;
  private attachmentAdmission: RetentionUploadAdmissionV1 | undefined;
  private readonly retainedOwner: string;
  private readonly expectedSessionAddresses = new Map<string, SessionAddress>();
  private historyReadOnlyThread: string | undefined;

  private constructor(
    private readonly profile: GatewayProfile,
    private readonly server: KCoderServer,
    private readonly workspacePath?: string,
    private readonly channel: "runtime" | "browser" = "runtime",
    private readonly observeRuntimeActivity = false,
    private readonly runtimeMode?: GatewayConnectOptions["runtimeMode"],
  ) { this.retainedOwner = retainedConnectionOwner(profile, server, workspacePath, channel); }

  /** Exact local connection owner; no credential or private server scope is exposed. */
  matchesRetainedAttachmentOwner(profile: GatewayProfile, server: KCoderServer, workspacePath?: string): boolean {
    return !this.closed && this.socket?.readyState === 1 && this.channel === "runtime" &&
      this.retainedOwner === retainedConnectionOwner(profile, server, workspacePath, "runtime");
  }

  /** Generic current runtime owner for finite native controls. */
  matchesRuntimeOwner(profile: GatewayProfile, server: KCoderServer, workspacePath: string): boolean {
    return this.historyReadOnlyThread === undefined && this.matchesRetainedAttachmentOwner(profile, server, workspacePath);
  }

  static connect(profile: GatewayProfile, server: KCoderServer, workspacePath?: string,
    channel: 'runtime' | 'browser' = 'runtime', options: GatewayConnectOptions = {}): Promise<GatewayRpcClient> {
    return gatewayConnectionBudget.run(async () => {
      await ensureGatewayAuthorization(profile);
      return GatewayRpcClient.connectAdmitted(profile, server, workspacePath, channel, options);
    }, options.signal, options.priority);
  }

  private static async connectAdmitted(
    profile: GatewayProfile,
    server: KCoderServer,
    workspacePath?: string,
    channel: "runtime" | "browser" = "runtime",
    { signal, observeRuntimeActivity, runtimeMode }: GatewayConnectOptions = {},
  ): Promise<GatewayRpcClient> {
    const mode = channel === 'runtime' && server.runtimeObservationModeV1 === true ? runtimeMode : undefined;
    const client = new GatewayRpcClient(profile, server, workspacePath, channel, observeRuntimeActivity, mode);
    const cancel = () => client.close();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) throw new Error("Gateway connection cancelled");
      await client.open(signal);
      const initialized = await client.request<InitializeResult>("initialize", {
        protocolVersion: KCODER_APP_SERVER_PROTOCOL_VERSION,
        clientInfo: { name: "kcoder-studio-mobile", version: getMobileClientVersion().value ?? "unknown" },
        capabilities: { experimental: { [THREAD_OWNERSHIP_ERRORS_CAPABILITY]: true, [SESSION_ADDRESS_EXPECTATION_CAPABILITY]: true, continuousWorkReadV1: true, teamWorkReadV1: true, teamArtifactReadV1: true, teamWorkReviewV1: true, teamDeviceReviewV1: true, crossSessionDiscoveryV1: true, crossSessionMessagesV1: true, crossSessionMessageReceiptsV1: true, crossSessionMessageRepliesV1: true, crossSessionMessageFinalResponseV1: true, peerAgentMessagesV1: true, agentExactControlV1: true, agentExactContinuationV1: true, agentInterruptAndSendV1: true, webSearchStatusV1: true, webSearchProbeV1: true, gatewaySharedThreadsV1: true, integrationScopeV1: true, officeSettingsV1: true, officeWorkspaceV1: true, agentDefinitionManagementV1: true, agentDefinitionsV1: true, agentTurnConfigurationV1: true, remoteOperationControlV1: true, threadTranscriptSnapshotV1: true, threadTranscriptObservationV1: true, threadRunSummaryV1: true, threadPresenceReadV1: true, [THREAD_RUNTIME_HANDOFF_CAPABILITY]: true, workspaceBinaryRevisionV1: true, workspaceOperationReceiptsV1: true, workspaceOperationReceiptsV2: true, interactionBindingV1: true, interactionStatusReadV1: true, migrationHistoryWorkerStateClientV1: true, migrationHistorySourceTitleV1: true, asyncUserQuestionsV1: true, threadResidencyV1: true, [RETENTION_CAPABILITY]: true } },
      });
      if (initialized.protocolVersion !== KCODER_APP_SERVER_PROTOCOL_VERSION) {
        throw new Error(`KCoder app-server 协议不兼容：${initialized.protocolVersion ?? "unknown"}`);
      }
      client.appServerId = typeof initialized.sessionId === "string" && initialized.sessionId.length > 0
        ? `server-${initialized.sessionId}`
        : null;
      client.experimentalCapabilities = { ...(initialized.capabilities?.experimental ?? {}) };
      client.threadResumeCapability = initialized.capabilities?.threadResume === true;
      client.serverCapabilities = initialized.capabilities
        ? {
            ...initialized.capabilities,
            ...(initialized.capabilities.experimental
              ? { experimental: { ...initialized.capabilities.experimental } }
              : {}),
          }
        : undefined;
      if (client.supportsExperimental(RETENTION_CAPABILITY)) {
        try { client.attachmentAdmission = parseRetentionAdmission(initialized.attachmentUploadAdmission); }
        catch { /* Malformed optional admission never permits a retained upload. */ }
      }
      client.send({ jsonrpc: "2.0", method: "initialized" });
      return client;
    } catch (error) {
      client.close();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  supportsThreadResume(): boolean {
    return this.threadResumeCapability;
  }

  /** App-server identity from initialize; distinct from the Gateway target ID. */
  getAppServerId(): string | null {
    return this.appServerId;
  }

  supportsExperimental(capability: string): boolean {
    return this.experimentalCapabilities[capability] === true;
  }

  /** A sticky refusal to execute. Normal authenticated reads still authorize every RPC. */
  restrictToHistoryReads(threadId: string): void {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId) || this.historyReadOnlyThread !== undefined && this.historyReadOnlyThread !== threadId)
      throw new MobileRpcError(t('task.history_read_only'), -1, 'protocol', 'not-sent');
    this.historyReadOnlyThread = threadId;
  }

  /** A local address constraint grants no access and survives for this client only. */
  expectSessionAddress(address: SessionAddress): void {
    if (this.closed || !this.supportsExperimental(SESSION_ADDRESS_EXPECTATION_CAPABILITY))
      throw new MobileRpcError(t('peer_messages.address_binding_unavailable'), -1, 'protocol', 'not-sent');
    const expected = sessionAddressExpectation(address, address?.threadId);
    const previous = this.expectedSessionAddresses.get(expected.threadId);
    if (previous && sessionAddressKey(previous) !== sessionAddressKey(expected))
      throw new MobileRpcError(t('peer_messages.address_binding_conflict'), -1, 'protocol', 'not-sent');
    this.expectedSessionAddresses.set(expected.threadId, expected);
  }

  runtimeHandoff(): ThreadRuntimeHandoffClient {
    return new ThreadRuntimeHandoffClient({
      request: (method, params) => this.request(method, params),
      supported: () => !this.closed && this.socket?.readyState === 1
        && this.historyReadOnlyThread === undefined
        && this.retainedOwner === retainedConnectionOwner(this.profile,this.server,this.workspacePath,this.channel)
        && this.supportsExperimental(THREAD_RUNTIME_HANDOFF_CAPABILITY),
      ownerStamp: () => this.socket,
    });
  }

  isTransportOpen(): boolean {
    return !this.closed && this.socket?.readyState === WebSocket.OPEN;
  }

  /** A read-only snapshot of the app-server initialize capabilities; credentials and owner data are excluded. */
  getCapabilities(): GatewayServerCapabilities | undefined {
    if (!this.serverCapabilities) return undefined;
    const snapshot = {
      ...this.serverCapabilities,
      ...(this.serverCapabilities.experimental
        ? { experimental: Object.freeze({ ...this.serverCapabilities.experimental }) }
        : {}),
    };
    return Object.freeze(snapshot);
  }

  getAttachmentUploadAdmission(): RetentionUploadAdmissionV1 | undefined {
    if (this.historyReadOnlyThread !== undefined || this.closed || this.socket?.readyState !== 1 || !this.supportsExperimental(RETENTION_CAPABILITY)) return undefined;
    return this.attachmentAdmission ? { ...this.attachmentAdmission } : undefined;
  }

  subscribe(listener: MessageListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Subscribe to an unexpected transport close. Owner-initiated close stays silent. */
  subscribeClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  request<T = unknown>(method: string, params: JsonRecord = {}, timeoutMs = 30_000): Promise<T> {
    if (this.historyReadOnlyThread !== undefined && (!['thread/read', 'thread/read/indexed', 'thread/presence/read'].includes(method)
      || params.threadId !== this.historyReadOnlyThread || params.sourceThreadId !== undefined))
      return Promise.reject(new MobileRpcError(t('task.history_read_only'), -1, 'protocol', 'not-sent'));
    const selectors = [params.threadId, params.sourceThreadId].filter((value): value is string => typeof value === 'string');
    const expected = selectors.map(threadId => this.expectedSessionAddresses.get(threadId)).find(Boolean);
    if (expected) {
      if (!this.supportsExperimental(SESSION_ADDRESS_EXPECTATION_CAPABILITY))
        return Promise.reject(new MobileRpcError(t('peer_messages.address_binding_unavailable'), -1, 'protocol', 'not-sent'));
      if (selectors.some(threadId => threadId !== expected.threadId))
        return Promise.reject(new MobileRpcError(t('peer_messages.address_binding_conflict'), -1, 'protocol', 'not-sent'));
      try {
        if (Object.hasOwn(params, SESSION_ADDRESS_EXPECTATION_FIELD) &&
            sessionAddressKey(sessionAddressExpectation(params[SESSION_ADDRESS_EXPECTATION_FIELD], expected.threadId)) !== sessionAddressKey(expected))
          throw new Error('SESSION_ADDRESS_EXPECTATION_CONFLICT');
      } catch {
        return Promise.reject(new MobileRpcError(t('peer_messages.address_binding_conflict'), -1, 'protocol', 'not-sent'));
      }
      params = { ...params, [SESSION_ADDRESS_EXPECTATION_FIELD]: { ...expected } };
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MobileRpcError(`RPC ${method} 等待 ${timeoutMs}ms 后超时`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        ...(typeof params.threadId === "string" ? { threadId: params.threadId } : {}),
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  respond(id: number | string, result: unknown): void {
    if (this.historyReadOnlyThread !== undefined) throw new MobileRpcError(t('task.history_read_only'), -1, 'protocol', 'not-sent');
    this.send({ jsonrpc: "2.0", id, result });
  }

  respondError(id: number | string, code: number, message: string, data?: JsonRecord): void {
    if (this.historyReadOnlyThread !== undefined) throw new MobileRpcError(t('task.history_read_only'), -1, 'protocol', 'not-sent');
    this.send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  close(): void {
    if (this.closed && !this.socket) return;
    this.closed = true;
    this.closeListeners.clear();
    this.serverCapabilities = undefined;
    this.attachmentAdmission = undefined;
    this.expectedSessionAddresses.clear();
    let closeError: unknown;
    let closeFailed = false;
    try {
      const socket = this.socket, cancelOpening = this.cancelOpening;
      if (cancelOpening) cancelOpening(); else socket?.close();
      this.socket = null;
    }
    catch (error) { closeFailed = true; closeError = error; }
    const error = new MobileRpcError("RPC 连接已关闭");
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(error);
      this.pending.delete(id);
    }
    if (closeFailed) throw closeError;
  }

  /** Finish a finite resource owner's close handshake before another client reclaims it. */
  async closeAndWait(timeoutMs = 10_000): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState === 3) { this.close(); return; }
    await new Promise<void>((resolve, reject) => {
      const previous = socket.onclose;
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        if (socket.onclose === closed) socket.onclose = previous;
        if (error) reject(error); else resolve();
      };
      const closed: typeof socket.onclose = event => {
        try { previous?.call(socket, event); } finally { finish(); }
      };
      const timer = setTimeout(() => finish(new MobileRpcError("RPC connection close is unconfirmed")), timeoutMs);
      socket.onclose = closed;
      try { this.close(); } catch (error) { finish(error); }
    });
  }

  private async open(signal?: AbortSignal): Promise<void> {
    const selectedUrl = await resolveGatewayRoute(this.profile, { signal });
    if (signal?.aborted) throw new Error("Gateway connection cancelled");
    if (this.closed || this.retainedOwner !== retainedConnectionOwner(this.profile, this.server, this.workspacePath, this.channel))
      throw new Error("Gateway connection scope changed before connect");
    this.selectedTransportUrl = selectedUrl;
    const url = buildGatewayRpcUrl(this.profile, this.server, this.workspacePath, this.channel, selectedUrl, this.observeRuntimeActivity, this.runtimeMode);
    const Socket = WebSocket as unknown as NativeWebSocketConstructor;
    const protocols = Platform.OS === "web"
      ? ["kcoder-studio", `kcoder-session.${this.profile.accessToken}`]
      : undefined;
    const headers = Platform.OS === "web"
      ? undefined
      : { Authorization: `Bearer ${this.profile.accessToken}` };
    let socket: WebSocket;
    try {
      socket = isPeerTransportUrl(selectedUrl)
        ? createPeerSocket(url, protocols, headers) as unknown as WebSocket
        : Platform.OS === "web"
          ? new Socket(url, protocols)
          : new Socket(url, null, { headers: headers! });
    } catch (error) {
      if (!isPeerTransportUrl(selectedUrl) || !isPeerTransportAlive(selectedUrl))
        invalidateGatewayRoute(this.profile, selectedUrl);
      this.selectedTransportUrl = undefined;
      throw error;
    }
    this.socket = socket;
    try {
      await new Promise<void>((resolve, reject) => {
        let opened = false;
        const clearOpening = () => { this.cancelOpening = null; clearTimeout(timer); };
        const timer = setTimeout(() => {
          this.cancelOpening = null;
          socket.close();
          reject(new Error("连接 KCoder app-server 超时"));
        }, 12_000);
        this.cancelOpening = () => {
          this.cancelOpening = null;
          reject(new Error("Gateway connection cancelled"));
          if (Platform.OS === "web" && !isPeerTransportUrl(selectedUrl) && socket.readyState === 0) {
            // Browsers warn when close() aborts an HTTP Upgrade. Release the RPC
            // owner immediately, then close on open/error within the original budget.
            socket.onmessage = null;
            socket.onopen = () => { clearOpening(); socket.onopen = null; socket.close(); };
            socket.onerror = () => { clearOpening(); };
            socket.onclose = () => { clearOpening(); };
          } else { clearOpening(); socket.close(); }
        };
        socket.onopen = () => {
          opened = true;
          clearOpening();
          resolve();
        };
        socket.onerror = () => {
          clearOpening();
          reject(new Error("无法连接 KCoder app-server"));
        };
        socket.onclose = (event) => {
          clearOpening();
          if (this.channel === 'runtime' && this.runtimeMode === 'observe' &&
              event?.code === WORKSPACE_RUNTIME_OBSERVATION_DEFERRED_CLOSE_CODE) {
            this.observationDeferred = new MobileRpcError(t('home.runtime_connection_deferred'), event.code, 'observation-deferred', 'not-sent');
          }
          if (!opened) reject(this.observationDeferred ?? new Error("无法连接 KCoder app-server"));
          this.handleClose();
        };
        socket.onmessage = (event) => {
          // A queued callback can arrive before close reaches the RPC client.
          if (!this.closed && this.socket === socket && socket.readyState === WebSocket.OPEN)
            this.handleMessage(String(event.data));
        };
      });
    } catch (error) {
      if (!this.closed && !signal?.aborted && (!isPeerTransportUrl(selectedUrl) || !isPeerTransportAlive(selectedUrl)))
        invalidateGatewayRoute(this.profile, selectedUrl);
      this.selectedTransportUrl = undefined;
      throw error;
    }
  }

  private send(message: RpcMessage): void {
    if (this.closed) throw this.observationDeferred ?? new MobileRpcError("RPC 连接已关闭", -1, "transport", "not-sent");
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new MobileRpcError(
        "RPC 连接尚未就绪",
        -1,
        "transport",
        "not-sent",
      );
    }
    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      throw new MobileRpcError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private handleMessage(raw: string): void {
    let message: RpcMessage;
    try {
      message = JSON.parse(raw) as RpcMessage;
    } catch {
      return;
    }
    // Valid JSON can still be a non-object frame; it owns no RPC identity.
    if (message === null || typeof message !== "object" || Array.isArray(message)) return;
    const hasResult = Object.hasOwn(message, "result");
    const hasError = Object.hasOwn(message, "error");
    if (hasInvalidTaskNotificationEnvelope(message)) return;
    // Server requests can reuse client IDs. Outcome fields identify a response
    // envelope, so a hybrid cannot reach interaction subscribers.
    if (hasResult || hasError || (typeof message.id === "number" && !message.method)) {
      if (typeof message.id !== "number") return;
      const request = this.pending.get(message.id);
      if (request) {
        this.pending.delete(message.id);
        clearTimeout(request.timer);
        // An invalid explicit version cannot certify a mutation or rejection.
        // Keep legacy omission compatible; callers reconcile unknown outcomes.
        if (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") {
          request.reject(new MobileRpcError("Invalid JSON-RPC response version", -1, "protocol"));
        } else if (message.method !== undefined ||
            // Match Gateway receipt validation on direct and legacy transports.
            (request.method.startsWith("asyncQuestion/") && Object.hasOwn(message, "params")) ||
            hasResult === hasError ||
            (hasError && (!message.error || typeof message.error !== "object" ||
              Array.isArray(message.error) || !Number.isSafeInteger(message.error.code) ||
              typeof message.error.message !== "string"))) {
          request.reject(new MobileRpcError("Invalid JSON-RPC response outcome", -1, "protocol"));
        } else if (message.error) {
          const shared = message.error.data as { gatewaySharedThreadsV1?: { kind?: string } } | undefined;
          const sharedKind = shared?.gatewaySharedThreadsV1?.kind;
          const messageText = sharedKind === 'turn_busy' ? t('task.shared_turn_busy')
            : sharedKind === 'channel_turn_owned' ? t('task.channel_turn_owned')
              : message.error.message || "RPC 请求失败";
          const unknownOutcome = isGatewayUnknownOutcome(message.error, request.method);
          const rejection = new MobileRpcError(messageText, unknownOutcome ? -1 : message.error.code ?? -1, unknownOutcome ? "transport" : "remote", 'unknown',
            request.method === AGENT_MESSAGE_METHODS.targets || request.method === AGENT_MESSAGE_METHODS.policyRead ? message.error.data : undefined,
            request.method === 'thread/resume' && typeof request.threadId === 'string'
              ? threadOwnershipErrorData(message.error.data, request.threadId) : undefined);
          // Knowledge Hub failures carry one structured, display-safe error class.
          if (!unknownOutcome && request.method.startsWith('knowledgeHub/') && message.error.code === KNOWLEDGE_HUB_ERROR_CODE)
            rejection.knowledgeHubError = knowledgeHubErrorFromData(message.error.data) ?? undefined;
          request.reject(rejection);
        }
        else request.resolve(message.result);
      }
      return;
    }
    // A server request cannot reserve input or trigger a reply through an
    // invalid envelope. Preserve omitted versions from legacy transports.
    if (message.id !== undefined && message.method &&
        message.jsonrpc !== undefined && message.jsonrpc !== "2.0") return;
    if (message.method === CHANNEL_INVENTORY_CHANGED && message.id === undefined &&
        (message.jsonrpc === undefined || message.jsonrpc === '2.0'))
      notifyChannelBindings(this.profile);
    if (message.method === RUNTIME_ACTIVITY_CHANGED && message.id === undefined && message.jsonrpc === '2.0')
      notifyRuntimeActivity(this.profile);
    for (const listener of this.listeners) listener(message);
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.observationDeferred && this.selectedTransportUrl &&
        (!isPeerTransportUrl(this.selectedTransportUrl) || !isPeerTransportAlive(this.selectedTransportUrl)))
      invalidateGatewayRoute(this.profile, this.selectedTransportUrl);
    this.selectedTransportUrl = undefined;
    this.socket = null;
    this.serverCapabilities = undefined;
    this.expectedSessionAddresses.clear();
    const error = this.observationDeferred ?? new MobileRpcError("与 KCoder app-server 的连接已断开");
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(error);
      this.pending.delete(id);
    }
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // A client lifecycle observer cannot interrupt transport cleanup.
      }
    }
    this.closeListeners.clear();
    for (const listener of this.listeners) {
      listener({ method: "connection/closed", params: { reason: error.message } });
    }
  }
}
