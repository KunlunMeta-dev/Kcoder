import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { KnowledgeHubChatSession, KnowledgeHubChatSessionListResult, KnowledgeHubKnowledgeBase } from "../../../../shared/generated/contracts";
import { MobileKnowledgeHubApi } from "./knowledge-hub-api";
import { useKnowledgeHubFence } from "./knowledge-hub-state";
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
vi.mock("./KnowledgeHubAnswer", () => ({ KnowledgeHubAnswer: "KnowledgeHubAnswer", KnowledgeHubQuestion: "KnowledgeHubQuestion" }));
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
