import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronLeft, ChevronRight, Database, KeyRound } from "lucide-react-native";
import { Button, Field } from "@/components/ui";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  KNOWLEDGE_HUB_CONNECTION_FAILURES,
  classificationLabel,
  knowledgeHubReadDenied,
  operationAvailability,
  viewScopeOf,
  type KnowledgeHubFailure,
} from "../../../../shared/knowledgeHubLogic";
import type {
  KnowledgeHubCapabilities,
  KnowledgeHubChatReference,
  KnowledgeHubConnection,
  KnowledgeHubDocument,
  KnowledgeHubKnowledgeBase,
} from "../../../../shared/generated/contracts";
import { classifyMobileKnowledgeHubFailure, type KnowledgeHubTargetFeatures, type MobileKnowledgeHubApi } from "./knowledge-hub-api";
import { useKnowledgeHubFence } from "./knowledge-hub-state";
import { FailureLine, LoadingLine, Notice, Segmented, StaleNotice, kt } from "./KnowledgeHubParts";
import { KnowledgeHubDocuments } from "./KnowledgeHubDocuments";
import { KnowledgeHubDocumentPage, type FocusChunk } from "./KnowledgeHubDocumentPage";
import { KnowledgeHubSearch } from "./KnowledgeHubSearch";
import { KnowledgeHubChat } from "./KnowledgeHubChat";
import type { CitationOpenResult } from "./KnowledgeHubAnswer";
import type { CheckRewriteDeployment, KnowledgeHubViewContext } from "./knowledge-hub-view";

type KbTab = "documents" | "search" | "chat";

/** One signed-in connection and workspace: the knowledge base list and one opened base. */
export function KnowledgeHubConnectionView({ api, serverId, targetName, connection, features, capabilitiesRefresh, checkDeployment, isTargetCurrent, back, onConnectionsStale, onRelogin }: {
  api: MobileKnowledgeHubApi;
  serverId: string;
  targetName: string;
  connection: KnowledgeHubConnection;
  features: KnowledgeHubTargetFeatures;
  capabilitiesRefresh: number;
  checkDeployment: CheckRewriteDeployment;
  isTargetCurrent: () => boolean;
  back: { current: (() => boolean) | null };
  onConnectionsStale: () => void;
  onRelogin: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const stale = useRef(onConnectionsStale);
  useLayoutEffect(() => { stale.current = onConnectionsStale; });
  const fence = useKnowledgeHubFence(viewScopeOf(serverId, connection), isTargetCurrent, () => stale.current());
  const active = connection.state === "active";
  const [capabilities, setCapabilities] = useState<KnowledgeHubCapabilities | null>(null);
  const [kbs, setKbs] = useState<{ items: KnowledgeHubKnowledgeBase[]; next: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<{ failure: KnowledgeHubFailure; at: number } | null>(null);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchSelections, setSearchSelections] = useState(() => new Map<string, string[]>());
  const [tab, setTab] = useState<KbTab>("documents");
  const [opened, setOpened] = useState<{ document: KnowledgeHubDocument; focus?: FocusChunk } | null>(null);
  const ticket = useRef(0);
  const documentTicket = useRef(0);
  const connectionEpoch = useRef(0);
  const invalidateDocument = useCallback(() => { ++documentTicket.current; }, []);
  const closeDocument = useCallback(() => {
    invalidateDocument();
    setOpened(null);
  }, [invalidateDocument]);
  const dropConnectionContent = useCallback(() => {
    ++ticket.current;
    ++connectionEpoch.current;
    closeDocument();
    setKbs(null);
    setSelectedId(null);
    setLoading(false);
  }, [closeDocument]);
  const discardSelectedDocument = useCallback(() => {
    invalidateDocument();
    setOpened(previous => previous?.document.kbId === selectedId ? null : previous);
  }, [invalidateDocument, selectedId]);
  useLayoutEffect(() => {
    if (!active) dropConnectionContent();
    return invalidateDocument;
  }, [active, dropConnectionContent, invalidateDocument]);

  const onFailure = useCallback((classified: KnowledgeHubFailure) => {
    const sessionDenied = classified.kind === "sessionExpired" || classified.kind === "connectionMissing" ||
      classified.kind === "passwordChangeRequired" || classified.kind === "accountDisabled";
    if (sessionDenied) {
      dropConnectionContent();
      setFailure({ failure: classified, at: Date.now() });
    }
    if (sessionDenied || KNOWLEDGE_HUB_CONNECTION_FAILURES.has(classified.kind)) stale.current();
  }, [dropConnectionContent]);
  const context: KnowledgeHubViewContext = {
    api, serverId, connectionId: connection.connectionId, connectionRevision: connection.revision,
    workspaceId: connection.activeWorkspaceId ?? "", targetName, fence, onFailure,
  };

  const loadKbs = useCallback(async (cursor: string | null) => {
    const request = ++ticket.current;
    const epoch = connectionEpoch.current;
    const scope = fence();
    setLoading(true);
    try {
      const result = await api.listKbs({ connectionId: connection.connectionId, pageSize: 100, ...(cursor ? { cursor } : {}), ...(query ? { query } : {}) });
      if (request !== ticket.current || !scope.accept(result)) return;
      setKbs(previous => ({ items: cursor && previous ? [...previous.items, ...result.items] : result.items, next: result.nextCursor ?? null }));
      setFailure(null);
    } catch (cause) {
      if (epoch !== connectionEpoch.current || !scope.current()) return;
      const classified = classifyMobileKnowledgeHubFailure(cause);
      if (classified.kind === "scopeChanged" ||
        (request !== ticket.current && !knowledgeHubReadDenied(classified))) return;
      if (knowledgeHubReadDenied(classified)) dropConnectionContent();
      setFailure({ failure: classified, at: Date.now() });
      onFailure(classified);
    } finally {
      if (request === ticket.current && scope.current()) setLoading(false);
    }
  }, [api, connection.connectionId, dropConnectionContent, fence, onFailure, query]);

  useEffect(() => { if (active) void loadKbs(null); }, [active, connection.revision, loadKbs]);
  useEffect(() => {
    if (!active) return;
    const scope = fence();
    const epoch = connectionEpoch.current;
    let live = true;
    api.capabilities(connection.connectionId).then(result => {
      if (live && epoch === connectionEpoch.current && scope.accept(result)) setCapabilities(result.capabilities);
    }, cause => {
      if (!live || epoch !== connectionEpoch.current || !scope.current()) return;
      const failure = classifyMobileKnowledgeHubFailure(cause);
      if (!knowledgeHubReadDenied(failure)) return;
      dropConnectionContent();
      setFailure({ failure, at: Date.now() });
      onFailure(failure);
    });
    return () => { live = false; };
  }, [active, api, capabilitiesRefresh, connection.connectionId, connection.revision, dropConnectionContent, fence, onFailure]);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 300);
    return () => clearTimeout(timer);
  }, [filter]);

  // The header and Android back close the document, then the knowledge base, then the screen.
  useLayoutEffect(() => {
    back.current = () => {
      if (opened) { closeDocument(); return true; }
      if (selectedId) { setSelectedId(null); return true; }
      return false;
    };
    return () => { back.current = null; };
  }, [back, closeDocument, opened, selectedId]);

  /** Open a cited chunk in this connection and workspace; the target authorizes the read again. */
  const openCitation = useCallback(async (reference: KnowledgeHubChatReference): Promise<CitationOpenResult> => {
    const request = ++documentTicket.current;
    const scope = fence();
    try {
      const resolved = await api.resolveCitation(reference.citationHandle);
      if (request !== documentTicket.current || !scope.current()) return { opened: false, reason: "failed" };
      const citation = resolved.citation;
      if (!resolved.available || !citation) return { opened: false, reason: citationReason(resolved.reason ?? null) };
      if (resolved.connectionId !== connection.connectionId || resolved.workspaceId !== connection.activeWorkspaceId)
        return { opened: false, reason: "otherSource" };
      const document = await api.readDoc(connection.connectionId, citation.docId);
      if (request !== documentTicket.current || !scope.accept(document)) return { opened: false, reason: "failed" };
      setOpened({ document: document.document, focus: { chunkId: citation.chunkId, chunkIndex: citation.chunkIndex } });
      return { opened: true };
    } catch (cause) {
      if (request !== documentTicket.current || !scope.current()) return { opened: false, reason: "failed" };
      const classified = classifyMobileKnowledgeHubFailure(cause);
      onFailure(classified);
      return { opened: false, reason: citationReason(classified.kind) };
    }
  }, [api, connection.activeWorkspaceId, connection.connectionId, fence, onFailure]);

  const items = kbs?.items ?? [];
  const selected = items.find(item => item.id === selectedId) ?? null;
  const levels = capabilities?.classificationLevels;

  return (
    <View style={styles.root} testID="knowledge-hub-connection">
      {connection.state === "reloginRequired" ? (
        <View testID="knowledge-hub-relogin-banner" style={styles.banner}>
          <KeyRound size={16} color={colors.yellow} />
          <Text style={styles.bannerText}>{kt("relogin.banner")}</Text>
          <Button testID="knowledge-hub-relogin" variant="secondary" onPress={onRelogin}>{kt("relogin.action")}</Button>
        </View>
      ) : null}
      {connection.state === "incompatible" ? <View style={styles.padded}><Notice tone="warning" text={kt("incompatible")} /></View> : null}
      {selected ? (
        <KnowledgeHubKbPanel key={selected.id} context={context} kb={selected} libraries={items}
          searchSelection={searchSelections.get(selected.id)}
          onSearchSelectionChange={ids => setSearchSelections(previous => new Map(previous).set(selected.id, ids))}
          tab={tab} onTab={setTab} baseCapabilities={capabilities} checkDeployment={checkDeployment}
          connectionActive={active} features={features} capabilitiesRefresh={capabilitiesRefresh} onBack={() => setSelectedId(null)}
          onOpenDocument={document => { invalidateDocument(); setOpened({ document }); }} onOpenCitation={openCitation}
          onDocumentsDenied={discardSelectedDocument} />
      ) : (
        <FlatList
          testID="knowledge-hub-kb-list"
          data={items}
          keyExtractor={item => item.id}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            <View style={styles.listHeader}>
              <Field testID="knowledge-hub-kb-filter" accessibilityLabel={kt("kbs.filter")} placeholder={kt("kbs.filter")} value={filter}
                maxLength={200} autoCapitalize="none" autoCorrect={false} editable={active || kbs !== null} onChangeText={setFilter} />
              {failure ? (failure.failure.kind === "unreachable" && kbs
                ? <StaleNotice failedAt={failure.at} onRetry={() => void loadKbs(null)} retrying={loading} />
                : <FailureLine failure={failure.failure} target={targetName} serverVersion={connection.serverIdentity.version} onRetry={() => void loadKbs(null)} retrying={loading} />) : null}
              {kbs === null ? (active ? (loading ? <LoadingLine label={kt("kbs.loading")} /> : null)
                : connection.state === "reloginRequired" ? <Text style={styles.empty}>{kt("relogin.empty")}</Text> : null) : null}
              {kbs !== null && items.length === 0 ? <Text testID="knowledge-hub-kbs-empty" style={styles.empty}>{query ? kt("kbs.no_matches") : kt("kbs.empty")}</Text> : null}
            </View>
          }
          renderItem={({ item }) => (
            <Pressable testID={`knowledge-hub-kb-${item.id}`} accessibilityRole="button"
              accessibilityLabel={`${item.name}, ${kt("kbs.documents", { count: item.stats.documentCount })}`}
              onPress={() => setSelectedId(item.id)} style={({ pressed }) => [styles.kbRow, pressed && styles.pressed]}>
              <Database size={20} color={colors.textMuted} />
              <View style={styles.kbCopy}>
                <Text numberOfLines={1} style={styles.kbName}>{item.name}</Text>
                <Text numberOfLines={1} style={styles.kbMeta}>
                  {item.status === "deleting" ? kt("kbs.deleting") : `${kt("kbs.documents", { count: item.stats.documentCount })} · ${classificationLabel(levels, item.classification)}`}
                </Text>
              </View>
              <ChevronRight size={18} color={colors.textDim} />
            </Pressable>
          )}
          ListFooterComponent={kbs?.next ? (
            <Button variant="ghost" disabled={loading} onPress={() => void loadKbs(kbs.next)}>{kt("actions.load_more")}</Button>
          ) : undefined}
        />
      )}
      {active && opened ? (
        <KnowledgeHubDocumentPage key={`${connection.revision}:${opened.document.id}`} context={context} document={opened.document}
          capabilities={capabilities} focus={opened.focus} onClose={closeDocument} onAccessLost={invalidateDocument} />
      ) : null}
    </View>
  );
}

function citationReason(kind: string | null): string {
  switch (kind) {
    case "sessionExpired": return "signedOut";
    case "forbidden": case "clearanceRequired": return "noAccess";
    case "notFound": return "deleted";
    case "connectionMissing": return "connectionRemoved";
    case "unreachable": case "tlsUntrusted": case "timeout": case "rateLimited": case "serverError": return "unreachable";
    case "unsupported": case "unsupportedServer": case "unsupportedOperation": return "unsupported";
    default: return "failed";
  }
}

function KnowledgeHubKbPanel({ context, kb, libraries, searchSelection, onSearchSelectionChange, tab, onTab, baseCapabilities,
  connectionActive, features, capabilitiesRefresh, checkDeployment, onBack, onOpenDocument, onOpenCitation, onDocumentsDenied }: {
  context: KnowledgeHubViewContext;
  kb: KnowledgeHubKnowledgeBase;
  libraries: KnowledgeHubKnowledgeBase[];
  searchSelection?: readonly string[];
  onSearchSelectionChange: (ids: string[]) => void;
  tab: KbTab;
  onTab: (tab: KbTab) => void;
  baseCapabilities: KnowledgeHubCapabilities | null;
  connectionActive: boolean;
  features: KnowledgeHubTargetFeatures;
  capabilitiesRefresh: number;
  checkDeployment: CheckRewriteDeployment;
  onBack: () => void;
  onOpenDocument: (document: KnowledgeHubDocument) => void;
  onOpenCitation: (reference: KnowledgeHubChatReference) => Promise<CitationOpenResult>;
  onDocumentsDenied: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { api, connectionId, connectionRevision, fence, onFailure } = context;
  const [read, setRead] = useState<{
    kbId: string; revision: number; generation: number; capabilities: KnowledgeHubCapabilities | null; denial?: KnowledgeHubFailure;
  } | null>(null);
  const currentRead = read?.kbId === kb.id && read.revision === connectionRevision && read.generation === capabilitiesRefresh ? read : null;
  const kbCapabilities = currentRead?.capabilities ?? null;
  useEffect(() => {
    if (!connectionActive) return;
    const scope = fence();
    let live = true;
    const identity = { kbId: kb.id, revision: connectionRevision, generation: capabilitiesRefresh };
    api.capabilities(connectionId, kb.id).then(result => {
      if (live && scope.accept(result)) setRead({ ...identity, capabilities: result.capabilities });
    }, cause => {
      if (!live || !scope.current()) return;
      const failure = classifyMobileKnowledgeHubFailure(cause);
      if (knowledgeHubReadDenied(failure)) {
        setRead({ ...identity, capabilities: null, denial: failure });
        onDocumentsDenied();
        onFailure(failure);
      } else {
        setRead({ ...identity, capabilities: null });
      }
    });
    return () => { live = false; };
  }, [api, capabilitiesRefresh, connectionActive, connectionId, connectionRevision, fence, kb.id, onDocumentsDenied, onFailure]);
  const capabilities = kbCapabilities ?? baseCapabilities;
  const availability = {
    documents: operationAvailability(capabilities, "doc.read"),
    search: operationAvailability(capabilities, "search"),
    chat: operationAvailability(capabilities, "chat"),
  };
  const current = availability[tab];
  const showLibraryMetadata = kb.access.canRead && !currentRead?.denial;
  return (
    <View style={styles.root} testID="knowledge-hub-kb-panel">
      <View style={styles.kbHeader}>
        <Pressable testID="knowledge-hub-kb-back" accessibilityRole="button" accessibilityLabel={kt("kbs.back")} onPress={onBack} style={styles.iconButton}>
          <ChevronLeft size={22} color={colors.text} />
        </Pressable>
        {showLibraryMetadata ? <View style={styles.kbCopy}>
          <Text testID="knowledge-hub-kb-title" accessibilityRole="header" numberOfLines={1} style={styles.kbTitle}>{kb.name}</Text>
          {kb.description?.trim() ? <Text numberOfLines={2} style={styles.kbMeta}>{kb.description}</Text> : null}
        </View> : null}
      </View>
      <View style={styles.tabs}>
        <Segmented label={kt("tabs.label")} value={tab} onChange={onTab} testIDPrefix="knowledge-hub-kb-tab"
          options={[
            { value: "documents", label: kt("tabs.documents") },
            { value: "search", label: kt("tabs.search") },
            { value: "chat", label: kt("tabs.chat") },
          ]} />
      </View>
      <View style={styles.tabPanel}>
        {!connectionActive ? <Text style={styles.empty}>{kt("relogin.empty")}</Text>
          : currentRead?.denial ? <View style={styles.padded}><FailureLine failure={currentRead.denial} target={context.targetName} /></View>
          : !kb.access.canRead ? <Text style={styles.empty}>{kt("capability_reason.role_required")}</Text>
          : !current.supported ? <Text testID="knowledge-hub-unavailable" style={styles.empty}>{kt(current.reasonKey)}</Text>
            : tab === "documents" ? <KnowledgeHubDocuments context={context} kb={kb} capabilities={capabilities} active
                onOpen={onOpenDocument} onAccessLost={onDocumentsDenied} />
              : tab === "search" ? <KnowledgeHubSearch context={context} kb={kb} libraries={libraries} selectedKbIds={searchSelection}
                  onSelectionChange={onSearchSelectionChange} capabilities={capabilities}
                  kbCapabilities={kbCapabilities} capabilityReadFailed={currentRead?.capabilities === null}
                  supportsRewriteTarget={features.queryRewrite === true} checkDeployment={checkDeployment} />
                : !features.chat ? <Text testID="knowledge-hub-chat-upgrade" style={styles.empty}>{kt("chat.upgrade_required")}</Text>
                  : <KnowledgeHubChat context={context} kb={kb} onOpenCitation={onOpenCitation}
                      retrySupported={capabilities?.operations["chat.retryTurn"]?.supported === true} />}
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  padded: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
  banner: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginHorizontal: spacing.lg, marginTop: spacing.sm, paddingLeft: spacing.md, paddingRight: spacing.xs, paddingVertical: spacing.xs, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.yellow, backgroundColor: colors.surface },
  bannerText: { flex: 1, minWidth: 0, color: colors.text, fontSize: 13, lineHeight: 19 },
  listContent: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.xs },
  listHeader: { gap: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.sm },
  empty: { color: colors.textMuted, fontSize: 14, lineHeight: 21, textAlign: "center", paddingVertical: spacing.xl, paddingHorizontal: spacing.lg },
  kbRow: { minHeight: 60, flexDirection: "row", alignItems: "center", gap: spacing.md, paddingHorizontal: spacing.md, borderRadius: radius.xl, backgroundColor: colors.surface },
  pressed: { opacity: 0.72 },
  kbCopy: { flex: 1, minWidth: 0, gap: 2 },
  kbName: { color: colors.text, fontSize: 16, fontWeight: "500" },
  kbMeta: { color: colors.textMuted, fontSize: 13 },
  kbHeader: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.sm, paddingTop: spacing.xs },
  kbTitle: { color: colors.text, fontSize: 17, fontWeight: "600" },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  tabs: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  tabPanel: { flex: 1, minHeight: 0 },
});
