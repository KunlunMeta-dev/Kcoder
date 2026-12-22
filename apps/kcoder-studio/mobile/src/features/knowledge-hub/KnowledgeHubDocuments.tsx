import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { FileText } from "lucide-react-native";
import { Button, Field } from "@/components/ui";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  classificationLabel,
  isTerminalDocumentStatus,
  knowledgeHubReadDenied,
  mergeDocumentStatuses,
  statusPollDelay,
  statusPollIds,
  type KnowledgeHubFailure,
} from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubCapabilities, KnowledgeHubDocument, KnowledgeHubKnowledgeBase } from "../../../../shared/generated/contracts";
import { classifyMobileKnowledgeHubFailure } from "./knowledge-hub-api";
import type { KnowledgeHubViewContext } from "./knowledge-hub-view";
import { FailureLine, LoadingLine, StaleNotice, StatusChip, kt } from "./KnowledgeHubParts";

const PAGE_SIZE = 50;

/** Whether the app is in the foreground; status polling runs only while it is. */
export function useAppActive(): boolean {
  const [active, setActive] = useState(() => AppState.currentState !== "background" && AppState.currentState !== "inactive");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", state => setActive(state === "active"));
    return () => subscription.remove();
  }, []);
  return active;
}

export function formatDate(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : value;
}

/** Documents of one knowledge base with bounded parsing-status polling (design §3.6). */
export function KnowledgeHubDocuments({ context, kb, capabilities, active, onOpen, onAccessLost }: {
  context: KnowledgeHubViewContext;
  kb: KnowledgeHubKnowledgeBase;
  capabilities: KnowledgeHubCapabilities | null;
  /** This tab is shown; polling also requires the app to be in the foreground. */
  active: boolean;
  onOpen: (document: KnowledgeHubDocument) => void;
  onAccessLost?: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { api, connectionId, fence, onFailure, targetName } = context;
  const [documents, setDocuments] = useState<KnowledgeHubDocument[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<{ failure: KnowledgeHubFailure; at: number } | null>(null);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [pollPaused, setPollPaused] = useState(false);
  const [pollGeneration, setPollGeneration] = useState(0);
  const ticket = useRef(0);
  const readEpoch = useRef(0);
  const latest = useRef<KnowledgeHubDocument[]>([]);
  useLayoutEffect(() => () => { ++readEpoch.current; }, []);
  useLayoutEffect(() => { latest.current = documents ?? []; });
  const visible = useAppActive() && active;
  const maxBatch = capabilities?.limits.maxBatchIds ?? 50;
  const pageSize = Math.min(PAGE_SIZE, capabilities?.limits.maxPageSize || PAGE_SIZE);

  const reportReadFailure = useCallback((failure: KnowledgeHubFailure) => {
    if (knowledgeHubReadDenied(failure)) {
      ++readEpoch.current;
      ++ticket.current;
      latest.current = [];
      setDocuments(null);
      setNext(null);
      setLoading(false);
      setPollPaused(true);
      onAccessLost?.();
    }
    setFailure({ failure, at: Date.now() });
    onFailure(failure);
  }, [onAccessLost, onFailure]);

  const load = useCallback(async (cursor: string | null) => {
    const request = ++ticket.current;
    const epoch = readEpoch.current;
    const scope = fence();
    setLoading(true);
    try {
      const result = await api.listDocs({ connectionId, kbId: kb.id, pageSize, ...(cursor ? { cursor } : {}), ...(query ? { query } : {}) });
      if (request !== ticket.current || !scope.accept(result)) return;
      setDocuments(previous => (cursor && previous ? [...previous, ...result.items] : result.items));
      setNext(result.nextCursor ?? null);
      setFailure(null);
      setPollPaused(false);
    } catch (cause) {
      if (epoch !== readEpoch.current || !scope.current()) return;
      const classified = classifyMobileKnowledgeHubFailure(cause);
      if (classified.kind === "scopeChanged" ||
        (request !== ticket.current && !knowledgeHubReadDenied(classified))) return;
      reportReadFailure(classified);
    } finally {
      if (request === ticket.current && scope.current()) setLoading(false);
    }
  }, [api, connectionId, fence, kb.id, pageSize, query, reportReadFailure]);

  useLayoutEffect(() => {
    void load(null);
    return () => { ++ticket.current; };
  }, [load]);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 300);
    return () => clearTimeout(timer);
  }, [filter]);

  const hasPending = (documents ?? []).some(document => !isTerminalDocumentStatus(document.status));
  useEffect(() => {
    if (!visible || !hasPending || pollPaused) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    let round = 0;
    const schedule = () => {
      const delay = statusPollDelay(Date.now() - started);
      if (delay === null) { setPollPaused(true); return; }
      timer = setTimeout(async () => {
        const ids = statusPollIds(latest.current, maxBatch, round++);
        if (!ids.length || cancelled) return;
        const scope = fence();
        const epoch = readEpoch.current;
        try {
          const result = await api.statusBatch(connectionId, ids);
          if (cancelled || epoch !== readEpoch.current || !scope.accept(result)) return;
          const warningsById = new Map(result.items.map(item => [item.id, item.warnings]));
          setDocuments(previous => previous ? mergeDocumentStatuses(previous, result.items, result.missing).map(document =>
            warningsById.has(document.id) ? { ...document, warnings: warningsById.get(document.id) } : document) : previous);
          schedule();
        } catch (cause) {
          if (cancelled || epoch !== readEpoch.current || !scope.current()) return;
          const classified = classifyMobileKnowledgeHubFailure(cause);
          if (classified.kind === "scopeChanged") return;
          // A failed poll stops polling; the user retries explicitly.
          setPollPaused(true);
          reportReadFailure(classified);
        }
      }, delay);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, connectionId, fence, hasPending, maxBatch, pollGeneration, pollPaused, reportReadFailure, visible]);

  const retry = () => { setPollGeneration(value => value + 1); void load(null); };
  const levels = capabilities?.classificationLevels;
  const staleProjection = failure && documents !== null && failure.failure.kind === "unreachable";

  return (
    <FlatList
      testID="knowledge-hub-documents"
      data={documents ?? []}
      keyExtractor={item => item.id}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      ListHeaderComponent={
        <View style={styles.header}>
          <Field testID="knowledge-hub-doc-filter" accessibilityLabel={kt("documents.filter")} placeholder={kt("documents.filter")}
            value={filter} maxLength={200} autoCapitalize="none" autoCorrect={false} onChangeText={setFilter} />
          {documents !== null ? <Text style={styles.count}>{kt("documents.count", { count: kb.stats.documentCount })}</Text> : null}
          {staleProjection ? <StaleNotice failedAt={failure.at} onRetry={retry} retrying={loading} />
            : failure ? <FailureLine failure={failure.failure} target={targetName} onRetry={retry} retrying={loading} /> : null}
          {pollPaused && !failure && hasPending ? (
            <View testID="knowledge-hub-poll-paused" style={styles.paused}>
              <Text style={styles.pausedText}>{kt("documents.poll_paused")}</Text>
              <Button variant="ghost" onPress={retry}>{kt("actions.refresh")}</Button>
            </View>
          ) : null}
          {documents === null && loading ? <LoadingLine label={kt("documents.loading")} /> : null}
          {documents !== null && documents.length === 0 ? (
            <Text testID="knowledge-hub-docs-empty" style={styles.empty}>{query ? kt("documents.no_matches") : kt("documents.empty")}</Text>
          ) : null}
        </View>
      }
      renderItem={({ item }) => (
        <Pressable testID={`knowledge-hub-doc-${item.id}`} accessibilityRole="button"
          accessibilityLabel={kt("documents.open", { title: item.title, status: kt(`doc_status.${item.status}`) })}
          onPress={() => onOpen(item)} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
          <FileText size={18} color={colors.textMuted} style={styles.rowIcon} />
          <View style={styles.rowCopy}>
            <Text numberOfLines={2} style={styles.title}>{item.title}</Text>
            <Text numberOfLines={1} style={styles.meta}>{formatDate(item.updatedAt)}{item.fileType ? ` · ${item.fileType.toUpperCase()}` : ""}</Text>
            <View style={styles.facts}>
              <StatusChip status={item.status} />
              <Text style={styles.meta}>{classificationLabel(levels, item.classification)}</Text>
              <Text style={styles.meta}>{kt("documents.chunk_count", { count: item.chunkCount })}</Text>
            </View>
            {item.error?.message ? <Text numberOfLines={2} style={styles.error}>{item.error.message}</Text> : null}
            {item.warnings?.length ? <Text testID="knowledge-hub-doc-warning-summary" style={styles.meta}>{kt("documents.warning_summary")}</Text> : null}
          </View>
        </Pressable>
      )}
      ListFooterComponent={next ? (
        <Button testID="knowledge-hub-docs-more" variant="ghost" disabled={loading} onPress={() => void load(next)}>{kt("actions.load_more")}</Button>
      ) : undefined}
    />
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.sm },
  header: { gap: spacing.sm, paddingBottom: spacing.xs },
  count: { color: colors.textMuted, fontSize: 12 },
  paused: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  pausedText: { flex: 1, minWidth: 0, color: colors.textMuted, fontSize: 13 },
  empty: { color: colors.textMuted, fontSize: 14, textAlign: "center", paddingVertical: spacing.xl },
  row: { flexDirection: "row", alignItems: "flex-start", gap: spacing.md, padding: spacing.md, borderRadius: radius.xl, backgroundColor: colors.surface },
  pressed: { opacity: 0.72 },
  rowIcon: { marginTop: 2 },
  rowCopy: { flex: 1, minWidth: 0, gap: 4 },
  title: { color: colors.text, fontSize: 15, fontWeight: "500", lineHeight: 21 },
  meta: { color: colors.textMuted, fontSize: 12 },
  facts: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm },
  error: { color: colors.red, fontSize: 12, lineHeight: 17 },
});
