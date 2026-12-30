import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { KnowledgeHubChatMessage, KnowledgeHubChatSession, KnowledgeHubChatSessionListResult, KnowledgeHubKnowledgeBase } from "../../../../shared/generated/contracts";
import { MobileKnowledgeHubApi, type KnowledgeHubTransport } from "./knowledge-hub-api";
import { knowledgeHubChatStore as store, routeKnowledgeHubNotification, useKnowledgeHubFence } from "./knowledge-hub-state";
import { KnowledgeHubChat } from "./KnowledgeHubChat";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
vi.mock("react-native", () => ({
  Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", TextInput: "TextInput", View: "View",
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("lucide-react-native", () => ({
  ArrowUp: "ArrowUp", ChevronDown: "ChevronDown", MessageSquarePlus: "MessageSquarePlus", Square: "Square", Trash2: "Trash2",
}));
vi.mock("@/components/ui", () => ({ Button: "Button" }));
vi.mock("@/components/keyboard-safe-view", () => ({ KeyboardSafeView: "KeyboardSafeView" }));
vi.mock("@/theme", () => ({
  radius: {}, spacing: {}, useTheme: () => ({ colors: {} }), useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
}));
vi.mock("./KnowledgeHubDocuments", () => ({ useAppActive: () => true, formatDate: () => "" }));
vi.mock("./KnowledgeHubAnswer", async () => {
  const { createElement } = await import("react");
  return {
    KnowledgeHubAnswer: ({ footer, ...props }: { footer?: ReactNode }) => createElement("KnowledgeHubAnswer", props, footer),
    KnowledgeHubQuestion: "KnowledgeHubQuestion",
  };
});
vi.mock("./KnowledgeHubParts", () => ({
  Sheet: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? <>{children}</> : null,
  FailureLine: "FailureLine", LoadingLine: "LoadingLine", Notice: "Notice", kt: (key: string) => key,
}));

const kb: KnowledgeHubKnowledgeBase = {
  id: "kb", workspaceId: "w1", name: "Policies", status: "active", classification: 0,
  access: { role: "viewer", canRead: true, canUpload: false, canEdit: false, canManage: false },
  stats: { documentCount: 0, chunkCount: 0, failedCount: 0, processingCount: 0, storageBytes: 0 },
  createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
};
const session = (id: string): KnowledgeHubChatSession => ({
  id, title: id, workspaceId: "w1", kbIds: [kb.id], running: false,
  createdAt: kb.createdAt, updatedAt: kb.updatedAt,
});
const page = (connectionId: string, items: KnowledgeHubChatSession[], nextCursor: string | null): KnowledgeHubChatSessionListResult => ({
  connectionId, items, workspaceId: "w1", connectionRevision: 1, nextCursor,
});
const isCurrent = () => true;
const onFailure = vi.fn();

it("loads and deduplicates older sessions and discards a pending page across target changes", async () => {
  const first = Array.from({ length: 50 }, (_, index) => session(`s-${index + 1}`));
  let resolveOldPage!: (result: KnowledgeHubChatSessionListResult) => void;
  const oldPage = new Promise<KnowledgeHubChatSessionListResult>(resolve => { resolveOldPage = resolve; });
  const request = vi.fn().mockResolvedValueOnce(page("c1", first, "older"))
    .mockResolvedValueOnce(page("c1", [first[49], session("s-51")], "oldest"))
    .mockReturnValueOnce(oldPage)
    .mockResolvedValueOnce(page("c2", [session("current")], null));
  const api = new MobileKnowledgeHubApi({ request, isCurrent, features: () => ({ supported: true, chat: true }) });
  function Screen({ serverId, connectionId }: { serverId: string; connectionId: string }) {
    const fence = useKnowledgeHubFence({ serverId, connectionId, workspaceId: "w1", revision: 1 }, isCurrent, onFailure);
    return <KnowledgeHubChat context={{ api, serverId, connectionId, connectionRevision: 1, workspaceId: "w1", fence, targetName: serverId, onFailure }}
      kb={kb} onOpenCitation={vi.fn()} />;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<Screen serverId="ssh-1" connectionId="c1" />); });
  const node = (testID: string) => renderer.root.findByProps({ testID });
  const rows = (id: string) => renderer.root.findAllByProps({ testID: `knowledge-hub-chat-session-${id}` });
  const open = () => node("knowledge-hub-chat-sessions").props.onPress();
  const more = () => node("knowledge-hub-chat-sessions-more");
  await act(async () => { open(); });
  const press = more().props.onPress;
  await act(async () => { press(); press(); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith("knowledgeHub/session/list", { connectionId: "c1", pageSize: 50, cursor: "older" }, expect.anything());
  expect(rows("s-50")).toHaveLength(1);
  expect(rows("s-51")).toHaveLength(1);

  await act(async () => { more().props.onPress(); });
  expect(more().props.disabled).toBe(true);
  await act(async () => { renderer.update(<Screen serverId="ssh-2" connectionId="c2" />); });
  await act(async () => { resolveOldPage(page("c1", [session("stale")], "stale-cursor")); });
  expect(request).toHaveBeenCalledTimes(4);
  expect(rows("stale")).toHaveLength(0);
  expect(rows("s-51")).toHaveLength(0);
  expect(rows("current")).toHaveLength(1);
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-chat-sessions-more" })).toHaveLength(0);
  expect(onFailure).not.toHaveBeenCalled();
  await act(async () => { renderer.unmount(); });
});

const message = (id: string, role: "user" | "assistant", content: string, status: KnowledgeHubChatMessage["status"] = "complete"): Omit<KnowledgeHubChatMessage, "sessionId"> => ({
  id, role, content, status, references: [], createdAt: kb.createdAt,
});

function conversation(request: (...args: Parameters<KnowledgeHubTransport["request"]>) => Promise<unknown>, id: string) {
  const serverId = `target-${id}`;
  const connectionId = `connection-${id}`;
  const sessionId = `session-${id}`;
  const context = { serverId, connectionId, workspaceId: "w1", connectionRevision: 1, targetName: serverId };
  const api = new MobileKnowledgeHubApi({
    request: <T,>(...args: Parameters<KnowledgeHubTransport["request"]>) => request(...args) as Promise<T>,
    isCurrent, features: () => ({ supported: true, chat: true }),
  });
  const report = vi.fn();
  store.rememberSession(`${serverId}\u0000${connectionId}\u0000w1`, sessionId);
  const history = (items: Omit<KnowledgeHubChatMessage, "sessionId">[], nextCursor: string | null = null) => ({
    ...context, sessionId, items: items.map(item => ({ ...item, sessionId })), nextCursor,
  });
  const sessions = page(connectionId, [session(sessionId)], null);
  const stream = (seq: number, event: Record<string, unknown>) => routeKnowledgeHubNotification(serverId, {
    method: "knowledgeHub/chat/event", params: { connectionId, sessionId, streamId: "stream", seq, event },
  });
  function Screen({ retrySupported = false }: { retrySupported?: boolean }) {
    const fence = useKnowledgeHubFence({ serverId, connectionId, workspaceId: "w1", revision: 1 }, isCurrent, report);
    return <KnowledgeHubChat context={{ ...context, api, fence, onFailure: report }} kb={kb} onOpenCitation={vi.fn()} retrySupported={retrySupported} />;
  }
  return { Screen, history, sessions, sessionId, connectionId, serverId, stream };
}

it("only retries an advertised failed answer using the original question and the same ID", async () => {
  const request = vi.fn();
  const fixture = conversation(request, "retry");
  request.mockImplementation(async (method: string) => {
    if (method.endsWith("/list")) return fixture.sessions;
    if (method.endsWith("/messages")) return fixture.history([message("question", "user", "Original question"), message("answer", "assistant", "", "failed")]);
    if (method.endsWith("/start")) return { ...fixture.history([]), active: true, streamId: "stream" };
    throw Error(method);
  });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<fixture.Screen />); });
  const retry = () => renderer.root.findAllByProps({ testID: "knowledge-hub-chat-retry-answer" });
  expect(retry()).toHaveLength(0);
  await act(async () => renderer.update(<fixture.Screen retrySupported />));
  expect(retry()).toHaveLength(1);
  await act(async () => retry()[0].props.onPress());
  expect(request).toHaveBeenCalledWith("knowledgeHub/chat/start", {
    connectionId: fixture.connectionId, sessionId: fixture.sessionId, query: "Original question", retryMessageId: "answer",
  }, expect.anything());
  expect(JSON.stringify(renderer.toJSON()).match(/Original question/g)).toHaveLength(1);
  await act(async () => renderer.unmount());
});

it("discards live and cached answers after revocation and ignores an older in-flight page", async () => {
  const request = vi.fn();
  const fixture = conversation(request, "revocation");
  let resolvePage!: (page: ReturnType<typeof fixture.history>) => void;
  const earlier = new Promise<ReturnType<typeof fixture.history>>(resolve => { resolvePage = resolve; });
  request.mockImplementation(async (method: string, params: { before?: string }) => {
    if (method.endsWith("/list")) return fixture.sessions;
    if (method.endsWith("/messages")) return params.before ? earlier : fixture.history([message("old", "assistant", "stale saved answer")], "earlier");
    if (method.endsWith("/detach")) return { detached: true, streamId: "stream" };
    throw Error(method);
  });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<fixture.Screen />); });
  const key = [fixture.serverId, fixture.connectionId, fixture.sessionId].join("\u0000");
  await act(async () => {
    store.begin({ connectionId: fixture.connectionId, sessionId: fixture.sessionId, serverId: fixture.serverId, workspaceId: "w1", question: null });
    store.bind(key, "stream");
    fixture.stream(1, { kind: "answer", delta: "stale live answer" });
  });
  const visible = () => JSON.stringify(renderer.toJSON());
  expect(visible()).toContain("stale saved answer");
  expect(visible()).toContain("stale live answer");
  await act(async () => renderer.root.findByProps({ testID: "knowledge-hub-chat-load-earlier" }).props.onPress());
  await act(async () => { fixture.stream(1, { kind: "interrupted", error: { code: "forbidden", message: "Access changed", retryable: false } }); });
  await act(async () => resolvePage(fixture.history([message("older", "assistant", "stale late page")])));
  expect(visible()).not.toMatch(/stale (saved answer|live answer|late page)/);
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-chat-stop" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-chat-interrupted" })).toHaveLength(0);
  expect(store.get(key)).toBeNull();
  await act(async () => renderer.unmount());
});

it("reconciles a replay gap with saved messages without re-sending the question", async () => {
  const request = vi.fn();
  const fixture = conversation(request, "replay");
  let read = 0;
  request.mockImplementation(async (method: string) => {
    if (method.endsWith("/list")) return fixture.sessions;
    if (method.endsWith("/messages")) return ++read === 1
      ? fixture.history([message("streaming", "assistant", "untrusted streaming answer", "streaming")])
      : fixture.history([message("saved", "assistant", "authorized saved answer")]);
    if (method.endsWith("/attach")) throw { knowledgeHubError: { code: "conflict", reason: "replay_unavailable", message: "Replay expired" } };
    throw Error(method);
  });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<fixture.Screen />); });
  const methods = request.mock.calls.map(call => call[0]);
  expect(methods.filter(method => method === "knowledgeHub/session/messages")).toHaveLength(2);
  expect(methods.filter(method => method === "knowledgeHub/chat/attach")).toHaveLength(1);
  expect(methods).not.toContain("knowledgeHub/chat/start");
  expect(JSON.stringify(renderer.toJSON())).toContain("authorized saved answer");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("untrusted streaming answer");
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-chat-stop" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});
