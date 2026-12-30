import { describe, expect, it, vi } from "vitest";
import { MobileRpcError } from "@/gateway/rpc";
import type { GatewayProfile, KCoderServer } from "@/gateway/types";
import { SettingsTargetSession, type SettingsTargetRpcClient } from "@/runtime/settings-target";
import { initLocale, t } from "@/i18n";
import {
  issueKnowledgeHubFence,
  knowledgeHubErrorFromData,
  normalizeServerAddress,
  type KnowledgeHubViewScope,
} from "../../../../shared/knowledgeHubLogic";
import { chatTurnKey, createKnowledgeHubChatStore } from "../../../../shared/knowledgeHubChatStore";
import { createKnowledgeHubSessionPager } from "../../../../shared/knowledgeHubSessionPager";
import type { KnowledgeHubChatSession, KnowledgeHubConnection, KnowledgeHubError } from "../../../../shared/generated/contracts";
import {
  classifyMobileKnowledgeHubFailure,
  knowledgeHubFeaturesOf,
  knowledgeHubLoginParams,
  knowledgeHubTimeoutMs,
  MobileKnowledgeHubApi,
  type KnowledgeHubTargetFeatures,
} from "./knowledge-hub-api";
import {
  initialKnowledgeHubConnections,
  knowledgeHubConnectionsReducer,
  routeKnowledgeHubNotification,
} from "./knowledge-hub-state";
import { failureText } from "./knowledge-hub-text";

function connection(overrides: Partial<KnowledgeHubConnection> = {}): KnowledgeHubConnection {
  return {
    adapter: "kunlun-kb", baseUrl: "https://kb.example", connectionId: "c1", createdAtMs: 1, displayName: "kb",
    insecureTransport: false, principal: { displayName: "Zhang", login: "zhang", role: "user", userId: "u1" }, revision: 3,
    serverIdentity: { apiVersion: "v1", product: "Kunlun KB", version: "1.0" }, state: "active", tokenStorage: "file",
    workspaces: [{ id: "w1", name: "R&D", role: "owner" }], activeWorkspaceId: "w1", ...overrides,
  };
}

function hubError(code: KnowledgeHubError["code"], reason?: string): MobileRpcError {
  const error = new MobileRpcError("upstream", -32040, "remote", "unknown");
  error.knowledgeHubError = { code, message: "upstream", retryable: false, ...(reason ? { reason } : {}) };
  return error;
}

function api(features: KnowledgeHubTargetFeatures, request = vi.fn(async (): Promise<unknown> => ({ connections: [] })), current = () => true) {
  return { api: new MobileKnowledgeHubApi({ request: request as never, features: () => features, isCurrent: current }), request };
}

describe("Knowledge Hub gate", () => {
  it("derives features only from negotiated capability flags", () => {
    expect(knowledgeHubFeaturesOf(undefined)).toEqual({ supported: false, chat: false });
    expect(knowledgeHubFeaturesOf({ knowledgeHubChatV1: true })).toEqual({ supported: false, chat: false });
    expect(knowledgeHubFeaturesOf({ knowledgeHubV1: true })).toEqual({ supported: true, chat: false });
    expect(knowledgeHubFeaturesOf({ knowledgeHubV1: true, knowledgeHubChatV1: true })).toEqual({ supported: true, chat: true });
  });

  it("refuses requests locally for old targets and never sends writes from Mobile", async () => {
    const old = api({ supported: false, chat: false });
    await expect(old.api.listConnections()).rejects.toMatchObject({ kind: "unsupported" });
    const noChat = api({ supported: true, chat: false });
    await expect(noChat.api.listSessions({ connectionId: "c1" })).rejects.toMatchObject({ kind: "chatUnsupported" });
    expect(old.request).not.toHaveBeenCalled();
    expect(noChat.request).not.toHaveBeenCalled();
    expect(classifyMobileKnowledgeHubFailure(await old.api.listConnections().catch(error => error)).kind).toBe("unsupported");
    // The Gateway's own refusal for an old target maps to the same upgrade message.
    expect(classifyMobileKnowledgeHubFailure(new MobileRpcError("no", -32601, "remote")).kind).toBe("unsupported");
  });

  it("requires the negotiated refresh flag and updates only the selected connection", async () => {
    const legacy = api(knowledgeHubFeaturesOf({ knowledgeHubV1: true }));
    await expect(legacy.api.refreshConnection("c1", 3)).rejects.toMatchObject({ kind: "unsupported" });
    expect(legacy.request).not.toHaveBeenCalled();
    const receipt = { connection: connection({ revision: 4 }), changed: true };
    const current = api(knowledgeHubFeaturesOf({ knowledgeHubV1: true, knowledgeHubQueryRewriteV1: true }), vi.fn(async () => receipt));
    await expect(current.api.refreshConnection("c1", 3)).resolves.toEqual(receipt);
    expect(current.request).toHaveBeenCalledExactlyOnceWith("knowledgeHub/connection/refresh",
      { connectionId: "c1", expectedRevision: 3 }, { timeoutMs: knowledgeHubTimeoutMs("knowledgeHub/connection/refresh") });
  });

  it("waits longer than the Gateway deadline and discards results after the owner changed", async () => {
    let current = true;
    const request = vi.fn(async () => { current = false; return { connections: [] }; });
    const { api: client } = api({ supported: true, chat: true }, request, () => current);
    await expect(client.listConnections()).rejects.toMatchObject({ kind: "scopeChanged" });
    expect(request).toHaveBeenCalledWith("knowledgeHub/connection/list", {}, { timeoutMs: knowledgeHubTimeoutMs("knowledgeHub/connection/list") });
    expect(knowledgeHubTimeoutMs("knowledgeHub/account/login")).toBeGreaterThan(90_000);
  });

  it("validates structured error data before keeping it", () => {
    expect(knowledgeHubErrorFromData({ knowledgeHubError: { code: "unreachable", message: "x", retryable: true } })?.code).toBe("unreachable");
    expect(knowledgeHubErrorFromData({ knowledgeHubError: { code: 7 } })).toBeNull();
    expect(knowledgeHubErrorFromData(null)).toBeNull();
  });
});

describe("Knowledge Hub sign-in", () => {
  it("maps each failure class to one line and names the runtime target when unreachable", () => {
    initLocale("zh-CN");
    const unreachable = classifyMobileKnowledgeHubFailure(hubError("unreachable"));
    expect(unreachable.kind).toBe("unreachable");
    expect(failureText(unreachable, "ssh-box")).toContain("ssh-box");
    expect(classifyMobileKnowledgeHubFailure(hubError("invalidCredentials")).kind).toBe("invalidCredentials");
    expect(classifyMobileKnowledgeHubFailure(hubError("invalidCredentials", "accountDisabled")).kind).toBe("accountDisabled");
    expect(classifyMobileKnowledgeHubFailure(hubError("tlsUntrusted")).kind).toBe("tlsUntrusted");
    expect(classifyMobileKnowledgeHubFailure(hubError("unsupported", "serverVersion")).kind).toBe("unsupportedServer");
    expect(classifyMobileKnowledgeHubFailure(hubError("invalidRequest", "httpsRequired")).kind).toBe("httpsRequired");
    expect(classifyMobileKnowledgeHubFailure(hubError("serverError")).kind).toBe("serverError");
    // A dispatched request without a receipt is an unknown outcome, never "not signed in".
    expect(classifyMobileKnowledgeHubFailure(new MobileRpcError("RPC timeout")).kind).toBe("timeout");
    expect(classifyMobileKnowledgeHubFailure({ code: "SETTINGS_TARGET_CHANGED", delivery: "unknown" }).kind).toBe("scopeChanged");
    for (const kind of ["unreachable", "invalidCredentials", "tlsUntrusted", "unsupportedServer", "serverError", "timeout"] as const) {
      const text = failureText({ kind, error: null, message: "" }, "ssh-box");
      expect(text).not.toMatch(/^knowledge_hub\./);
      initLocale("en");
      expect(failureText({ kind, error: null, message: "" }, "ssh-box")).not.toMatch(/^knowledge_hub\./);
      initLocale("zh-CN");
    }
    initLocale("en");
    expect(t("knowledge_hub.title")).toBe("Server knowledge");
  });

  it("builds a new sign-in from the form and a password-only sign-in from the fixed connection", () => {
    expect(knowledgeHubLoginParams({ address: "kb.example ", username: " zhang ", password: "pw" }, null, normalizeServerAddress))
      .toEqual({ baseUrl: "https://kb.example", username: "zhang", password: "pw" });
    // Relogin ignores edited fields: the address and account stay those of the connection.
    expect(knowledgeHubLoginParams({ address: "https://evil.example", username: "other", password: "pw2" },
      { connectionId: "c1", baseUrl: "https://kb.example", login: "zhang" }, normalizeServerAddress))
      .toEqual({ baseUrl: "https://kb.example", username: "zhang", password: "pw2", connectionId: "c1" });
  });
});

describe("Knowledge Hub projections and fences", () => {
  it("keeps loaded history on a refresh, stops a repeated cursor and ignores pages superseded by deletion", async () => {
    const view = { serverId: "s", connectionId: "c1", workspaceId: "w1", revision: 3 };
    const pager = createKnowledgeHubSessionPager(view);
    const fence = issueKnowledgeHubFence(() => view, () => true, vi.fn());
    const report = vi.fn(() => null);
    const session = (id: string, title = id): KnowledgeHubChatSession => ({
      id, title, workspaceId: "w1", kbIds: ["kb1"], running: false,
      createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
    });
    const page = (items: KnowledgeHubChatSession[], nextCursor: string) => ({
      connectionId: view.connectionId, connectionRevision: view.revision, workspaceId: view.workspaceId, items, nextCursor,
    });
    await pager.load(null, fence, async () => page([session("new")], "older"), report);
    await pager.load("older", fence, async () => page([session("old")], "oldest"), report);
    await pager.load(null, fence, async () => page([session("new", "Renamed")], "new-cursor"), report);
    expect(pager.getSnapshot().page).toEqual({ items: [session("new", "Renamed"), session("old")], next: "oldest" });

    let resolvePage!: (result: ReturnType<typeof page>) => void;
    const reading = pager.load("oldest", fence, () => new Promise(resolve => { resolvePage = resolve; }), report);
    pager.updateItems(items => items.filter(item => item.id !== "old"));
    resolvePage(page([session("old")], "older"));
    await reading;
    expect(pager.getSnapshot().page?.items.map(item => item.id)).toEqual(["new"]);
    await pager.load("oldest", fence, async () => page([session("oldest")], "older"), report);
    expect(pager.getSnapshot().page?.next).toBeNull();
  });

  it("keeps the last projection after a failed reload and ignores stale connection records", () => {
    let state = knowledgeHubConnectionsReducer(initialKnowledgeHubConnections, { type: "loaded", connections: [connection()] });
    state = knowledgeHubConnectionsReducer(state, { type: "failed", failure: { kind: "unreachable", error: null, message: "" }, at: 42 });
    expect(state.phase).toBe("ready");
    expect(state.connections).toHaveLength(1);
    expect(state.failedAt).toBe(42);
    state = knowledgeHubConnectionsReducer(state, { type: "receipt", connection: connection({ revision: 2, state: "signedOut" }) });
    expect(state.connections[0].state).toBe("active");
    state = knowledgeHubConnectionsReducer(state, { type: "changed", event: { serverId: "s", connectionId: "c1", change: "removed", connection: null } });
    expect(state.connections).toHaveLength(0);
    const scoped = knowledgeHubConnectionsReducer(state, { type: "failed", failure: { kind: "scopeChanged", error: null, message: "" }, at: 1 });
    expect(scoped).toBe(state);
    expect(knowledgeHubConnectionsReducer(initialKnowledgeHubConnections, { type: "failed", failure: { kind: "unsupported", error: null, message: "" }, at: 1 }).phase).toBe("unsupported");
  });

  it("accepts only results that echo the issued connection, workspace and revision", () => {
    let view: KnowledgeHubViewScope = { serverId: "s", connectionId: "c1", workspaceId: "w1", revision: 3 };
    const ahead = vi.fn();
    const fence = issueKnowledgeHubFence(() => view, () => true, ahead);
    expect(fence.accept({ connectionId: "c1", workspaceId: "w1", connectionRevision: 3 })).toBe(true);
    expect(fence.accept({ connectionId: "c1", workspaceId: "w2", connectionRevision: 3 })).toBe(false);
    expect(fence.accept({ connectionId: "c1", workspaceId: "w1", connectionRevision: 4 })).toBe(false);
    expect(ahead).toHaveBeenCalledTimes(1);
    view = { ...view, workspaceId: "w2" };
    expect(fence.current()).toBe(false);
    expect(fence.accept({ connectionId: "c1", workspaceId: "w1", connectionRevision: 3 })).toBe(false);
    expect(issueKnowledgeHubFence(() => view, () => false, ahead).current()).toBe(false);
  });
});

describe("Knowledge Hub Q&A stream", () => {
  const frame = (seq: number, event: Record<string, unknown>, streamId = "st1") => ({
    method: "knowledgeHub/chat/event", params: { streamId, connectionId: "c1", sessionId: "s1", seq, event },
  });

  it("drops duplicate and stale events, holds early events and ignores other targets", () => {
    const store = createKnowledgeHubChatStore(() => 1);
    const turn = store.begin({ serverId: "t", connectionId: "c1", workspaceId: "w1", sessionId: "s1", question: "q" });
    // An event that arrives before chat/start answers is held, then replayed on bind.
    routeKnowledgeHubNotification("t", frame(1, { kind: "answer", delta: "A" }), store);
    expect(store.get(turn.key)?.answer).toBe("");
    store.bind(turn.key, "st1");
    expect(store.get(turn.key)?.answer).toBe("A");
    routeKnowledgeHubNotification("t", frame(1, { kind: "answer", delta: "A" }), store);
    routeKnowledgeHubNotification("t", frame(2, { kind: "answer", delta: "B" }), store);
    routeKnowledgeHubNotification("other-target", frame(3, { kind: "answer", delta: "X" }), store);
    routeKnowledgeHubNotification("t", frame(3, { kind: "mystery" }), store);
    routeKnowledgeHubNotification("t", { method: "knowledgeHub/chat/event", params: { streamId: "../x", seq: 4 } }, store);
    expect(store.get(turn.key)?.answer).toBe("AB");
    expect(store.get(turn.key)?.lastSeq).toBe(2);
    routeKnowledgeHubNotification("t", frame(4, { kind: "complete", finishReason: "stop", duplicateEvents: 0, unknownEvents: 0, messageId: "m2" }), store);
    expect(store.get(turn.key)?.status).toBe("complete");
    routeKnowledgeHubNotification("t", frame(5, { kind: "answer", delta: "late" }), store);
    expect(store.get(turn.key)?.answer).toBe("AB");
  });

  it("interrupts live answers when the connection closes and reattaches from the last seq", () => {
    const store = createKnowledgeHubChatStore(() => 1);
    const turn = store.begin({ serverId: "t", connectionId: "c1", workspaceId: "w1", sessionId: "s1", question: "q" });
    store.bind(turn.key, "st1");
    routeKnowledgeHubNotification("t", frame(1, { kind: "answer", delta: "Hello" }), store);
    expect(routeKnowledgeHubNotification("t", { method: "connection/closed", params: { reason: "lost" } }, store)).toEqual({ kind: "closed", lost: true });
    const interrupted = store.get(turn.key)!;
    expect(interrupted).toMatchObject({ status: "interrupted", transportLost: true, lastSeq: 1, answer: "Hello" });
    // Events of the detached stream no longer apply.
    routeKnowledgeHubNotification("t", frame(2, { kind: "answer", delta: "?" }), store);
    expect(store.get(turn.key)?.answer).toBe("Hello");
    // Reattach carries the text; the new stream replays only events after the last seq.
    const again = store.begin({ serverId: "t", connectionId: "c1", workspaceId: "w1", sessionId: "s1", question: null, carry: interrupted });
    expect(again).toMatchObject({ key: chatTurnKey("t", "c1", "s1"), lastSeq: 1, answer: "Hello", question: "q", status: "starting" });
    store.bind(again.key, "st2");
    routeKnowledgeHubNotification("t", frame(1, { kind: "answer", delta: "Hello" }, "st2"), store);
    routeKnowledgeHubNotification("t", frame(2, { kind: "answer", delta: " world" }, "st2"), store);
    expect(store.get(again.key)?.answer).toBe("Hello world");
  });

  it("routes connection changes and reports an owner close without asking for a reconnect", () => {
    const store = createKnowledgeHubChatStore();
    const outcome = routeKnowledgeHubNotification("t", { method: "knowledgeHub/connection/changed", params: { connectionId: "c1", change: "updated", connection: connection() } }, store);
    expect(outcome).toMatchObject({ kind: "connection", event: { serverId: "t", connectionId: "c1", change: "updated" } });
    expect(routeKnowledgeHubNotification("t", { method: "knowledgeHub/connection/changed", params: { connectionId: "c2", change: "updated", connection: connection() } }, store)).toBeNull();
    expect(routeKnowledgeHubNotification("t", { method: "connection/closed", params: { reason: "owner" } }, store)).toEqual({ kind: "closed", lost: false });
    expect(routeKnowledgeHubNotification("t", { id: 4, method: "knowledgeHub/chat/event", params: {} }, store)).toBeNull();
  });
});

describe("settings target notifications", () => {
  const profile: GatewayProfile = { id: "g", label: "G", baseUrl: "https://gateway.example", accessToken: "a", expiresAt: Number.MAX_SAFE_INTEGER, rpcToken: "r", authorizationGeneration: "1", deviceId: "d" };
  const server: KCoderServer = { id: "s", label: "S", description: "S", runtime: "kcoder", transport: "local", workspacePath: "/w" };

  function client() {
    const listeners = new Set<(message: { method?: string; params?: Record<string, unknown> }) => void>();
    const closeListeners = new Set<() => void>();
    const value = {
      request: vi.fn(async () => ({})),
      close: vi.fn(),
      getCapabilities: () => ({ experimental: { knowledgeHubV1: true } }),
      subscribeClose: (listener: () => void) => { closeListeners.add(listener); return () => closeListeners.delete(listener); },
      subscribe: (listener: (message: { method?: string }) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      emit: (message: { method?: string; params?: Record<string, unknown> }) => { for (const listener of [...listeners]) listener(message); },
      lose: () => { for (const listener of [...closeListeners]) listener(); },
    };
    return value;
  }

  it("forwards runtime notifications, passes timeouts and marks lost and owner closes", async () => {
    const first = client();
    const second = client();
    const clients = [first, second];
    const session = new SettingsTargetSession(profile, server, () => true, {
      connect: async () => clients.shift() as unknown as SettingsTargetRpcClient,
      profileRpc: async (_identity, send) => ({ response: send() }),
    });
    const seen: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    session.subscribe(message => seen.push(message));
    await session.request("knowledgeHub/connection/list", {}, "runtime", 45_000);
    expect(first.request).toHaveBeenCalledWith("knowledgeHub/connection/list", {}, 45_000);
    first.emit({ method: "knowledgeHub/chat/event", params: { seq: 1 } });
    first.lose();
    // A late frame of the lost connection is not delivered.
    first.emit({ method: "knowledgeHub/chat/event", params: { seq: 2 } });
    await session.request("knowledgeHub/connection/list", {}, "runtime");
    session.close();
    expect(seen.map(message => [message.method, message.params?.reason ?? message.params?.seq])).toEqual([
      ["knowledgeHub/chat/event", 1],
      ["connection/closed", "lost"],
      ["connection/closed", "owner"],
    ]);
  });
});
