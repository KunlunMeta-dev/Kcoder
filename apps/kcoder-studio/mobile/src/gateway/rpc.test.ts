import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGatewayRpcUrl, GatewayRpcClient, isRuntimeObservationDeferred, MobileRpcError } from "./rpc";
import type { GatewayProfile, KCoderServer } from "./types";
import { subscribeRuntimeActivity } from './runtime-activity-events';
import { encodePeerFrame, parsePeerFrame } from '../../../shared/gatewayPeerTransport.js';

vi.mock("expo-constants", () => ({ default: { nativeAppVersion: "2.4.1", expoConfig: { version: "2.4.0" } } }));

const routeApi = vi.hoisted(() => ({
  resolve: vi.fn(async (profile: { baseUrl: string }, _options?: { signal?: AbortSignal; force?: boolean }) => profile.baseUrl),
  invalidate: vi.fn(),
  selectPairing: vi.fn(async (baseUrl: string) => baseUrl),
  normalize: vi.fn((value: unknown) => value),
}));
const peerApi = vi.hoisted(() => ({
  createSocket: vi.fn(),
  alive: vi.fn(() => true),
}));
vi.mock("./connection-routes", () => ({
  GatewayRouteResolutionError: class extends Error {
    constructor(readonly code: string, message: string) { super(message); }
  },
  resolveGatewayRoute: routeApi.resolve,
  invalidateGatewayRoute: routeApi.invalidate,
  selectPairingGatewayRoute: routeApi.selectPairing,
  normalizeGatewayConnectionRoutes: routeApi.normalize,
}));
vi.mock("./peer-transport", () => ({
  createPeerSocket: peerApi.createSocket,
  isPeerTransportAlive: peerApi.alive,
  isPeerTransportUrl: (value: string) => value.startsWith("kcoder-p2p://"),
  invalidatePeerTransport: vi.fn(),
  peerFetch: vi.fn(),
  releasePeerTransports: vi.fn(),
  tryCreatePeerTransport: vi.fn(),
}));

const profile: GatewayProfile = {
  id: "vm",
  label: "VM",
  baseUrl: "http://127.0.0.1:4173",
  accessToken: "access",
  expiresAt: 9_999_999_999_999,
  rpcToken: "rpc",
};
const server: KCoderServer = {
  id: "local",
  label: "Local",
  description: "test",
  runtime: "kcoder",
  transport: "local",
};

const originalWebSocket = globalThis.WebSocket;

it('runtime invalidation stays within its authorization family and ignores request/invalid-version frames', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27' };
  const current = vi.fn(), other = vi.fn();
  const stops = [subscribeRuntimeActivity(profile, current),
    subscribeRuntimeActivity({ ...profile, authorizationGeneration: 'other-grant' }, other)];
  const client = await GatewayRpcClient.connect(profile, server, undefined, 'runtime', { observeRuntimeActivity: true });
  const socket = MockWebSocket.instances.at(-1)!;
  try {
    expect(new URL(MockWebSocket.connections.at(-1)!.url).searchParams.get('runtimeObserver')).toMatch(/^mobile-/);
    const message = { jsonrpc: '2.0', method: 'gateway/runtimeActivity/changed', params: {} };
    socket.onmessage?.({ data: JSON.stringify({ ...message, jsonrpc: '1.0' }) });
    socket.onmessage?.({ data: JSON.stringify({ ...message, id: 87 }) });
    expect(current).not.toHaveBeenCalled();
    socket.onmessage?.({ data: JSON.stringify(message) });
    expect(current).toHaveBeenCalledOnce(); expect(other).not.toHaveBeenCalled();
  } finally { stops.forEach(stop => stop()); client.close(); }
});

describe("interaction request protocol versions", () => {
  for (const method of ["question/request", "approval/request"]) {
    it.each([null, "1.0", 2].flatMap(jsonrpc => [41, "original-id"].map(id => ({ jsonrpc, id }))))(
      `${method} rejects version $jsonrpc before delivering request $id`, async ({ jsonrpc, id }) => {
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
      const client = await GatewayRpcClient.connect(profile, server);
      const socket = MockWebSocket.instances.at(-1)!;
      const receive = vi.fn();
      const stop = client.subscribe(receive);
      try {
        const frame = { id, method, params: { threadId: "thread", turnId: "turn",
          ...(method === "question/request" ? { questionId: "question" } : { approvalId: "approval" }) } };
        socket.onmessage?.({ data: JSON.stringify({ ...frame, jsonrpc }) });
        expect(receive).not.toHaveBeenCalled();
        expect(socket.sent.map(raw => JSON.parse(raw).method)).toEqual(["initialize", "initialized"]);
        // Neither an invalid frame nor its ID can consume the later original request.
        for (const version of [undefined, "2.0"]) {
          const valid = { ...frame, ...(version === undefined ? {} : { jsonrpc: version }) };
          socket.onmessage?.({ data: JSON.stringify(valid) });
          expect(receive).toHaveBeenLastCalledWith(valid);
        }
        expect(receive).toHaveBeenCalledTimes(2);
      } finally { stop(); client.close(); }
    });
  }
});

describe('canonical session address constraints', () => {
  const address = { targetId: 'native-target', workspaceId: 'native-workspace', threadId: 'original-thread' };
  const connect = async (supported = true) => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: '2026-07-27',
      capabilities: { experimental: { sessionAddressExpectationV1: supported } } };
    const client = await GatewayRpcClient.connect(profile, server);
    return { client, socket: MockWebSocket.instances.at(-1)! };
  };
  const request = async (client: GatewayRpcClient, socket: MockWebSocket, method: string, params: Record<string, unknown>) => {
    const pending = client.request(method, params);
    const frame = JSON.parse(socket.sent.at(-1)!);
    socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} }) });
    await pending; return frame;
  };

  it('freezes the original complete address and sends it only with that thread request', async () => {
    const { client, socket } = await connect();
    try {
      const original = { ...address };
      client.expectSessionAddress(original);
      original.targetId = 'replacement-native';
      client.expectSessionAddress({ ...address });
      expect((await request(client, socket, 'thread/resume', { threadId: address.threadId })).params.expectedSessionAddress).toEqual(address);
      expect((await request(client, socket, 'thread/read', { threadId: address.threadId })).params.expectedSessionAddress).toEqual(address);
      expect((await request(client, socket, 'thread/agentMessage/targets', { sourceThreadId: address.threadId })).params.expectedSessionAddress).toEqual(address);
      expect((await request(client, socket, 'thread/read', { threadId: 'another-thread' })).params.expectedSessionAddress).toBeUndefined();
      expect((await request(client, socket, 'runtime.models.list', {})).params.expectedSessionAddress).toBeUndefined();
    } finally { client.close(); }
  });

  it('rejects an old Gateway, malformed input and conflicting bindings before a thread frame is sent', async () => {
    const unsupported = await connect(false);
    expect(() => unsupported.client.expectSessionAddress(address)).toThrow();
    expect(unsupported.socket.sent.map(raw => JSON.parse(raw).method)).toEqual(['initialize', 'initialized']);
    unsupported.client.close();
    const { client, socket } = await connect();
    try {
      expect(() => client.expectSessionAddress({ ...address, threadId: '../invalid' })).toThrow();
      client.expectSessionAddress(address);
      expect(() => client.expectSessionAddress({ ...address, targetId: 'another-native' })).toThrow();
      const before = socket.sent.length;
      await expect(client.request('thread/read', { threadId: address.threadId,
        expectedSessionAddress: { ...address, workspaceId: 'other-workspace' } }))
        .rejects.toMatchObject({ reason: 'protocol', delivery: 'not-sent' });
      await expect(client.request('thread/agentMessage/targets', { threadId: 'another-thread', sourceThreadId: address.threadId }))
        .rejects.toMatchObject({ reason: 'protocol', delivery: 'not-sent' });
      expect(socket.sent).toHaveLength(before);
    } finally { client.close(); }
  });
});

describe("async question receipt protocol versions", () => {
  for (const method of ["asyncQuestion/list", "asyncQuestion/answer", "asyncQuestion/cancel"]) {
    it.each([null, "1.0", 2].flatMap(jsonrpc => [false, true].map(remoteError => ({ jsonrpc, remoteError }))))(
      `${method} rejects an invalid version ($jsonrpc, remote error=$remoteError)`, async ({ jsonrpc, remoteError }) => {
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
      const client = await GatewayRpcClient.connect(profile, server);
      const socket = MockWebSocket.instances.at(-1)!;
      try {
        const result = { threadId: "original-thread", questions: [] };
        const pending = client.request(method, { threadId: "original-thread" }).then(
          value => ({ value, error: undefined }), error => ({ value: undefined, error }));
        const request = JSON.parse(socket.sent.at(-1)!);
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc, id: request.id,
          ...(remoteError ? { error: { code: -32602, message: "Unconfirmed refusal" } } : { result }) }) });
        const outcome = await pending;
        expect(outcome.error).toMatchObject({ reason: "protocol", delivery: "unknown" });
        expect(outcome.value).toBeUndefined();
        // A late frame cannot turn the failed call into confirmed input.
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) });
        const reading = client.request("asyncQuestion/list", { threadId: "original-thread" });
        const read = JSON.parse(socket.sent.at(-1)!);
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: read.id, result }) });
        expect(await reading).toEqual(result);
        expect(socket.sent.map(raw => JSON.parse(raw).method)).toEqual([
          "initialize", "initialized", method, "asyncQuestion/list",
        ]);
      } finally { client.close(); }
    });

    it.each([undefined, "2.0"])(`${method} preserves version compatibility: %j`, async jsonrpc => {
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
      const client = await GatewayRpcClient.connect(profile, server);
      const socket = MockWebSocket.instances.at(-1)!;
      try {
        const result = { threadId: "original-thread" };
        const pending = client.request(method, { threadId: "original-thread" });
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc,
          id: JSON.parse(socket.sent.at(-1)!).id, result }) });
        expect(await pending).toEqual(result);
      } finally { client.close(); }
    });
  }
});

class MockWebSocket {
  static OPEN = 1;
  static initializeResult: unknown;
  static instances: MockWebSocket[] = [];
  static failOpen = false;
  static deferOpen = false;
  static initializeCloseCode: number | undefined;

  static connections: Array<{
    url: string;
    protocols?: string | string[] | null;
    options?: { headers?: Record<string, string> };
  }> = [];

  readyState = MockWebSocket.deferOpen ? 0 : MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closeCount = 0;
  sent: string[] = [];

  constructor(
    url: string,
    protocols?: string | string[] | null,
    options?: { headers?: Record<string, string> },
  ) {
    MockWebSocket.instances.push(this);
    MockWebSocket.connections.push({ url, protocols, options });
    queueMicrotask(() => {
      if (MockWebSocket.deferOpen) return;
      if (MockWebSocket.failOpen) this.onerror?.();
      else this.onopen?.();
    });
  }

  send(raw: string): void {
    this.sent.push(raw);
    const request = JSON.parse(raw) as { id?: number; method?: string };
    if (request.method === "initialize") {
      const closeCode = MockWebSocket.initializeCloseCode;
      if (closeCode !== undefined) {
        queueMicrotask(() => { this.readyState = 3; this.onclose?.({ code: closeCode }); });
        return;
      }
      queueMicrotask(() => this.onmessage?.({
        data: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: MockWebSocket.initializeResult }),
      }));
    }
  }

  close(): void {
    this.closeCount += 1;
    this.readyState = 3;
  }
}

afterEach(() => {
  globalThis.WebSocket = originalWebSocket;
  MockWebSocket.instances = [];
  MockWebSocket.connections = [];
  MockWebSocket.failOpen = false;
  MockWebSocket.deferOpen = false;
  MockWebSocket.initializeCloseCode = undefined;
  routeApi.resolve.mockReset().mockImplementation(async profile => profile.baseUrl);
  routeApi.invalidate.mockReset();
  routeApi.selectPairing.mockReset().mockImplementation(async baseUrl => baseUrl);
  routeApi.normalize.mockReset().mockImplementation(value => value);
  peerApi.createSocket.mockReset();
  peerApi.alive.mockReset().mockReturnValue(true);
});

it('only opts in to workspace observation on an advertised runtime target', () => {
  const optedIn = { ...server, runtimeObservationModeV1: true };
  const query = (candidate: KCoderServer, channel?: 'runtime' | 'browser', mode?: 'observe') => new URL(
    buildGatewayRpcUrl(profile, candidate, undefined, channel, undefined, false, mode),
  ).searchParams.get('runtimeMode');
  expect(query(optedIn, 'runtime', 'observe')).toBe('observe');
  expect(query(server, 'runtime', 'observe')).toBeNull();
  expect(query({ ...server, runtimeObservationModeV1: false }, 'runtime', 'observe')).toBeNull();
  expect(query(optedIn, 'browser', 'observe')).toBeNull();
  expect(query(optedIn, 'runtime')).toBeNull();
});

it.each([{ code: 4409, mode: 'observe' as const, deferred: true },
  { code: 4409, mode: undefined, deferred: false },
  { code: 4408, mode: 'observe' as const, deferred: false },
])('classifies close $code as deferred only for an observation connection ($mode)', async ({ code, mode, deferred }) => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeCloseCode = code;
  const target = { ...server, runtimeObservationModeV1: true };
  const outcome = await GatewayRpcClient.connect(profile, target, undefined, 'runtime', { runtimeMode: mode }).catch(error => error);
  expect(isRuntimeObservationDeferred(outcome)).toBe(deferred);
  expect(MockWebSocket.connections).toHaveLength(1);
  expect(new URL(MockWebSocket.connections[0].url).searchParams.get('runtimeMode')).toBe(mode ?? null);
  if (deferred) {
    expect(outcome).toMatchObject({ code, reason: 'observation-deferred', delivery: 'not-sent' });
    expect(routeApi.invalidate).not.toHaveBeenCalled();
  }
});

it("cancels a pending Web upgrade without aborting the browser handshake or sending initialization", async () => {
  vi.useFakeTimers();
  try {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket; MockWebSocket.deferOpen = true;
    const controller = new AbortController();
    const pending = GatewayRpcClient.connect(profile, server, undefined, "runtime", { signal: controller.signal }).catch(error => error);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const socket = MockWebSocket.instances[0];
    controller.abort();
    expect(await pending).toBeInstanceOf(Error);
    expect(socket.closeCount).toBe(0);
    expect(routeApi.invalidate).not.toHaveBeenCalled();
    socket.readyState = MockWebSocket.OPEN; socket.onopen?.();
    expect(socket.closeCount).toBe(1); expect(socket.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("bounds an abandoned Web handshake by the original connection deadline", async () => {
  vi.useFakeTimers();
  try {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket; MockWebSocket.deferOpen = true;
    const controller = new AbortController();
    const pending = GatewayRpcClient.connect(profile, server, undefined, "runtime", { signal: controller.signal }).catch(error => error);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    controller.abort(); await pending;
    const socket = MockWebSocket.instances[0];
    await vi.advanceTimersByTimeAsync(12_000);
    expect(socket.closeCount).toBe(1); expect(socket.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("retains a socket whose close throws so its owner can retry cleanup", async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
  const client = await GatewayRpcClient.connect(profile, server);
  const socket = MockWebSocket.instances[0];
  const close = vi.fn().mockImplementationOnce(() => { throw new Error("close failed"); }).mockImplementation(() => { socket.readyState = 3; });
  socket.close = close;
  expect(() => client.close()).toThrow("close failed");
  expect(client.isTransportOpen()).toBe(false);
  client.close(); expect(close).toHaveBeenCalledTimes(2);
});

describe("GatewayRpcClient initialize", () => {
  it("保存 capabilities 并发送 initialized notification", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = {
      protocolVersion: "2026-07-27",
      sessionId: "engine-S",
      capabilities: { threadResume: true, experimental: { browserAttachments: true, threadPresenceReadV1: true, asyncUserQuestionsV1: true } },
    };

    const connect = GatewayRpcClient.connect;
    const client = await connect(profile, server);

    expect(client.supportsThreadResume()).toBe(true);
    expect(client.supportsExperimental("browserAttachments")).toBe(true);
    expect(client.supportsExperimental("threadPresenceReadV1")).toBe(true);
    expect(client.supportsExperimental("asyncUserQuestionsV1")).toBe(true);
    expect(client.supportsExperimental("workspaceBinaryRevisionV1")).toBe(false);
    expect(client.getAppServerId()).toBe("server-engine-S");
    expect(JSON.parse(MockWebSocket.instances[0].sent[0])).toMatchObject({
      method: "initialize", params: { capabilities: { experimental: { workspaceBinaryRevisionV1: true, threadTranscriptSnapshotV1: true, threadTranscriptObservationV1: true, threadPresenceReadV1: true, migrationHistoryWorkerStateClientV1: true, asyncUserQuestionsV1: true, integrationScopeV1: true, officeSettingsV1: true, officeWorkspaceV1: true, agentDefinitionsV1: true, agentTurnConfigurationV1: true } } },
    });
    expect(JSON.parse(MockWebSocket.instances[0].sent[0]).params.clientInfo).toEqual({
      name: "kcoder-studio-mobile", version: "2.4.1",
    });
    // Mobile does not consume desktop transient stream scopes; keep the opt-in absent.
    expect(JSON.parse(MockWebSocket.instances[0].sent[0]).params.capabilities.experimental.threadStreamContextV1).toBeUndefined();
    for (const capability of ["studioWorkModesV1", "inlineWidgetsV1", "isolatedWidgetsV1", "mcpAppsV1"])
      expect(JSON.parse(MockWebSocket.instances[0].sent[0]).params.capabilities.experimental[capability]).toBeUndefined();
    expect(MockWebSocket.instances[0]?.sent.map(raw => JSON.parse(raw))).toContainEqual({
      jsonrpc: "2.0",
      method: "initialized",
    });
    client.close();
  });

  it("requests history ownership explicitly while preserving a missing or declined old-target capability", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    for (const capabilities of [{}, { experimental: { migrationHistoryWorkerStateV1: false } }, { experimental: { migrationHistoryWorkerStateV1: true } }]) {
      MockWebSocket.initializeResult = { protocolVersion: "2026-07-27", capabilities };
      const client = await GatewayRpcClient.connect(profile, server);
      const request = JSON.parse(MockWebSocket.instances.at(-1)!.sent[0]);
      expect(request.params.capabilities.experimental.migrationHistoryWorkerStateClientV1).toBe(true);
      expect(request.params.capabilities.experimental.asyncUserQuestionsV1).toBe(true);
      expect(request.params.capabilities.experimental.migrationHistoryWorkerStateV1).toBeUndefined();
      expect(client.supportsExperimental("migrationHistoryWorkerStateV1")).toBe(capabilities.experimental?.migrationHistoryWorkerStateV1 === true);
      client.close();
    }
  });

  it("保留完整 initialize capabilities，并在关闭后清理快照", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = {
      protocolVersion: "2026-07-27",
      capabilities: {
        approvals: true,
        questions: false,
        threadResume: true,
        experimental: { providerConfiguration: true, browserSessions: false },
      },
    };

    const client = await GatewayRpcClient.connect(profile, server);
    const capabilities = client.getCapabilities();
    expect(capabilities).toEqual({
      approvals: true,
      questions: false,
      threadResume: true,
      experimental: { providerConfiguration: true, browserSessions: false },
    });
    expect(Object.isFrozen(capabilities)).toBe(true);
    expect(Object.isFrozen(capabilities?.experimental)).toBe(true);

    client.close();
    expect(client.getCapabilities()).toBeUndefined();
  });

  it("缺少 initialize.sessionId 时不推测 app-server identity", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    expect(client.getAppServerId()).toBeNull();
    client.close();
  });

  it("为同域不同 Gateway 路由分别保留 RPC 路径和令牌", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const gatewayA = {
      ...profile,
      id: "relay-a",
      baseUrl: "https://relay.example/g/a",
      accessToken: "access-a",
      rpcToken: "rpc-a",
    };
    const gatewayB = {
      ...profile,
      id: "relay-b",
      baseUrl: "https://relay.example/g/b",
      accessToken: "access-b",
      rpcToken: "rpc-b",
    };

    const clientA = await GatewayRpcClient.connect(gatewayA, server);
    const clientB = await GatewayRpcClient.connect(gatewayB, server);
    const connectionA = MockWebSocket.connections[0]!;
    const connectionB = MockWebSocket.connections[1]!;
    const urlA = new URL(connectionA.url);
    const urlB = new URL(connectionB.url);
    const authA =
      connectionA.options?.headers?.Authorization ??
      (Array.isArray(connectionA.protocols) ? connectionA.protocols[1] : undefined);
    const authB =
      connectionB.options?.headers?.Authorization ??
      (Array.isArray(connectionB.protocols) ? connectionB.protocols[1] : undefined);

    expect(urlA.pathname).toBe("/g/a/rpc");
    expect(urlB.pathname).toBe("/g/b/rpc");
    expect(urlA.searchParams.get("token")).toBe("rpc-a");
    expect(urlB.searchParams.get("token")).toBe("rpc-b");
    expect(["Bearer access-a", "kcoder-session.access-a"]).toContain(authA);
    expect(["Bearer access-b", "kcoder-session.access-b"]).toContain(authB);

    clientA.close();
    clientB.close();
  });

  it("协议不兼容时关闭已经打开的 socket", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "old" };

    await expect(GatewayRpcClient.connect(profile, server)).rejects.toThrow("协议不兼容");
    expect(MockWebSocket.instances[0]?.closeCount).toBe(1);
  });

  it("远端关闭后拒绝新请求且不遗留 pending timer", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    MockWebSocket.instances[0]?.onclose?.();

    await expect(client.request("thread/list")).rejects.toThrow("RPC 连接已关闭");
    const pending = (client as unknown as { pending: Map<number, unknown> }).pending;
    expect(pending.size).toBe(0);
  });

  it("用 resolver 选出的完整 route 建立 RPC，但保留 canonical profile.baseUrl", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const gateway = { ...profile, baseUrl: "https://relay.example/g/tenant-a" };
    const selected = "https://192.168.1.30/g/tenant-a";
    routeApi.resolve.mockResolvedValueOnce(selected);

    const client = await GatewayRpcClient.connect(gateway, server);

    expect(routeApi.resolve).toHaveBeenCalledWith(gateway, { signal: undefined });
    expect(new URL(MockWebSocket.connections[0]!.url).pathname).toBe("/g/tenant-a/rpc");
    expect(new URL(MockWebSocket.connections[0]!.url).origin).toBe("wss://192.168.1.30");
    expect(gateway.baseUrl).toBe("https://relay.example/g/tenant-a");
    client.close();
  });

  it("invalidates a selected route when the WebSocket handshake cannot open", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.failOpen = true;
    const selected = "https://192.168.1.30/g/tenant-a";
    routeApi.resolve.mockResolvedValueOnce(selected);

    await expect(GatewayRpcClient.connect(profile, server)).rejects.toThrow("无法连接");

    expect(routeApi.invalidate).toHaveBeenCalledOnce();
    expect(routeApi.invalidate).toHaveBeenCalledWith(profile, selected);
  });

  it.each([
    ['runtime', false], ['runtime', true], ['browser', false],
  ] as const)("opens a peer %s socket with runtime observation %s using the shared wire contract", async (channel, observeRuntimeActivity) => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const gateway = {
      ...profile,
      baseUrl: "https://relay.example/g/tenant-a",
      accessToken: "a".repeat(64),
    };
    const peerUrl = "kcoder-p2p://session-a";
    routeApi.resolve.mockResolvedValueOnce(peerUrl);
    peerApi.createSocket.mockImplementation((url, protocols, headers) =>
      new MockWebSocket(url, protocols, headers ? { headers } : undefined));

    const workspace = '/srv/工作区/a b?c&d#e';
    const client = await GatewayRpcClient.connect(gateway, server, workspace, channel, { observeRuntimeActivity });

    expect(peerApi.createSocket).toHaveBeenCalledOnce();
    expect(peerApi.createSocket.mock.calls[0]).toMatchObject([
      expect.stringContaining('kcoder-p2p://session-a/rpc?'),
      ["kcoder-studio", `kcoder-session.${gateway.accessToken}`],
      undefined,
    ]);
    expect(MockWebSocket.connections[0]?.url).toContain("kcoder-p2p://session-a/rpc");
    const [socketUrl, protocols] = peerApi.createSocket.mock.calls[0]!;
    const peerRpc = new URL(socketUrl);
    expect(peerRpc.searchParams.get('token')).toBe(gateway.rpcToken);
    expect(peerRpc.searchParams.get('server')).toBe(server.id);
    expect(peerRpc.searchParams.get('workspace')).toBe(workspace);
    expect(peerRpc.searchParams.get('channel')).toBe(channel);
    if (channel === 'runtime') {
      const observer = peerRpc.searchParams.get('channelObserver');
      expect(observer).toMatch(/^mobile-[A-Za-z0-9-]+$/);
      expect(peerRpc.searchParams.get('runtimeObserver')).toBe(observeRuntimeActivity ? observer : 'none');
    } else {
      expect(peerRpc.searchParams.has('channelObserver')).toBe(false);
      expect(peerRpc.searchParams.has('runtimeObserver')).toBe(false);
    }
    const frame = { version: 1, type: 'ws.open', id: 'mobile-rpc',
      path: peerRpc.pathname + peerRpc.search, authorization: null, protocols } as const;
    expect(parsePeerFrame(encodePeerFrame(frame))).toEqual(frame);
    expect(gateway.baseUrl).toBe("https://relay.example/g/tenant-a");
    client.close();
  });

  it("keeps a healthy peer session when a logical RPC socket closes and invalidates a failed one", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const peerUrl = "kcoder-p2p://session-close";
    routeApi.resolve.mockResolvedValue(peerUrl);
    peerApi.createSocket.mockImplementation((url, protocols, headers) =>
      new MockWebSocket(url, protocols, headers ? { headers } : undefined));

    const healthy = await GatewayRpcClient.connect(profile, server);
    MockWebSocket.instances.at(-1)?.onclose?.();
    expect(routeApi.invalidate).not.toHaveBeenCalled();

    peerApi.alive.mockReturnValue(false);
    const failed = await GatewayRpcClient.connect(profile, server);
    MockWebSocket.instances.at(-1)?.onclose?.();
    expect(routeApi.invalidate).toHaveBeenCalledWith(profile, peerUrl);
    healthy.close();
    failed.close();
  });

  it("只通知订阅者远端关闭，且关闭后的订阅立即得到状态", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const closed = vi.fn();
    const unsubscribe = client.subscribeClose(closed);

    MockWebSocket.instances[0]?.onclose?.();

    expect(closed).toHaveBeenCalledTimes(1);
    unsubscribe();
    const lateSubscriber = vi.fn();
    client.subscribeClose(lateSubscriber);
    expect(lateSubscriber).toHaveBeenCalledTimes(1);
  });

  it("owner主动关闭不会作为意外断线通知", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const closed = vi.fn();
    client.subscribeClose(closed);

    client.close();

    expect(closed).not.toHaveBeenCalled();
  });

  it("关闭 owner client 时立即拒绝并清理已发出的 pending RPC", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const pending = client.request("settings/write", { value: 1 }).catch((error: unknown) => error);
    const rpc = MockWebSocket.instances[0]?.sent
      .map((raw) => JSON.parse(raw) as { method?: string })
      .find((message) => message.method === "settings/write");
    expect(rpc).toBeDefined();

    client.close();
    expect(await pending).toMatchObject({ name: "MobileRpcError", delivery: "unknown" });
    const pendingRequests = (client as unknown as { pending: Map<number, unknown> }).pending;
    expect(pendingRequests.size).toBe(0);
  });
});

it('Gateway expiry remains ambiguous so acceptance receipts can recover', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27' };
  const client = await GatewayRpcClient.connect(profile, server);
  const result = client.request('turn/start', { threadId: 'owned' }).catch(error => error);
  const socket = MockWebSocket.instances.at(-1)!;
  const sent = JSON.parse(socket.sent.at(-1)!);
  socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: sent.id, error: { code: -32000,
    message: 'upstream outcome unknown', data: { kind: 'gatewayRequestExpired', outcome: 'unknown' } } }) });
  expect(await result).toMatchObject({ code: -1, reason: 'transport' });
  client.close();
});


it('keeps only a validated structured Knowledge Hub error class', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27' };
  const client = await GatewayRpcClient.connect(profile, server);
  const socket = MockWebSocket.instances.at(-1)!;
  const reply = async (method: string, error: unknown) => {
    const pending = client.request<never>(method, {}).catch((failure: MobileRpcError) => failure);
    socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(socket.sent.at(-1)!).id, error }) });
    return pending;
  };
  try {
    const knowledgeHubError = { code: 'unreachable', message: 'connection refused', retryable: true };
    expect(await reply('knowledgeHub/account/login', { code: -32040, message: 'unreachable', data: { knowledgeHubError } }))
      .toMatchObject({ code: -32040, reason: 'remote', knowledgeHubError });
    expect((await reply('knowledgeHub/kb/list', { code: -32040, message: 'bad', data: { knowledgeHubError: { code: 3 } } })).knowledgeHubError)
      .toBeUndefined();
    expect((await reply('thread/read', { code: -32040, message: 'other', data: { knowledgeHubError } })).knowledgeHubError)
      .toBeUndefined();
  } finally { client.close(); }
});

describe("async question response envelopes", () => {
  it.each([
    ["asyncQuestion/answer", -32001, "transport", -1],
    ["asyncQuestion/cancel", -32001, "transport", -1],
    ["asyncQuestion/list", -32001, "transport", -1],
    ["asyncQuestion/answer", -32045, "transport", -1],
    ["asyncQuestion/cancel", -32045, "transport", -1],
    ["asyncQuestion/answer", -32065, "transport", -1],
    ["asyncQuestion/cancel", -32065, "transport", -1],
    ["asyncQuestion/answer", -32064, "remote", -32064],
    ["thread/read", -32001, "remote", -32001],
  ] as const)("%s preserves the outcome meaning of RPC code %i", async (method, code, reason, expectedCode) => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const socket = MockWebSocket.instances.at(-1)!;
    const emit = (frame: unknown) => socket.onmessage?.({ data: JSON.stringify(frame) });
    try {
      const pending = client.request(method, { threadId: "original-thread" }).catch(error => error);
      const { id } = JSON.parse(socket.sent.at(-1)!);
      emit({ id, error: { code, message: "Check the original task receipt." } });
      expect(await pending).toMatchObject({ reason, code: expectedCode, delivery: "unknown" });
      const reading = client.request("asyncQuestion/list", { threadId: "original-thread" });
      const result = { threadId: "original-thread", questions: [] };
      emit({ id: JSON.parse(socket.sent.at(-1)!).id, result });
      expect(await reading).toEqual(result);
      expect(socket.sent.map(raw => JSON.parse(raw).method)).toEqual([
        "initialize", "initialized", method, "asyncQuestion/list",
      ]);
    } finally { client.close(); }
  });

  for (const method of ["asyncQuestion/list", "asyncQuestion/answer", "asyncQuestion/cancel"]) {
    it.each([
      { result: {}, error: { code: -32034, message: "Conflicting refusal" } },
      { result: null, error: null }, {}, { error: null }, { error: false },
      { error: [] }, { error: { code: -32602 } },
      { error: { code: "-32602", message: "Invalid code" } },
      { params: { threadId: "other-thread" }, result: { threadId: "original-thread" } },
      { params: null, error: { code: -32602, message: "Unconfirmed refusal" } },
      ...[null, '', false, 0].flatMap(method => [
        { method, result: {} }, { method, error: { code: -32602, message: 'Unconfirmed refusal' } },
      ]),
    ])(`${method} keeps malformed outcomes unknown: %j`, async fields => {
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
      const client = await GatewayRpcClient.connect(profile, server);
      const socket = MockWebSocket.instances.at(-1)!;
      try {
        const pending = client.request(method, { threadId: "original-thread" }).catch(error => error);
        const id = JSON.parse(socket.sent.at(-1)!).id;
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...fields }) });
        expect(await pending).toMatchObject({ reason: "protocol", delivery: "unknown", code: -1 });
        // Late success cannot certify an already failed call; recovery only reads.
        socket.onmessage?.({ data: JSON.stringify({ id, result: {} }) });
        const reading = client.request("asyncQuestion/list", { threadId: "original-thread" });
        socket.onmessage?.({ data: JSON.stringify({ id: JSON.parse(socket.sent.at(-1)!).id,
          result: { threadId: "original-thread", questions: [] } }) });
        expect(await reading).toEqual({ threadId: "original-thread", questions: [] });
        expect(socket.sent.map(raw => JSON.parse(raw).method)).toEqual([
          "initialize", "initialized", method, "asyncQuestion/list",
        ]);
      } finally { client.close(); }
    });
  }

  it.each([
    { result: { threadId: "original-thread" } },
    { error: { code: -32602, message: "Unconfirmed refusal" } },
  ])("keeps a method-bearing answer receipt out of interaction delivery: %j", async fields => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const socket = MockWebSocket.instances.at(-1)!;
    const listener = vi.fn();
    client.subscribe(listener);
    try {
      const pending = client.request("asyncQuestion/answer", { threadId: "original-thread" }).catch(error => error);
      const id = JSON.parse(socket.sent.at(-1)!).id;
      const emit = (frame: unknown) => socket.onmessage?.({ data: JSON.stringify(frame) });
      // The server and client request ID spaces may overlap.
      const question = { jsonrpc: "2.0", id, method: "question/request",
        params: { threadId: "original-thread", turnId: "turn", questionId: "sync-question" } };
      emit({ ...question, id: "server-only", ...fields });
      emit(question);
      expect(listener).toHaveBeenCalledExactlyOnceWith(question);
      emit({ ...question, ...fields });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(await pending).toMatchObject({ reason: "protocol", delivery: "unknown" });

      const readback = { threadId: "original-thread", questions: [] };
      emit({ id, result: readback });
      const reading = client.request("asyncQuestion/list", { threadId: "original-thread" });
      emit({ id: JSON.parse(socket.sent.at(-1)!).id, result: readback });
      expect(await reading).toEqual(readback);
      expect(socket.sent.map(raw => JSON.parse(raw).method)).toEqual([
        "initialize", "initialized", "asyncQuestion/answer", "asyncQuestion/list",
      ]);
    } finally { client.close(); }
  });

  it("ignores malformed question notifications without consuming the original read or answer receipt", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const socket = MockWebSocket.instances.at(-1)!;
    const receive = vi.fn();
    client.subscribe(receive);
    const emit = (frame: unknown) => socket.onmessage?.({ data: JSON.stringify(frame) });
    const update = { method: "asyncQuestion/changed", params: { threadId: "original-thread",
      question: { threadId: "original-thread", questionId: "question", revision: 2 } } };
    try {
      for (const method of ["asyncQuestion/list", "asyncQuestion/answer"]) {
        receive.mockClear();
        const pending = client.request(method, { threadId: "original-thread" }).catch(error => error);
        const { id } = JSON.parse(socket.sent.at(-1)!);
        const result = { threadId: "original-thread" };
        for (const method of [
          "turn/started", "turn/completed", "turn/failed", "turn/interrupted", "question/resolved", "approval/resolved",
          "gateway/interaction/replyRejected",
        ]) {
          emit({ ...update, method, id, result: null });
          emit({ ...update, method, id, error: { code: -32602, message: "Unconfirmed refusal" } });
        }
        emit({ ...update, id, result });
        emit({ ...update, id, error: { code: -32602, message: "Unconfirmed refusal" } });
        emit({ ...update, id });
        emit({ ...update, jsonrpc: "1.0" });
        emit({ id, result });
        expect.soft(await pending).toEqual(result);
        expect.soft(receive).not.toHaveBeenCalled();
        emit(update);
        emit({ ...update, jsonrpc: "2.0" });
        expect(receive).toHaveBeenCalledTimes(2);
      }
      expect(socket.sent.map(raw => JSON.parse(raw).method)).toEqual([
        "initialize", "initialized", "asyncQuestion/list", "asyncQuestion/answer",
      ]);
    } finally { client.close(); }
  });

  it("discards non-object frames without throwing or settling the original request", async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: "2026-07-27" };
    const client = await GatewayRpcClient.connect(profile, server);
    const socket = MockWebSocket.instances.at(-1)!;
    const listener = vi.fn();
    client.subscribe(listener);
    try {
      const pending = client.request("asyncQuestion/list", { threadId: "original-thread" }).catch(error => error);
      const id = JSON.parse(socket.sent.at(-1)!).id;
      for (const frame of [null, [], "text", 1, true])
        expect(() => socket.onmessage?.({ data: JSON.stringify(frame) })).not.toThrow();
      expect(listener).not.toHaveBeenCalled();
      socket.onmessage?.({ data: JSON.stringify({ id, result: null }) });
      expect(await pending).toBeNull();
    } finally { client.close(); }
  });
});


it('read diagnostics Mobile transport keeps only the closed targets reason and leaves other RPC errors unchanged', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27' };
  const client = await GatewayRpcClient.connect(profile, server);
  try {
    for (const method of ['thread/agentMessage/targets', 'thread/agentMessage/get']) {
      const pending = client.request(method, { sourceThreadId: 'owned' }).catch(error => error);
      const socket = MockWebSocket.instances.at(-1)!; const sent = JSON.parse(socket.sent.at(-1)!);
      socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: sent.id, error: { code: -32034,
        message: 'AGENT_MESSAGES_NATIVE_RESULT_UNCONFIRMED', data: { reason: 'peer_source_tool_disabled', path: 'PRIVATE_PATH_TOKEN' } } }) });
      const error = await pending;
      if (!(error instanceof MobileRpcError)) throw new Error('Expected the original typed RPC failure');
      expect(error.data).toEqual(method.endsWith('/targets') ? { reason: 'peer_source_tool_disabled' } : undefined);
      expect(JSON.stringify(error.data) ?? '').not.toContain('PRIVATE_PATH_TOKEN');
    }
  } finally { client.close(); }
});

it('policy read diagnostics keep only closed reasons while policy writes and message operations discard data', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27' };
  const client = await GatewayRpcClient.connect(profile, server);
  const secret = 'PRIVATE_POLICY_PATH_CREDENTIAL_AND_IDENTITY';
  try {
    for (const [method, reason] of [
      ['thread/agentMessage/policy/read', 'peer_policy_lease_privacy_unverified'],
      ['thread/agentMessage/policy/read', 'new_unreviewed:'+secret],
      ['thread/agentMessage/policy/save', 'peer_policy_settings_invalid'],
      ['thread/agentMessage/send', 'peer_policy_settings_invalid'],
      ['thread/agentMessage/get', 'peer_policy_settings_invalid'],
    ] as const) {
      const pending = client.request(method, { sourceThreadId: 'owned' }).catch(error => error);
      const socket = MockWebSocket.instances.at(-1)!; const sent = JSON.parse(socket.sent.at(-1)!);
      socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: sent.id, error: { code: -32034,
        message: 'AGENT_MESSAGES_REQUEST_UNCONFIRMED', data: { reason, path: secret, credential: secret } } }) });
      const error = await pending;
      if (!(error instanceof MobileRpcError)) throw new Error('Expected the original typed RPC failure');
      expect(error.data).toEqual(method.endsWith('/policy/read')
        ? { reason: reason.startsWith('new_unreviewed:') ? 'unknown' : reason } : undefined);
      expect(JSON.stringify(error.data) ?? '').not.toContain(secret);
      expect(error.code).toBe(-32034);
    }
  } finally { client.close(); }
});

describe('ownership-only new transport boundaries', () => {
  it('retains closed ownership data only for its original resume thread', async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: '2026-07-27', capabilities: { experimental: { threadOwnershipErrorsV1: true } } };
    const client = await GatewayRpcClient.connect(profile, server);
    try {
      for (const [method, data, accepted] of [
        ['thread/resume', { version: 1, reason: 'ownedElsewhere', threadId: 'owned' }, true],
        ['thread/read', { version: 1, reason: 'ownedElsewhere', threadId: 'owned' }, false],
        ['thread/resume', { version: 1, reason: 'ownedElsewhere', threadId: 'another' }, false],
        ['thread/resume', { version: 1, reason: 'ownedElsewhere', threadId: 'owned', path: 'PRIVATE_DATA_MUST_NOT_ESCAPE' }, false],
      ] as const) {
        const pending = client.request(method, { threadId: 'owned' }).catch(error => error);
        const socket = MockWebSocket.instances.at(-1)!;const sent = JSON.parse(socket.sent.at(-1)!);
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: sent.id, error: { code: -32022, message: 'not parsed', data } }) });
        const error: unknown = await pending;
        expect(error).toBeInstanceOf(MobileRpcError);
        if (!(error instanceof MobileRpcError)) throw Error('Expected original RPC error');
        expect(error.threadOwnership).toEqual(accepted ? { version: 1, reason: 'ownedElsewhere', threadId: 'owned' } : undefined);
        expect(JSON.stringify(error.threadOwnership) ?? '').not.toContain('PRIVATE_DATA_MUST_NOT_ESCAPE');
      }
    } finally { client.close(); }
  });

  it('keeps the original canonical history reads and blocks all writes, responses and other threads', async () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.initializeResult = { protocolVersion: '2026-07-27', capabilities: { experimental: { sessionAddressExpectationV1: true, threadOwnershipErrorsV1: true } } };
    const client = await GatewayRpcClient.connect(profile, server);const socket = MockWebSocket.instances.at(-1)!;
    const address = { targetId: 'original-target', workspaceId: 'original-workspace', threadId: 'owned' };
    try {
      client.expectSessionAddress(address);client.restrictToHistoryReads('owned');
      const before = socket.sent.length;
      for (const method of ['turn/start', 'turn/interrupt', 'thread/metadata/update', 'thread/agentMessage/send', 'storage/delete', 'terminal/start'])
        await expect(client.request(method, { threadId: 'owned' })).rejects.toMatchObject({ delivery: 'not-sent' });
      await expect(client.request('thread/read', { threadId: 'another' })).rejects.toMatchObject({ delivery: 'not-sent' });
      expect(() => client.respond(17, { decision: 'accept' })).toThrow();
      expect(socket.sent).toHaveLength(before);
      const pending = client.request('thread/read/indexed', { threadId: 'owned' });
      const frame = JSON.parse(socket.sent.at(-1)!);expect(frame.params.expectedSessionAddress).toEqual(address);
      socket.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} }) });await pending;
      const cleanupBegan = socket.sent.length;client.close();expect(socket.sent).toHaveLength(cleanupBegan);
    } finally { client.close(); }
  });
});


it('negotiates bound replies and preserves cancellation identity on the wire', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27',
    capabilities: { experimental: { interactionBindingV1: true } } };
  const client = await GatewayRpcClient.connect(profile, server);
  const socket = MockWebSocket.instances.at(-1)!;
  try {
    expect(JSON.parse(socket.sent[0]!).params.capabilities.experimental.interactionBindingV1).toBe(true);
    const interactionBinding = { threadId: 'thread', turnId: 'turn', questionId: 'question', appServerEpoch: 'epoch' };
    client.respondError(41, -32800, 'cancel original question', { interactionBinding });
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ jsonrpc: '2.0', id: 41,
      error: { code: -32800, message: 'cancel original question', data: { interactionBinding } } });
    client.restrictToHistoryReads('thread');
    const before = socket.sent.length;
    expect(() => client.respondError(41, -32800, 'cancel original question', { interactionBinding })).toThrow();
    expect(socket.sent).toHaveLength(before);
  } finally { client.close(); }
});

it('history-read gates accept grouped and legacy short session IDs', async () => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  MockWebSocket.initializeResult = { protocolVersion: '2026-07-27', capabilities: { experimental: {} } };
  for (const threadId of ['abcd-ef01-2345', 'Ab123']) {
    const client = await GatewayRpcClient.connect(profile, server);
    try {
      expect(() => client.restrictToHistoryReads(threadId)).not.toThrow();
      expect(() => client.restrictToHistoryReads(threadId)).not.toThrow();
    } finally { client.close(); }
  }
  const client = await GatewayRpcClient.connect(profile, server);
  try { expect(() => client.restrictToHistoryReads('abcd/ef01/2345')).toThrow(); } finally { client.close(); }
});
