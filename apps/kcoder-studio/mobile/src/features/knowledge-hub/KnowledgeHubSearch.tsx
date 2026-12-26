import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { Check, ChevronDown, Database, Minus, Plus } from "lucide-react-native";
import { Button, Field } from "@/components/ui";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { clampTopK, knowledgeHubReadDenied, knowledgeHubSelection, KNOWLEDGE_HUB_MAX_TURN_KBS, searchTopKLimit, type KnowledgeHubFailure } from "../../../../shared/knowledgeHubLogic";
import type {
  KnowledgeHubCapabilities,
  KnowledgeHubKnowledgeBase,
  KnowledgeHubSearchMode,
  KnowledgeHubSearchTestResult,
} from "../../../../shared/generated/contracts";
import { classifyMobileKnowledgeHubFailure } from "./knowledge-hub-api";
import type { CheckRewriteDeployment, KnowledgeHubViewContext } from "./knowledge-hub-view";
import { CopyCitationButton, FailureLine, Segmented, kt } from "./KnowledgeHubParts";
import { retrievalNoticeKeys } from "./knowledge-hub-text";

/** Known match types are localized; a new server value is shown as sent. */
function matchTypeLabel(value: string): string {
  const label = kt(`search.match_type.${value}`);
  return label.startsWith("knowledge_hub.") ? value : label;
}

const MODES: KnowledgeHubSearchMode[] = ["hybrid", "vector", "keyword"];

/** Retrieval test: mode, result count up to the server limit and rerank; hits with scores. */
export function KnowledgeHubSearch({ context, kb, libraries, selectedKbIds, onSelectionChange, capabilities, kbCapabilities,
  capabilityReadFailed, supportsRewriteTarget, checkDeployment }: {
  context: KnowledgeHubViewContext;
  kb: KnowledgeHubKnowledgeBase;
  libraries: KnowledgeHubKnowledgeBase[];
  selectedKbIds?: readonly string[];
  onSelectionChange: (ids: string[]) => void;
  capabilities: KnowledgeHubCapabilities | null;
  kbCapabilities: KnowledgeHubCapabilities | null;
  capabilityReadFailed: boolean;
  supportsRewriteTarget: boolean;
  checkDeployment: CheckRewriteDeployment;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { api, connectionId, connectionRevision, fence, onFailure, targetName } = context;
  const { readable, selection } = knowledgeHubSelection(kb, libraries, selectedKbIds);
  const [showSources, setShowSources] = useState(false);
  const sourceNames = readable.filter(item => selection.includes(item.id)).map(item => item.name);
  const limit = searchTopKLimit(capabilities);
  const rewrite = kbCapabilities?.operations["search.queryRewrite"];
  const canSearch = kb.access.canRead && kbCapabilities?.operations.search?.supported === true;
  const supportsQueryRewrite = supportsRewriteTarget && canSearch && rewrite?.supported === true;
  const needsCheck = supportsRewriteTarget && canSearch &&
    (!rewrite || (!rewrite.supported && rewrite.reason === "serverFeatureDisabled"));
  const [deployment, setDeployment] = useState<"checking" | "checked" | "failed">("checking");
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!needsCheck) return;
    let current = true;
    setDeployment("checking");
    void checkDeployment(connectionId, connectionRevision).then(failure => {
      if (current) setDeployment(failure === null ? "checked" : "failed");
    });
    return () => { current = false; };
  }, [checkDeployment, connectionId, connectionRevision, needsCheck]);
  const rewriteHint = () => {
    if (!kb.access.canRead) return kt("capability_reason.role_required");
    if (!supportsRewriteTarget) return kt("search.rewrite_target_upgrade");
    if (retrying) return kt("search.rewrite_checking");
    if (capabilityReadFailed) return kt("search.rewrite_check_failed");
    if (!kbCapabilities) return kt("search.rewrite_checking");
    if (needsCheck) {
      if (deployment === "checking") return kt("search.rewrite_checking");
      if (deployment === "failed") return kt("search.rewrite_check_failed");
      return kt("search.rewrite_server_unavailable");
    }
    return kt(`capabilityReason.${rewrite?.reason ?? "adapterUnsupported"}`);
  };
  const canRetry = supportsRewriteTarget && kb.access.canRead &&
    (capabilityReadFailed || (needsCheck && deployment !== "checking"));
  const retryDeployment = async () => {
    const scope = fence();
    setRetrying(true);
    try {
      const failure = await checkDeployment(connectionId, connectionRevision, true);
      if (scope.current()) setDeployment(failure === null ? "checked" : "failed");
    } finally {
      setRetrying(false);
    }
  };
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<KnowledgeHubSearchMode>(
    MODES.includes(kb.retrieval?.mode as KnowledgeHubSearchMode) ? (kb.retrieval!.mode as KnowledgeHubSearchMode) : "hybrid");
  const [topK, setTopK] = useState(() => clampTopK(kb.retrieval?.topK ?? 10, limit));
  const [rerank, setRerank] = useState(kb.retrieval?.rerankEnabled ?? true);
  const [queryRewrite, setQueryRewrite] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null);
  const [result, setResult] = useState<KnowledgeHubSearchTestResult | null>(null);
  const ticket = useRef(0);
  const selectionKey = JSON.stringify(selection);
  useLayoutEffect(() => {
    setResult(null);
    setFailure(null);
    setPending(false);
    return () => { ++ticket.current; };
  }, [connectionId, connectionRevision, context.serverId, context.workspaceId, selectionKey]);
  const count = clampTopK(topK, limit);
  const rewrites = result?.queryRewrites?.length
    ? result.queryRewrites
    : result?.rewrittenQuery ? [result.rewrittenQuery] : [];
  const rewriteOutcome = result?.diagnostics?.queryRewriteOutcome;

  const run = async () => {
    const text = query.trim();
    if (!text || pending || !selection.length) return;
    const request = ++ticket.current;
    const scope = fence();
    setPending(true);
    setFailure(null);
    try {
      const response = await api.searchTest({
        connectionId, kbIds: selection, query: text, mode, topK: count, rerank,
        ...(supportsQueryRewrite && queryRewrite ? { queryRewrite: true } : {}),
      });
      if (request !== ticket.current || !scope.accept(response)) return;
      setResult(response);
    } catch (cause) {
      if (request !== ticket.current || !scope.current()) return;
      const classified = classifyMobileKnowledgeHubFailure(cause);
      if (classified.kind === "scopeChanged") return;
      if (knowledgeHubReadDenied(classified)) setResult(null);
      setFailure(classified);
      onFailure(classified);
    } finally {
      if (request === ticket.current) setPending(false);
    }
  };

  return (
    <ScrollView testID="knowledge-hub-search" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      <View>
        <Pressable testID="knowledge-hub-search-kbs" accessibilityRole="button"
          aria-expanded={showSources}
          accessibilityState={{ expanded: showSources, disabled: pending || !readable.length }}
          accessibilityLabel={kt("search.kbs_label", { names: sourceNames.join(", ") })}
          disabled={pending || !readable.length} style={styles.sourceRow} onPress={() => setShowSources(value => !value)}>
          <Database size={16} color={colors.textMuted} />
          <Text numberOfLines={1} style={styles.sourceLabel}>
            {sourceNames.length === 1 ? sourceNames[0] : kt("search.kbs_count", { count: sourceNames.length })}
          </Text>
          <ChevronDown size={16} color={colors.textMuted} />
        </Pressable>
        {showSources && (
          <View testID="knowledge-hub-search-kb-menu">
            {readable.map(item => {
              const checked = selection.includes(item.id);
              const disabled = pending || (checked ? selection.length === 1 : selection.length >= KNOWLEDGE_HUB_MAX_TURN_KBS);
              return (
                <Pressable key={item.id} testID={`knowledge-hub-search-kb-${item.id}`} accessibilityRole="checkbox"
                  accessibilityLabel={item.name} accessibilityState={{ checked, disabled }} aria-checked={checked} disabled={disabled}
                  style={[styles.sourceRow, disabled && styles.disabled]}
                  onPress={() => {
                    onSelectionChange(checked ? selection.filter(id => id !== item.id) : [...selection, item.id]);
                    setResult(null);
                    setFailure(null);
                  }}>
                  <View style={styles.sourceBox}>{checked && <Check size={14} color={colors.text} />}</View>
                  <Text numberOfLines={1} style={styles.sourceLabel}>{item.name}</Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>
      <Field testID="knowledge-hub-search-query" label={kt("search.query")} placeholder={kt("search.query_placeholder")} value={query}
        maxLength={2000} returnKeyType="search" onSubmitEditing={() => void run()} onChangeText={setQuery} />
      <Text style={styles.label}>{kt("search.mode")}</Text>
      <Segmented label={kt("search.mode")} value={mode} onChange={setMode} testIDPrefix="knowledge-hub-search-mode"
        options={MODES.map(value => ({ value, label: kt(`search.modes.${value}`) }))} />
      <View style={styles.controls}>
        <View style={styles.stepper}>
          <Text style={styles.label}>{kt("search.top_k", { limit })}</Text>
          <View style={styles.stepperRow}>
            <Pressable testID="knowledge-hub-search-topk-decrease" accessibilityRole="button" accessibilityLabel={kt("search.top_k_decrease")}
              disabled={count <= 1} onPress={() => setTopK(clampTopK(count - 1, limit))} style={[styles.stepButton, count <= 1 && styles.disabled]}>
              <Minus size={18} color={colors.text} />
            </Pressable>
            <Text testID="knowledge-hub-search-topk" accessibilityLabel={kt("search.top_k", { limit })} accessibilityValue={{ now: count, min: 1, max: limit }} style={styles.stepValue}>{count}</Text>
            <Pressable testID="knowledge-hub-search-topk-increase" accessibilityRole="button" accessibilityLabel={kt("search.top_k_increase")}
              disabled={count >= limit} onPress={() => setTopK(clampTopK(count + 1, limit))} style={[styles.stepButton, count >= limit && styles.disabled]}>
              <Plus size={18} color={colors.text} />
            </Pressable>
          </View>
        </View>
        <View style={styles.switchRow}>
          <Text style={styles.label}>{kt("search.rerank")}</Text>
          <Switch testID="knowledge-hub-search-rerank" accessibilityLabel={kt("search.rerank")} value={rerank} onValueChange={setRerank} />
        </View>
        <View style={styles.switchRow}>
          <Text style={styles.label}>{kt("search.query_rewrite")}</Text>
          <Switch testID="knowledge-hub-search-query-rewrite" accessibilityLabel={kt("search.query_rewrite")}
            accessibilityHint={supportsQueryRewrite ? kt("search.query_rewrite_hint") : rewriteHint()}
            disabled={!supportsQueryRewrite} value={supportsQueryRewrite && queryRewrite} onValueChange={setQueryRewrite} />
        </View>
      </View>
      {!supportsQueryRewrite && (
        <View style={styles.results}>
          <Text testID="knowledge-hub-rewrite-reason" accessibilityLiveRegion="polite" style={styles.summary}>{rewriteHint()}</Text>
          {canRetry && <Button testID="knowledge-hub-search-refresh" variant="ghost" loading={retrying} onPress={() => void retryDeployment()}>{kt("details.refresh_capabilities")}</Button>}
        </View>
      )}
      <Button testID="knowledge-hub-search-run" variant="primary" loading={pending} disabled={!query.trim() || !selection.length} onPress={() => void run()}>
        {pending ? kt("search.running") : kt("search.run")}
      </Button>
      {failure ? <FailureLine failure={failure} target={targetName} onRetry={() => void run()} /> : null}
      {result ? (
        <View testID="knowledge-hub-search-results" accessibilityLiveRegion="polite" style={styles.results}>
          <Text style={styles.summary}>
            {kt("search.summary", { count: result.hits.length })}
            {typeof result.tookMs === "number" ? ` · ${kt("search.took", { ms: result.tookMs })}` : ""}
          </Text>
          {rewrites.length > 0 ? (
            <View testID="knowledge-hub-search-rewrites" style={styles.results}>
              <Text style={styles.label}>{kt("search.rewritten_queries")}</Text>
              {rewrites.map((rewrite, index) => (
                <Text key={`${index}:${rewrite}`} style={styles.summary}>{index + 1}. {rewrite}</Text>
              ))}
            </View>
          ) : null}
          {rewriteOutcome && rewriteOutcome !== "ok" ? (
            <Text testID="knowledge-hub-search-rewrite-outcome" style={styles.summary}>
              {kt(`search.query_rewrite_outcome.${rewriteOutcome}`)}
            </Text>
          ) : null}
          {retrievalNoticeKeys(result.diagnostics).map(key => (
            <Text key={key} testID="knowledge-hub-search-degradation" style={styles.summary}>{kt(key)}</Text>
          ))}
          {result.hits.length === 0 ? <Text style={styles.empty}>{kt("search.no_hits")}</Text> : result.hits.map((hit, index) => (
            <View key={`${hit.chunkId}:${index}`} testID="knowledge-hub-search-hit" style={styles.hit}>
              <Text numberOfLines={2} style={styles.hitTitle}>{hit.docTitle}</Text>
              <Text style={styles.summary}>
                {selection.length > 1 && hit.kbName ? `${hit.kbName} · ` : ""}
                {kt("search.score", { score: Math.round(hit.score * 1000) / 1000 })} · {matchTypeLabel(hit.matchType)} · {kt("documents.chunk_index", { index: hit.index + 1 })}
              </Text>
              <Text numberOfLines={6} style={styles.snippet}>{hit.snippet?.text || hit.content}</Text>
              <View style={styles.hitActions}><CopyCitationButton handle={hit.citationHandle} /></View>
            </View>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.md },
  label: { color: colors.text, fontSize: 13, fontWeight: "600" },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between", gap: spacing.md },
  stepper: { gap: spacing.xs },
  stepperRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  stepButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.lg, borderWidth: 1, borderColor: colors.borderAccent, backgroundColor: colors.surfaceRaised },
  stepValue: { minWidth: 36, textAlign: "center", color: colors.text, fontSize: 16, fontWeight: "600" },
  switchRow: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.sm },
  disabled: { opacity: 0.45 },
  results: { gap: spacing.sm },
  summary: { color: colors.textMuted, fontSize: 12 },
  sourceRow: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.sm },
  sourceLabel: { flex: 1, color: colors.text, fontSize: 14 },
  sourceBox: { width: 20, height: 20, borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, alignItems: "center", justifyContent: "center" },
  empty: { color: colors.textMuted, fontSize: 14, textAlign: "center", paddingVertical: spacing.xl },
  hit: { gap: 4, padding: spacing.md, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background },
  hitTitle: { color: colors.text, fontSize: 15, fontWeight: "600" },
  snippet: { color: colors.textMuted, fontSize: 14, lineHeight: 21 },
  hitActions: { flexDirection: "row", justifyContent: "flex-end" },
});
