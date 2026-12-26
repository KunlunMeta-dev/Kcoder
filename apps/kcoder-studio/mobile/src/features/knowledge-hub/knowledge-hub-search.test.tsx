import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { KnowledgeHubCapabilities, KnowledgeHubCapability, KnowledgeHubKnowledgeBase, KnowledgeHubSearchTestResult } from "../../../../shared/generated/contracts";
import { KnowledgeHubSearch } from "./KnowledgeHubSearch";
import { MobileKnowledgeHubApi } from "./knowledge-hub-api";
import { useKnowledgeHubFence } from "./knowledge-hub-state";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
vi.mock("react-native", () => ({
  Pressable: "Pressable", ScrollView: "ScrollView", Switch: "Switch", Text: "Text", View: "View",
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("lucide-react-native", () => ({ Check: "Check", ChevronDown: "ChevronDown", Database: "Database", Minus: "Minus", Plus: "Plus" }));
vi.mock("@/components/ui", () => ({ Button: "Button", Field: "Field" }));
vi.mock("@/theme", () => ({
  radius: {}, spacing: {}, useTheme: () => ({ colors: {} }), useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
}));
vi.mock("./KnowledgeHubParts", () => ({
  CopyCitationButton: "CopyCitationButton", FailureLine: "FailureLine", Segmented: "Segmented", kt: (key: string) => key,
}));

const kb: KnowledgeHubKnowledgeBase = {
  id: "kb", workspaceId: "w", name: "Policies", status: "active", classification: 0,
  access: { role: "viewer", canRead: true, canUpload: false, canEdit: false, canManage: false },
  stats: { documentCount: 0, chunkCount: 0, failedCount: 0, processingCount: 0, storageBytes: 0 },
  createdAt: "", updatedAt: "",
};
const enabled: KnowledgeHubCapability = { supported: true };
const stale: KnowledgeHubCapability = { supported: false, reason: "serverFeatureDisabled" };
const caps = (rewrite?: KnowledgeHubCapability): KnowledgeHubCapabilities => ({
  classificationLevels: [], limits: { maxBatchIds: 100, maxPageSize: 100, maxSearchTopK: 30, maxUploadBytes: 10000 },
  operations: { search: enabled, ...(rewrite ? { "search.queryRewrite": rewrite } : {}) },
});
const result = (revision: number): KnowledgeHubSearchTestResult => ({ connectionRevision: revision, connectionId: "c", workspaceId: "w", hits: [] });
const isCurrent = () => true;
const onFailure = vi.fn();
let renderer: ReactTestRenderer;
afterEach(async () => { if (renderer) await act(async () => renderer.unmount()); });

function fixture() {
  const request = vi.fn();
  const api = new MobileKnowledgeHubApi({ request, features: () => ({ supported: true, chat: false, queryRewrite: true }), isCurrent });
  const check = vi.fn().mockResolvedValue(null);
  function Search({ revision, capability, target = true, readFailed = false }: {
    revision: number; capability: KnowledgeHubCapability | undefined; target?: boolean; readFailed?: boolean;
  }) {
    const fence = useKnowledgeHubFence({ serverId: "target", connectionId: "c", workspaceId: "w", revision }, isCurrent, onFailure);
    return <KnowledgeHubSearch context={{ api, serverId: "target", targetName: "target", connectionId: "c", connectionRevision: revision,
      workspaceId: "w", fence, onFailure }} kb={kb} libraries={[kb]} onSelectionChange={vi.fn()}
      capabilities={caps(enabled)} kbCapabilities={readFailed ? null : caps(capability)}
      capabilityReadFailed={readFailed} supportsRewriteTarget={target} checkDeployment={check} />;
  }
  const node = (suffix: string) => renderer.root.findByProps({ testID: "knowledge-hub-search-" + suffix });
  return { request, check, Search, node };
}

it("keeps a search editable across a capability upgrade and sends rewrites only after opt-in", async () => {
  const { request, check, Search, node } = fixture();
  let resolveSearch!: (value: KnowledgeHubSearchTestResult) => void;
  request.mockReturnValueOnce(new Promise<KnowledgeHubSearchTestResult>(resolve => { resolveSearch = resolve; }))
    .mockResolvedValueOnce(result(2));
  await act(async () => { renderer = create(<Search revision={1} capability={stale} />); });
  expect(check).toHaveBeenCalledExactlyOnceWith("c", 1);
  expect(node("query-rewrite").props.disabled).toBe(true);
  await act(async () => node("query").props.onChangeText("policy"));
  await act(async () => node("run").props.onPress());
  expect(node("run").props.loading).toBe(true);
  expect(request.mock.calls[0][1]).not.toHaveProperty("queryRewrite");
  await act(async () => renderer.update(<Search revision={2} capability={enabled} />));
  await act(async () => resolveSearch(result(1)));
  expect(node("query").props.value).toBe("policy");
  expect(node("run").props.loading).toBe(false);
  expect(node("query-rewrite").props.disabled).toBe(false);
  expect(node("query-rewrite").props.value).toBe(false);
  await act(async () => node("query-rewrite").props.onValueChange(true));
  await act(async () => node("run").props.onPress());
  expect(request.mock.calls[1][1]).toMatchObject({ queryRewrite: true, query: "policy", kbIds: ["kb"] });
  expect(node("results")).toBeDefined();
});

it("shows an explicit disabled reason for a legacy target, denied library, or failed capability read", async () => {
  const { check, Search, node } = fixture();
  await act(async () => { renderer = create(<Search revision={1} capability={undefined} target={false} />); });
  expect(node("query-rewrite").props.accessibilityHint).toBe("search.rewrite_target_upgrade");
  await act(async () => renderer.update(<Search revision={1} capability={{ supported: false, reason: "roleRequired" }} />));
  expect(node("query-rewrite").props.accessibilityHint).toBe("capabilityReason.roleRequired");
  await act(async () => renderer.update(<Search revision={1} capability={undefined} readFailed />));
  expect(node("query-rewrite").props.disabled).toBe(true);
  expect(node("query-rewrite").props.accessibilityHint).toBe("search.rewrite_check_failed");
  expect(check).not.toHaveBeenCalled();
  await act(async () => node("refresh").props.onPress());
  expect(check).toHaveBeenCalledExactlyOnceWith("c", 1, true);
});

it("retains retrieval results and explains each degraded branch without raw diagnostics", async () => {
  const { request, Search, node } = fixture();
  request.mockResolvedValueOnce({ ...result(1), diagnostics: {
    vectorSkipped: true, keywordSkipped: true, rerankOutcome: "model_error", rerankError: "private-provider-error",
  } });
  await act(async () => { renderer = create(<Search revision={1} capability={enabled} />); });
  await act(async () => node("query").props.onChangeText("policy"));
  await act(async () => node("run").props.onPress());
  expect(node("results")).toBeDefined();
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-search-degradation" }).map(row => row.props.children)).toEqual([
    "retrieval.vector_skipped", "retrieval.keyword_skipped", "retrieval.rerank_model_error",
  ]);
  expect(JSON.stringify(renderer.toJSON())).not.toContain("private-provider-error");
});

it.each([
  ["forbidden", undefined], ["forbidden", "clearanceRequired"],
  ["notFound", undefined], ["sessionExpired", undefined],
])("purges displayed search results after an explicit access denial (%s / %s)", async (code, reason) => {
  const { request, Search, node } = fixture();
  request.mockResolvedValueOnce({ ...result(1), rewrittenQuery: "protected prior result" })
    .mockRejectedValueOnce(Object.assign(new Error("request failed"), {
      knowledgeHubError: { code, reason, message: "request failed" },
    }));
  await act(async () => { renderer = create(<Search revision={1} capability={enabled} />); });
  await act(async () => node("query").props.onChangeText("policy"));
  await act(async () => node("run").props.onPress());
  expect(JSON.stringify(renderer.toJSON())).toContain("protected prior result");
  await act(async () => node("run").props.onPress());
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-search-results" })).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).not.toContain("protected prior result");
});

it("keeps the previous search result while reporting a network failure", async () => {
  const { request, Search, node } = fixture();
  request.mockResolvedValueOnce({ ...result(1), rewrittenQuery: "prior authorized result" })
    .mockRejectedValueOnce(Object.assign(new Error("request failed"), {
      knowledgeHubError: { code: "unreachable", message: "request failed" },
    }));
  await act(async () => { renderer = create(<Search revision={1} capability={enabled} />); });
  await act(async () => node("query").props.onChangeText("policy"));
  await act(async () => node("run").props.onPress());
  await act(async () => node("run").props.onPress());
  expect(JSON.stringify(renderer.toJSON())).toContain("prior authorized result");
  expect(renderer.root.findAllByProps({ testID: "knowledge-hub-search-results" })).not.toHaveLength(0);
});
