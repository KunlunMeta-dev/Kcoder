import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { STATUS_POLL_FAST_MS, issueKnowledgeHubFence } from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubCapabilities, KnowledgeHubDocument, KnowledgeHubKnowledgeBase } from "../../../../shared/generated/contracts";
import { KnowledgeHubDocumentPage } from "./KnowledgeHubDocumentPage";
import { KnowledgeHubDocuments } from "./KnowledgeHubDocuments";
import { MobileKnowledgeHubApi } from "./knowledge-hub-api";
import type { KnowledgeHubViewContext } from "./knowledge-hub-view";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    FlatList: ({ ListHeaderComponent, ListFooterComponent, ...props }: Record<string, unknown>) =>
      createElement("FlatList", props, ListHeaderComponent as never, ListFooterComponent as never),
    Modal: "Modal", Platform: { OS: "web" }, Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View",
    StyleSheet: { create: (styles: unknown) => styles },
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("lucide-react-native", () => ({ ChevronLeft: "ChevronLeft", FileText: "FileText" }));
vi.mock("@/components/ui", () => ({ Button: "Button", Field: "Field" }));
vi.mock("@/theme", () => ({
  radius: {}, spacing: {}, useTheme: () => ({ colors: {} }), useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
}));
vi.mock("./KnowledgeHubParts", () => ({
  CopyCitationButton: "CopyCitationButton", FailureLine: "FailureLine", LoadingLine: "LoadingLine", Notice: "Notice",
  Segmented: "Segmented", StaleNotice: "StaleNotice", StatusChip: "StatusChip", kt: (key: string) => key,
}));

const scope = { connectionId: "connection", connectionRevision: 1, workspaceId: "workspace" };
const document: KnowledgeHubDocument = {
  id: "doc", kbId: "kb", workspaceId: scope.workspaceId, title: "private-document", fileName: "private.docx",
  status: "processing", classification: 0, chunkCount: 1, sourceType: "file", createdAt: "", updatedAt: "",
};
const kb: KnowledgeHubKnowledgeBase = {
  id: "kb", workspaceId: scope.workspaceId, name: "Policies", status: "active", classification: 0,
  access: { role: "viewer", canRead: true, canUpload: false, canEdit: false, canManage: false },
  stats: { documentCount: 1, chunkCount: 1, failedCount: 0, processingCount: 1, storageBytes: 0 },
  createdAt: "", updatedAt: "",
};
const capabilities: KnowledgeHubCapabilities = {
  classificationLevels: [],
  limits: { maxBatchIds: 100, maxPageSize: 100, maxSearchTopK: 30, maxUploadBytes: 1000 },
  operations: { "doc.preview": { supported: true }, "chunk.read": { supported: true } },
};
const chunk = { id: "chunk", content: "private-first-chunk", index: 0, enabled: true, citationHandle: "private-citation" };
function failure(code: string, reason?: string) {
  return Object.assign(new Error("request failure"), { knowledgeHubError: { code, reason, message: "request failure" } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

function fixture() {
  const request = vi.fn();
  const api = new MobileKnowledgeHubApi({ request, features: () => ({ supported: true, chat: false, queryRewrite: false }), isCurrent: () => true });
  const onFailure = vi.fn();
  const context: KnowledgeHubViewContext = {
    api, serverId: "target", targetName: "Target", connectionId: scope.connectionId, connectionRevision: scope.connectionRevision,
    workspaceId: scope.workspaceId, onFailure,
    fence: () => issueKnowledgeHubFence(
      () => ({ serverId: "target", connectionId: scope.connectionId, workspaceId: scope.workspaceId, revision: scope.connectionRevision }),
      () => true, vi.fn(),
    ),
  };
  return { request, onFailure, context };
}

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  const mounted = renderer;
  renderer = undefined;
  if (mounted) await act(async () => mounted.unmount());
  vi.useRealTimers();
});
const node = (testID: string) => renderer!.root.findByProps({ testID });
const output = () => JSON.stringify(renderer!.toJSON());

it("hides the whole reader and original chunk when a later page denies access", async () => {
  const { request, context } = fixture();
  const accessLost = vi.fn();
  request.mockResolvedValueOnce({ ...scope, items: [chunk], nextCursor: "page-two" })
    .mockRejectedValueOnce(failure("forbidden", "clearanceRequired"));
  await act(async () => {
    renderer = create(<KnowledgeHubDocumentPage context={context} document={document} capabilities={capabilities}
      focus={{ chunkId: "chunk", chunkIndex: 0 }} onClose={vi.fn()} onAccessLost={accessLost} />);
  });
  expect(output()).toContain("private-first-chunk");
  await act(async () => node("knowledge-hub-chunks-more").props.onPress());
  expect(output()).not.toMatch(/private-document|private\.docx|private-first-chunk|private-citation/);
  expect(context.onFailure).toHaveBeenCalledWith(expect.objectContaining({ kind: "clearanceRequired" }));
  expect(accessLost).toHaveBeenCalledOnce();
});

it("discards a late preview reply after access was withdrawn on the other reader tab", async () => {
  const { request, context } = fixture();
  const preview = deferred<{ preview: { content: string; truncated: boolean; bytes: number } } & typeof scope>();
  request.mockReturnValueOnce(preview.promise).mockRejectedValueOnce(failure("notFound"));
  await act(async () => {
    renderer = create(<KnowledgeHubDocumentPage context={context} document={document}
      capabilities={capabilities} onClose={vi.fn()} />);
  });
  await act(async () => renderer!.root.findByProps({ testIDPrefix: "knowledge-hub-doc-view" }).props.onChange("chunks"));
  expect(context.onFailure).toHaveBeenCalledWith(expect.objectContaining({ kind: "notFound" }));
  await act(async () => preview.resolve({ ...scope, preview: { content: "private-late-preview", truncated: false, bytes: 20 } }));
  expect(output()).not.toMatch(/private-document|private-late-preview/);
});

it("clears loaded documents and rejects a late page after status polling loses the session", async () => {
  vi.useFakeTimers();
  const { request, context } = fixture();
  const page = deferred<{ items: KnowledgeHubDocument[]; nextCursor: string | null } & typeof scope>();
  const statuses = deferred<unknown>();
  const accessLost = vi.fn();
  request.mockResolvedValueOnce({ ...scope, items: [document], nextCursor: "page-two" })
    .mockReturnValueOnce(statuses.promise).mockReturnValueOnce(page.promise);
  await act(async () => {
    renderer = create(<KnowledgeHubDocuments context={context} kb={kb} capabilities={capabilities}
      active onOpen={vi.fn()} onAccessLost={accessLost} />);
  });
  expect(node("knowledge-hub-documents").props.data).toEqual([document]);
  await act(async () => { await vi.advanceTimersByTimeAsync(STATUS_POLL_FAST_MS); });
  await act(async () => node("knowledge-hub-docs-more").props.onPress());
  await act(async () => statuses.reject(failure("sessionExpired")));
  expect(context.onFailure).toHaveBeenCalledWith(expect.objectContaining({ kind: "sessionExpired" }));
  expect(accessLost).toHaveBeenCalledOnce();
  expect(node("knowledge-hub-documents").props.data).toEqual([]);
  await act(async () => page.resolve({ ...scope, items: [{ ...document, id: "late", title: "private-late-page" }], nextCursor: "page-three" }));
  expect(node("knowledge-hub-documents").props.data).toEqual([]);
  expect(renderer!.root.findAllByProps({ testID: "knowledge-hub-docs-more" })).toHaveLength(0);
});

it("keeps already loaded list rows and shows stale status on a network error", async () => {
  const { request, context } = fixture();
  const known = { ...document, status: "ready" };
  request.mockResolvedValueOnce({ ...scope, items: [known], nextCursor: "page-two" })
    .mockRejectedValueOnce(failure("unreachable"));
  await act(async () => {
    renderer = create(<KnowledgeHubDocuments context={context} kb={kb} capabilities={capabilities} active onOpen={vi.fn()} />);
  });
  await act(async () => node("knowledge-hub-docs-more").props.onPress());
  expect(node("knowledge-hub-documents").props.data).toEqual([known]);
  expect(output()).toContain("StaleNotice");
});
