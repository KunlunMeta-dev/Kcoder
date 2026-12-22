// Actual hook and pager with a deterministic hook host; not browser/native UI.
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { GatewayConnectionBudget } from "../../../../shared/gatewayConnectionBudget";
import { taskRuntimeTestHelpers } from "@/runtime/task-runtime/connectionFactory";
import { FakeClient, profile, server } from "@/runtime/task-runtime/fixture.test-support";
import { installBrowserProfileFixture } from "@/test/browser-profile-fixture";
import { PROFILE_INDEX_KEY } from "@/storage/profile-store";
import { useTaskScreen } from "./useTaskScreen";
import { listWorkspaceThreadScopes } from "@/runtime/task-runtime";

const host = vi.hoisted(() => ({
  states: [] as unknown[], refs: [] as Array<{ current: unknown }>, stateIndex: 0, refIndex: 0,
  effects: [] as Array<{ effect: () => void | (() => void); deps: unknown[] }>,
  app: {} as Record<string, unknown>,
}));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_subscribe: () => () => void, getSnapshot: () => unknown) => getSnapshot(),
  useEffect: (effect: () => void | (() => void), deps: unknown[] = []) => host.effects.push({ effect, deps }),
  useRef: (value: unknown) => { const i = host.refIndex++; return host.refs[i] ??= { current: value }; },
  useState: (value: unknown) => {
    const i = host.stateIndex++;
    if (!(i in host.states)) host.states[i] = typeof value === "function" ? (value as () => unknown)() : value;
    return [host.states[i], (update: unknown) => { host.states[i] = typeof update === "function" ? (update as (old: unknown) => unknown)(host.states[i]) : update; }];
  },
}));
vi.mock("react-native", () => ({ Alert: {}, Keyboard: { dismiss() {} }, Platform: { OS: "web" } }));
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ profileId: "profile", serverId: "server", threadId: "thread", cwd: "/fixture" }), useRouter: () => ({}), useIsFocused: () => true }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({}) }));
vi.mock("@/state/AppContext", () => ({ useApp: () => host.app }));
vi.mock("@/storage/workspace-preferences", () => ({ workspaceStateAuthorizationScope: () => "scope", loadWorkspaceState: async () => ({}), saveWorkspaceState: async () => {} }));
vi.mock("@/runtime/task-runtime", async () => ({
  ThreadListPager: (await import("@/runtime/task-runtime/threadDirectory")).ThreadListPager,
  TaskRuntime: {}, taskRuntimeRegistry: { get: () => null, remove() {} },
  listWorkspaceThreadScopes: vi.fn(async () => ({ options: [], servers: [], error: null })),
  mapThreadListScopes: (await import("@/runtime/task-runtime/threadDirectory")).mapThreadListScopes, subscribeThreadMutations: () => () => {},
}));
function renderHook() {
  host.stateIndex = 0; host.refIndex = 0; host.effects = [];
  return useTaskScreen();
}
function drawerEffect(hook: ReturnType<typeof useTaskScreen>) {
  return host.effects.find(entry => entry.deps.includes(hook.loadDrawerServer))!.effect;
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
beforeEach(() => {
  host.states = []; host.refs = [];
  installBrowserProfileFixture([{ ...profile, id: "profile" }]);
  host.app = { hydrated: true, activeProfile: { ...profile, id: "profile" }, profiles: [{ id: "profile" }], runtime: { servers: [{ ...server, id: "server" }] }, demo: false };
  vi.mocked(listWorkspaceThreadScopes).mockReset().mockResolvedValue({ options: [], servers: [], error: null });
});
afterEach(() => taskRuntimeTestHelpers.resetConnector());

it("keeps other registered histories visible when the active workspace fails, and retries only the failure", async () => {
  const calls: string[] = [];
  const discovered = { ...server, id: "server", workspacePath: "/registered" };
  vi.mocked(listWorkspaceThreadScopes).mockResolvedValue({
    options: [{ path: discovered.workspacePath, label: "Registered", kind: "workspace" }], servers: [discovered], error: null,
  });
  let offline = true;
  taskRuntimeTestHelpers.setConnector(async (_profile, _server, cwd) => {
    const client = new FakeClient([]);
    client.request = (async () => {
      if (!cwd) throw new Error("missing workspace path");
      calls.push(cwd);
      if (offline && cwd === "/fixture") throw new Error("workspace unavailable");
      return { threads: [{ id: cwd, cwd, updatedAt: 1 }] };
    }) as never;
    return client as never;
  });
  let hook = renderHook(); hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  await hook.loadDrawerProjects("server");
  hook = renderHook();
  expect(calls).toEqual(["/fixture", "/registered"]);
  expect(hook.drawerThreads.server.map(row => row.id)).toEqual(["/registered"]);
  expect(hook.drawerThreadErrors.server).toContain("workspace unavailable");
  offline = false;
  await hook.loadDrawerServer("server");
  hook = renderHook();
  expect(calls).toEqual(["/fixture", "/registered", "/fixture"]);
  expect(hook.drawerThreads.server.map(row => row.id)).toEqual(["/fixture", "/registered"]);
  expect(hook.drawerThreadErrors.server).toBeFalsy();
  hook.dismissDrawerWork();
});

it("does not publish a late page after the current account is removed", async () => {
  const response = deferred();
  const client = new FakeClient([]);
  client.request = vi.fn(async () => {
    await response.promise;
    return { threads: [{ id: "wrong-owner", updatedAt: 1 }] };
  }) as never;
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  let hook = renderHook(); hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  await vi.waitFor(() => expect(client.request).toHaveBeenCalledOnce());
  localStorage.removeItem(PROFILE_INDEX_KEY);
  response.resolve();
  await hook.loadDrawerProjects("server");
  hook = renderHook();
  expect(hook.drawerThreads.server ?? []).toEqual([]);
  expect(client.request).toHaveBeenCalledOnce();
  hook.dismissDrawerWork();
});

it("a discovery pass with no new scopes cannot block the next history page", async () => {
  const client = new FakeClient([]);
  client.request = vi.fn(async (_method, params) => params.cursor
    ? { threads: [{ id: "older", updatedAt: 1 }] }
    : { threads: [{ id: "latest", updatedAt: 2 }], nextCursor: "more" }) as never;
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  let hook = renderHook(); hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  await hook.loadDrawerProjects("server");
  expect(renderHook().drawerHasMore.server).toBe(true);
  await hook.loadDrawerServer("server", true);
  hook = renderHook();
  expect(hook.drawerThreads.server.map(row => row.id)).toEqual(["latest", "older"]);
  expect(client.request).toHaveBeenCalledTimes(2);
  expect(client.closed).toBe(true);
  hook.dismissDrawerWork();
});

it("automatically discovers registered project histories on open and waits for the fast workspace job before loading new scopes", async () => {
  let finishInitial!: (value: unknown) => void;
  const initial = new Promise(resolve => { finishInitial = resolve; });
  const calls: string[] = [];
  const discovered = { ...server, id: "server", workspacePath: "/registered-project" };
  vi.mocked(listWorkspaceThreadScopes).mockResolvedValue({
    options: [{ path: discovered.workspacePath, label: "Registered", kind: "workspace" }], servers: [discovered], error: null,
  });
  taskRuntimeTestHelpers.setConnector((async (_profile: unknown, _server: unknown, cwd: string) => {
    const client = new FakeClient([]);
    client.request = (async () => {
      calls.push(cwd);
      if (cwd === "/fixture") return await initial;
      return { threads: [{ id: "registered-thread", cwd, updatedAt: 2 }] };
    }) as never;
    return client;
  }) as never);
  let hook = renderHook(); hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  await vi.waitFor(() => expect(listWorkspaceThreadScopes).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(calls).toEqual(["/fixture"]));
  hook = renderHook();
  expect(hook.drawerWorkspaceOptions.server[0]?.path).toBe("/registered-project");
  finishInitial({ threads: [{ id: "initial-thread", cwd: "/fixture", updatedAt: 1 }] });
  await vi.waitFor(() => {
    hook = renderHook();
    expect(hook.drawerThreads.server.map(thread => thread.id)).toContain("registered-thread");
  });
  expect(calls).toEqual(["/fixture", "/registered-project"]);
  hook.dismissDrawerWork();
});

it("aborts automatic discovery on dismissal and rejects a late old directory after a new drawer session opens", async () => {
  let finishOld!: (value: unknown) => void;
  const old = new Promise(resolve => { finishOld = resolve; });
  vi.mocked(listWorkspaceThreadScopes).mockImplementationOnce(() => old as never).mockResolvedValue({
    options: [{ path: "/current-project", label: "Current", kind: "workspace" }], servers: [], error: null,
  });
  taskRuntimeTestHelpers.setConnector((async () => {
    const client = new FakeClient([]);
    client.request = vi.fn(async () => ({ threads: [] })) as never;
    return client;
  }) as never);
  let hook = renderHook(); hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  const oldJob = hook.loadDrawerProjects("server");
  await vi.waitFor(() => expect(listWorkspaceThreadScopes).toHaveBeenCalledOnce());
  const oldSignal = vi.mocked(listWorkspaceThreadScopes).mock.calls[0]![3]!.signal;
  hook.dismissDrawerWork();
  expect(oldSignal?.aborted).toBe(true);
  hook.setDrawerOpen(false); hook = renderHook(); hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  await vi.waitFor(() => {
    hook = renderHook();
    expect(hook.drawerWorkspaceOptions.server[0]?.path).toBe("/current-project");
  });
  finishOld({ options: [{ path: "/old-project", label: "Old", kind: "workspace" }], servers: [], error: null });
  await oldJob;
  hook = renderHook();
  expect(hook.drawerWorkspaceOptions.server.map(option => option.path)).toEqual(["/current-project"]);
  hook.dismissDrawerWork();
});

it("dismiss hook cancels a real pager queued in admission and blocks restart until new open", async () => {
  const budget = new GatewayConnectionBudget(1); const gate = deferred();
  const occupied = budget.run(() => gate.promise); const wire = vi.fn(async () => new FakeClient([]) as never);
  taskRuntimeTestHelpers.setConnector((p, s, cwd, channel, options) => budget.run(wire, options?.signal, options?.priority));
  let hook = renderHook(); hook.openDrawer(); hook = renderHook();
  const cleanup = drawerEffect(hook)();
  expect(hook.drawerOpen).toBe(true);
  hook.dismissDrawerWork();
  hook.openDrawer(); // An already-visible drawer is still closing, not a new open.
  await hook.loadDrawerServer("server"); await hook.loadDrawerProjects("server");
  // Dependency-driven effect rerender while animation keeps drawerOpen=true.
  hook = renderHook(); expect(drawerEffect(hook)()).toBeUndefined();
  gate.resolve(); await occupied; await Promise.resolve();
  expect(wire).not.toHaveBeenCalled();
  hook.setDrawerOpen(false); hook = renderHook(); hook.openDrawer(); hook = renderHook();
  drawerEffect(hook)();
  if (typeof cleanup === "function") cleanup(); // Old-generation cleanup after new open.
  await hook.loadDrawerServer("server");
  expect(wire).toHaveBeenCalledTimes(1);
  hook.dismissDrawerWork();
});

it("late old page and cleanup preserve a new session's loading and projection", async () => {
  let finishOld!: (value: unknown) => void; let finishNew!: (value: unknown) => void;
  const oldResult = new Promise(resolve => { finishOld = resolve; });
  const newResult = new Promise(resolve => { finishNew = resolve; });
  const oldClient = new FakeClient([]); const newClient = new FakeClient([]);
  oldClient.request = vi.fn(() => oldResult) as never;
  newClient.request = vi.fn(() => newResult) as never;
  let connects = 0;
  taskRuntimeTestHelpers.setConnector(async () => (++connects === 1 ? oldClient : newClient) as never);
  let hook = renderHook(); hook.openDrawer(); hook = renderHook();
  const oldCleanup = drawerEffect(hook)();
  const oldJob = hook.loadDrawerServer("server");
  await vi.waitFor(() => expect(oldClient.request).toHaveBeenCalledOnce());
  hook.dismissDrawerWork(); hook.setDrawerOpen(false); hook = renderHook();
  hook.openDrawer(); hook = renderHook(); drawerEffect(hook)();
  const newJob = hook.loadDrawerServer("server");
  await vi.waitFor(() => expect(newClient.request).toHaveBeenCalledOnce());
  if (typeof oldCleanup === "function") oldCleanup();
  expect(newClient.closed).toBe(false);
  finishOld({ threads: [{ id: "stale", updatedAt: 1 }] }); await oldJob;
  hook = renderHook();
  expect(hook.drawerLoading.server).toBe(true);
  expect(hook.drawerThreads.server).toBeUndefined();
  finishNew({ threads: [{ id: "current", updatedAt: 2 }] }); await newJob;
  hook = renderHook();
  expect(hook.drawerLoading.server).toBe(false);
  expect(hook.drawerThreads.server.map(thread => thread.id)).toEqual(["current"]);
  hook.dismissDrawerWork();
});
