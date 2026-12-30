import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronLeft } from "lucide-react-native";
import { Button } from "@/components/ui";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { knowledgeHubReadDenied, operationAvailability, type KnowledgeHubFailure } from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubCapabilities, KnowledgeHubChunk, KnowledgeHubDocument } from "../../../../shared/generated/contracts";
import { classifyMobileKnowledgeHubFailure } from "./knowledge-hub-api";
import type { KnowledgeHubViewContext } from "./knowledge-hub-view";
import { CopyCitationButton, FailureLine, LoadingLine, Notice, Segmented, StatusChip, kt } from "./KnowledgeHubParts";
import { documentWarningKeys } from "./knowledge-hub-text";

export interface FocusChunk { chunkId: string; chunkIndex: number }
type DocumentView = "preview" | "chunks";

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** A full-screen document reader: parsed-text preview and chunks with citation copy. */
export function KnowledgeHubDocumentPage({ context, document, capabilities, focus, onClose, onAccessLost }: {
  context: KnowledgeHubViewContext;
  document: KnowledgeHubDocument;
  capabilities: KnowledgeHubCapabilities | null;
  /** Opened from a citation: start on the chunk view and locate this chunk. */
  focus?: FocusChunk;
  onClose: () => void;
  onAccessLost?: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const [view, setView] = useState<DocumentView>(focus ? "chunks" : "preview");
  const [denied, setDenied] = useState<KnowledgeHubFailure | null>(null);
  const { onFailure } = context;
  const reportReadFailure = useCallback((failure: KnowledgeHubFailure) => {
    if (knowledgeHubReadDenied(failure)) {
      setDenied(failure);
      onAccessLost?.();
    }
    onFailure(failure);
  }, [onAccessLost, onFailure]);
  const readerContext = { ...context, onFailure: reportReadFailure };
  const preview = operationAvailability(capabilities, "doc.preview");
  const chunks = operationAvailability(capabilities, "chunk.read");
  const warnings = documentWarningKeys(document.warnings);
  return (
    <Modal visible animationType={Platform.OS === "web" ? "none" : "slide"} onRequestClose={onClose}
      accessibilityLabel={denied ? kt("documents.back") : document.title}>
      <View testID="knowledge-hub-document" style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.header}>
          <Pressable testID="knowledge-hub-document-back" accessibilityRole="button" accessibilityLabel={kt("documents.back")} onPress={onClose} style={styles.iconButton}>
            <ChevronLeft size={23} color={colors.text} />
          </Pressable>
          {!denied ? <Text accessibilityRole="header" numberOfLines={2} style={styles.title}>{document.title}</Text> : null}
        </View>
        {denied ? (
          <View style={styles.warnings}><FailureLine failure={denied} target={context.targetName} /></View>
        ) : (
          <>
            <View style={styles.meta}>
              <StatusChip status={document.status} />
              {document.fileName ? <Text numberOfLines={1} style={styles.metaText}>{document.fileName}</Text> : null}
              {typeof document.fileSize === "number" ? <Text style={styles.metaText}>{formatBytes(document.fileSize)}</Text> : null}
              <Text style={styles.metaText}>{kt("documents.chunk_count", { count: document.chunkCount })}</Text>
            </View>
            {document.error?.message ? <Text style={styles.error}>{document.error.message}</Text> : null}
            {warnings.length > 0 ? (
              <View style={styles.warnings}>
                {warnings.map(key => <Notice key={key} testID="knowledge-hub-document-warning" tone="warning" text={kt(key)} />)}
              </View>
            ) : null}
            <View style={styles.tabs}>
              <Segmented label={kt("documents.view_tabs")} value={view} onChange={setView} testIDPrefix="knowledge-hub-doc-view"
                options={[{ value: "preview", label: kt("documents.preview") }, { value: "chunks", label: kt("documents.chunks") }]} />
            </View>
            {view === "preview"
              ? preview.supported ? <DocumentPreview context={readerContext} docId={document.id} /> : <Text style={styles.empty}>{kt(preview.reasonKey)}</Text>
              : chunks.supported ? <DocumentChunks context={readerContext} docId={document.id} focus={focus} /> : <Text style={styles.empty}>{kt(chunks.reasonKey)}</Text>}
          </>
        )}
      </View>
    </Modal>
  );
}

function DocumentPreview({ context, docId }: { context: KnowledgeHubViewContext; docId: string }) {
  const styles = useThemedStyles(makeStyles);
  const { api, connectionId, fence, onFailure, targetName } = context;
  const [preview, setPreview] = useState<{ content: string; truncated: boolean; bytes: number } | null>(null);
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    const scope = fence();
    let current = true;
    setFailure(null);
    api.preview(connectionId, docId).then(result => {
      if (current && scope.accept(result)) setPreview(result.preview);
    }, cause => {
      if (!current || !scope.current()) return;
      const classified = classifyMobileKnowledgeHubFailure(cause);
      if (classified.kind === "scopeChanged") return;
      setFailure(classified);
      onFailure(classified);
    });
    return () => { current = false; };
  }, [api, attempt, connectionId, docId, fence, onFailure]);
  return (
    <ScrollView testID="knowledge-hub-preview" contentContainerStyle={styles.scroll}>
      {failure ? <FailureLine failure={failure} target={targetName} onRetry={() => setAttempt(value => value + 1)} />
        : !preview ? <LoadingLine label={kt("documents.preview_loading")} />
          : <>
            {preview.truncated ? <Text style={styles.metaText}>{kt("documents.preview_truncated", { size: formatBytes(preview.bytes) })}</Text> : null}
            <Text selectable style={styles.previewText}>{preview.content || kt("documents.preview_empty")}</Text>
          </>}
    </ScrollView>
  );
}

/** Pages read while locating a cited chunk; beyond this the user continues with "Load more". */
const FOCUS_PAGE_LIMIT = 10;

function DocumentChunks({ context, docId, focus }: { context: KnowledgeHubViewContext; docId: string; focus?: FocusChunk }) {
  const styles = useThemedStyles(makeStyles);
  const { api, connectionId, fence, onFailure, targetName } = context;
  const [chunks, setChunks] = useState<KnowledgeHubChunk[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null);
  const ticket = useRef(0);
  const focusPages = useRef(0);
  const scroll = useRef<ScrollViewInstance>(null);
  const [focusY, setFocusY] = useState<number | null>(null);
  const focusChunkId = focus?.chunkId;
  const load = useCallback(async (cursor: string | null) => {
    const request = ++ticket.current;
    const scope = fence();
    setLoading(true);
    setFailure(null);
    try {
      let page = cursor;
      for (;;) {
        const result = await api.listChunks({ connectionId, docId, pageSize: 50, ...(page ? { cursor: page } : {}) });
        if (request !== ticket.current || !scope.accept(result)) return;
        const append = page;
        setChunks(previous => (append && previous ? [...previous, ...result.items] : result.items));
        setNext(result.nextCursor ?? null);
        // Keep paging (bounded) until the cited chunk is loaded.
        if (!focusChunkId || result.items.some(chunk => chunk.id === focusChunkId) || !result.nextCursor) break;
        if (++focusPages.current >= FOCUS_PAGE_LIMIT) break;
        page = result.nextCursor;
      }
    } catch (cause) {
      if (request !== ticket.current || !scope.current()) return;
      const classified = classifyMobileKnowledgeHubFailure(cause);
      if (classified.kind === "scopeChanged") return;
      setFailure(classified);
      onFailure(classified);
    } finally {
      if (request === ticket.current && scope.current()) setLoading(false);
    }
  }, [api, connectionId, docId, fence, focusChunkId, onFailure]);
  useLayoutEffect(() => {
    focusPages.current = 0;
    void load(null);
    return () => { ++ticket.current; };
  }, [load]);
  useEffect(() => {
    if (focusY !== null) scroll.current?.scrollTo({ y: Math.max(0, focusY - spacing.lg), animated: false });
  }, [focusY]);
  return (
    <ScrollView ref={scroll} testID="knowledge-hub-chunks" contentContainerStyle={styles.scroll}>
      {failure ? <FailureLine failure={failure} target={targetName} onRetry={() => void load(null)} /> : null}
      {chunks === null ? (loading ? <LoadingLine label={kt("documents.chunks_loading")} /> : null)
        : chunks.length === 0 ? <Text style={styles.empty}>{kt("documents.no_chunks")}</Text>
          : chunks.map(chunk => {
            const focused = chunk.id === focusChunkId;
            return (
              <View key={chunk.id} testID={focused ? "knowledge-hub-chunk-focused" : `knowledge-hub-chunk-${chunk.index}`}
                onLayout={focused ? event => setFocusY(event.nativeEvent.layout.y) : undefined}
                style={[styles.chunk, focused && styles.chunkFocused]}>
                <View style={styles.chunkHeader}>
                  <Text style={styles.metaText}>
                    {kt("documents.chunk_index", { index: chunk.index + 1 })}
                    {chunk.sourceLocator?.page ? ` · ${kt("documents.page", { page: chunk.sourceLocator.page })}` : ""}
                    {!chunk.enabled ? ` · ${kt("documents.chunk_disabled")}` : ""}
                  </Text>
                  <CopyCitationButton handle={chunk.citationHandle} />
                </View>
                <Text selectable style={styles.chunkText}>{chunk.content}</Text>
              </View>
            );
          })}
      {next ? <Button testID="knowledge-hub-chunks-more" variant="ghost" disabled={loading} onPress={() => void load(next)}>{kt("actions.load_more")}</Button> : null}
    </ScrollView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.pageCanvas },
  header: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.sm },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  title: { flex: 1, minWidth: 0, color: colors.text, fontSize: 17, fontWeight: "600" },
  meta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm, paddingHorizontal: spacing.lg },
  metaText: { color: colors.textMuted, fontSize: 12 },
  error: { color: colors.red, fontSize: 13, paddingHorizontal: spacing.lg, paddingTop: spacing.xs },
  warnings: { paddingHorizontal: spacing.lg, gap: spacing.xs },
  tabs: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  empty: { color: colors.textMuted, fontSize: 14, textAlign: "center", padding: spacing.xl },
  scroll: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.sm },
  previewText: { color: colors.text, fontSize: 15, lineHeight: 24, padding: spacing.md, borderRadius: radius.xl, backgroundColor: colors.surface },
  chunk: { gap: spacing.xs, padding: spacing.md, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background },
  chunkFocused: { borderColor: colors.actionPrimary, backgroundColor: colors.actionTint },
  chunkHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.sm },
  chunkText: { color: colors.text, fontSize: 15, lineHeight: 23 },
});
