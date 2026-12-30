import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { AppState, BackHandler, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowUpCircle, ChevronDown, ChevronLeft, LogIn, Server } from "lucide-react-native";
import { Button } from "@/components/ui";
import { KnowledgeHubIcon } from "@/components/knowledge-hub-icon";
import { SettingsChoiceSheet } from "@/components/settings/settings-choice-sheet";
import { SettingsTargetSelector, useSettingsTarget } from "@/components/settings/SettingsTargetContext";
import { useLocale } from "@/i18n/use-locale";
import { backOrReplace, profileHomeHref } from "@/navigation/back-or-replace";
import { useApp } from "@/state/AppContext";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  isOpenKnowledgeHubConnection,
  pickKnowledgeHubConnection,
  serverHostLabel,
  sourceLabel,
  type KnowledgeHubFailure,
} from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubConnection } from "../../../../shared/generated/contracts";
import {
  classifyMobileKnowledgeHubFailure,
  knowledgeHubFeaturesOf,
  MobileKnowledgeHubApi,
  type KnowledgeHubTargetFeatures,
} from "./knowledge-hub-api";
import {
  initialKnowledgeHubConnections,
  knowledgeHubChatStore,
  knowledgeHubConnectionsReducer,
  routeKnowledgeHubNotification,
} from "./knowledge-hub-state";
import { FailureLine, LoadingLine, Notice, kt } from "./KnowledgeHubParts";
import { KnowledgeHubLoginSheet, type KnowledgeHubLoginMode } from "./KnowledgeHubLoginSheet";
import { KnowledgeHubSourceSheet } from "./KnowledgeHubSourceSheet";
import { KnowledgeHubConnectionView } from "./KnowledgeHubConnectionView";
import type { CheckRewriteDeployment } from "./knowledge-hub-view";

/** The last viewed connection per runtime target: a per-client view preference only. */
const rememberedConnections = new Map<string, string>();

type BackHandlerRef = { current: (() => boolean) | null };

/** Server knowledge on Mobile: sign-in, browsing, search test and Q&A; no writes. */
export function KnowledgeHubScreen() {
  useLocale();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(makeStyles);
  const target = useSettingsTarget();
  const { activeProfile } = useApp();
  const isFocused = useIsFocused();
  const back = useRef<(() => boolean) | null>(null);
  const goBack = useCallback(() => {
    if (back.current?.()) return;
    backOrReplace(router, profileHomeHref(activeProfile?.id));
  }, [activeProfile?.id, router]);
  useEffect(() => {
    if (Platform.OS !== "android" || !isFocused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { goBack(); return true; });
    return () => subscription.remove();
  }, [goBack, isFocused]);
  return (
    <View testID="knowledge-hub-screen" style={[styles.root, { paddingTop: insets.top }]}>
      {target.server && target.targetIdentity && target.serverId ? (
        <KnowledgeHubTarget key={target.targetIdentity} serverId={target.serverId} targetName={target.server.label} back={back} onBack={goBack} />
      ) : (
        <>
          <Header title={kt("title")} onBack={goBack} />
          <ScrollView contentContainerStyle={[styles.padded, { paddingBottom: insets.bottom + spacing.lg }]}>
            <SettingsTargetSelector />
          </ScrollView>
        </>
      )}
    </View>
  );
}

function Header({ title, subtitle, onBack, onSource, sourceLabelText }: {
  title: string; subtitle?: string; onBack: () => void; onSource?: () => void; sourceLabelText?: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.header}>
      <Pressable testID="knowledge-hub-back" accessibilityRole="button" accessibilityLabel={kt("kbs.back")} onPress={onBack} style={styles.headerButton}>
        <ChevronLeft size={23} color={colors.text} />
      </Pressable>
      <Pressable disabled={!onSource} accessibilityRole={onSource ? "button" : undefined}
        accessibilityLabel={onSource && sourceLabelText ? kt("switcher.label", { source: sourceLabelText }) : undefined}
        onPress={onSource} style={styles.headerTitleBlock}>
        <Text accessibilityRole="header" numberOfLines={1} style={styles.headerTitle}>{title}</Text>
        {subtitle ? (
          <View style={styles.subtitleRow}>
            <Text testID="knowledge-hub-source-label" numberOfLines={1} style={styles.subtitle}>{subtitle}</Text>
            {onSource ? <ChevronDown size={14} color={colors.textMuted} /> : null}
          </View>
        ) : null}
      </Pressable>
      {onSource ? (
        <Pressable testID="knowledge-hub-source" accessibilityRole="button" accessibilityLabel={kt("switcher.label", { source: sourceLabelText ?? "" })}
          onPress={onSource} style={styles.headerButton}>
          <Server size={20} color={colors.text} />
        </Pressable>
      ) : <View style={styles.headerButton} />}
    </View>
  );
}

type Dialog = { kind: "login"; mode: KnowledgeHubLoginMode } | { kind: "source" } | { kind: "target" } | null;

function KnowledgeHubTarget({ serverId, targetName, back, onBack }: { serverId: string; targetName: string; back: BackHandlerRef; onBack: () => void }) {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const target = useSettingsTarget();
  const experimental = target.capabilities.appServer?.experimental;
  // The negotiated flags survive a dropped connection so the view stays in place while it reconnects.
  const knownFeatures = useRef<KnowledgeHubTargetFeatures | null>(null);
  if (target.capabilities.appServer) knownFeatures.current = knowledgeHubFeaturesOf(experimental);
  const features = knownFeatures.current;
  const alive = useRef(true);
  const latestTarget = useRef(target);
  useLayoutEffect(() => { latestTarget.current = target; });
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const isCurrent = useCallback(() => alive.current, []);
  const api = useMemo(() => new MobileKnowledgeHubApi({
    request: (method, params, options) => latestTarget.current.request(method, params, options),
    features: () => knownFeatures.current ?? { supported: false, chat: false },
    isCurrent: () => alive.current,
  }), []);
  const [hub, dispatch] = useReducer(knowledgeHubConnectionsReducer, initialKnowledgeHubConnections);
  const [remembered, setRemembered] = useState(() => rememberedConnections.get(serverId) ?? null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [capabilitiesRefresh, setCapabilitiesRefresh] = useState<Record<string, number>>({});
  const [failureNotice, setFailureNotice] = useState<KnowledgeHubFailure | null>(null);
  const generation = useRef(0);

  const reload = useCallback(async () => {
    const ticket = ++generation.current;
    try {
      const result = await api.listConnections();
      if (alive.current && ticket === generation.current) dispatch({ type: "loaded", connections: result.connections });
    } catch (cause) {
      if (alive.current && ticket === generation.current)
        dispatch({ type: "failed", failure: classifyMobileKnowledgeHubFailure(cause), at: Date.now() });
    }
  }, [api]);

  const supported = features?.supported === true;
  useEffect(() => { if (supported) void reload(); }, [reload, supported]);

  // Notifications: chat events, connection changes and the end of the runtime connection.
  const retryScheduled = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const unsubscribe = target.subscribeNotifications(message => {
      const outcome = routeKnowledgeHubNotification(serverId, message);
      if (outcome?.kind === "connection") dispatch({ type: "changed", event: outcome.event });
      if (outcome?.kind === "closed" && outcome.lost && AppState.currentState === "active" && !retryScheduled.current)
        retryScheduled.current = setTimeout(() => {
          retryScheduled.current = null;
          if (alive.current) latestTarget.current.retry();
        }, 1_000);
    });
    return () => {
      unsubscribe();
      if (retryScheduled.current) clearTimeout(retryScheduled.current);
      retryScheduled.current = null;
      // Leaving closes this screen's Gateway connection; its answer streams end with it.
      knowledgeHubChatStore.interruptTransport(serverId);
    };
    // The provider's subscription function is stable for the target lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId]);

  // Returning to the app reconnects a dropped runtime connection; live answers then reattach.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active" && alive.current && latestTarget.current.error) latestTarget.current.retry();
    });
    return () => subscription.remove();
  }, []);

  const remember = useCallback((connectionId: string) => {
    rememberedConnections.set(serverId, connectionId);
    setRemembered(connectionId);
  }, [serverId]);
  const report = (cause: unknown) => {
    if (!alive.current) return;
    const failure = classifyMobileKnowledgeHubFailure(cause);
    if (failure.kind === "scopeChanged") return;
    setNotice(null);
    setFailureNotice(failure);
    void reload();
  };
  const run = async (body: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    setFailureNotice(null);
    try { await body(); } catch (cause) { report(cause); } finally { if (alive.current) setBusy(false); }
  };
  const refreshConnection = useCallback<CheckRewriteDeployment>(async (connectionId, revision) => {
    if (!alive.current) return undefined;
    setBusy(true);
    try {
      const result = await api.refreshConnection(connectionId, revision);
      if (!alive.current || result.connection.connectionId !== connectionId) return undefined;
      await reload();
      if (!alive.current) return undefined;
      setCapabilitiesRefresh(previous => ({ ...previous, [connectionId]: (previous[connectionId] ?? 0) + 1 }));
      return null;
    } catch (cause) {
      if (!alive.current) return undefined;
      const failure = classifyMobileKnowledgeHubFailure(cause);
      if (failure.kind === "scopeChanged") return undefined;
      void reload();
      return failure;
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [api, reload]);
  // Share deployment checks across libraries and tab visits within this runtime target.
  const deploymentChecks = useRef(new Map<string, { pending: boolean; promise: ReturnType<CheckRewriteDeployment> }>());
  const checkDeployment = useCallback((connectionId: string, revision: number, manual = false) => {
    const existing = deploymentChecks.current.get(connectionId);
    if (existing && (existing.pending || !manual)) return existing.promise;
    const check = { pending: true, promise: refreshConnection(connectionId, revision) };
    deploymentChecks.current.set(connectionId, check);
    void check.promise.then(() => { check.pending = false; });
    return check.promise;
  }, [refreshConnection]);
  const active = pickKnowledgeHubConnection(hub.connections, remembered);
  const signedOut = hub.connections.filter(item => !isOpenKnowledgeHubConnection(item));
  const showSource = hub.phase === "ready" && active !== null;
  const label = active ? sourceLabel(active) : undefined;

  let body;
  if (!features) {
    body = target.error || (!target.loading && !target.ready) ? <ScrollView contentContainerStyle={styles.padded}><SettingsTargetSelector /></ScrollView> : <LoadingLine label={kt("connections_loading")} />;
  } else if (!features.supported || hub.phase === "unsupported") {
    body = <Centered testID="knowledge-hub-upgrade" icon={<ArrowUpCircle size={30} color={colors.textMuted} />} title={kt("upgrade")} />;
  } else if (hub.phase === "loading") {
    body = <LoadingLine label={kt("connections_loading")} />;
  } else if (hub.phase === "failed" && hub.failure) {
    body = <View style={styles.padded}><FailureLine failure={hub.failure} target={targetName} onRetry={() => void reload()} /></View>;
  } else if (active) {
    body = (
      <KnowledgeHubConnectionView key={`${active.connectionId}:${active.activeWorkspaceId ?? ""}`} api={api} serverId={serverId}
        targetName={targetName} connection={active} features={features} isTargetCurrent={isCurrent} back={back}
        capabilitiesRefresh={capabilitiesRefresh[active.connectionId] ?? 0}
        checkDeployment={checkDeployment}
        onConnectionsStale={() => void reload()} onRelogin={() => setDialog({ kind: "login", mode: { kind: "relogin", connection: active } })} />
    );
  } else {
    body = (
      <KnowledgeHubGate signedOut={signedOut} onConnect={() => setDialog({ kind: "login", mode: { kind: "add" } })}
        onSignIn={connection => setDialog({ kind: "login", mode: { kind: "relogin", connection } })} />
    );
  }

  return (
    <>
      <Header title={kt("title")} subtitle={showSource ? label : undefined} onBack={onBack} sourceLabelText={label}
        onSource={showSource ? () => setDialog({ kind: "source" }) : undefined} />
      {target.servers.length > 1 ? (
        <Pressable testID="knowledge-hub-target" accessibilityRole="button" accessibilityLabel={`${kt("target")}: ${targetName}`}
          onPress={() => setDialog({ kind: "target" })} style={styles.targetRow}>
          <Text style={styles.targetLabel}>{kt("target")}</Text>
          <Text numberOfLines={1} style={styles.targetValue}>{targetName}</Text>
          <ChevronDown size={14} color={colors.textMuted} />
        </Pressable>
      ) : null}
      <View style={styles.notices}>
        {target.error && features ? <Notice testID="knowledge-hub-connection-lost" tone="warning" text={kt("connection_lost")} action={kt("reconnect")} onAction={target.retry} /> : null}
        {notice ? <Notice testID="knowledge-hub-notice" text={notice} /> : null}
        {failureNotice ? <FailureLine testID="knowledge-hub-notice-failure" failure={failureNotice} target={targetName} /> : null}
        {hub.phase === "ready" && hub.failure ? <FailureLine failure={hub.failure} target={targetName} onRetry={() => void reload()} /> : null}
      </View>
      <View style={[styles.body, { paddingBottom: insets.bottom }]}>{body}</View>
      {dialog?.kind === "login" ? (
        <KnowledgeHubLoginSheet api={api} mode={dialog.mode} targetName={targetName} isCurrent={isCurrent}
          onClose={() => setDialog(null)} onUnknownOutcome={() => void reload()}
          onSignedIn={connection => {
            dispatch({ type: "receipt", connection });
            remember(connection.connectionId);
            setNotice(null);
            setFailureNotice(null);
            setDialog(null);
          }} />
      ) : null}
      {dialog?.kind === "source" && active ? (
        <KnowledgeHubSourceSheet key={active.connectionId} connections={hub.connections.filter(isOpenKnowledgeHubConnection)} active={active} targetName={targetName}
          disabled={busy} onClose={() => setDialog(null)} onSelectConnection={remember}
          onRefresh={features?.queryRewrite && active.state === "active" ? () => checkDeployment(active.connectionId, active.revision, true) : undefined}
          onAddServer={() => setDialog({ kind: "login", mode: { kind: "add" } })}
          onSelectWorkspace={workspaceId => {
            if (workspaceId === active.activeWorkspaceId) return;
            void run(async () => {
              const result = await api.selectWorkspace(active.connectionId, workspaceId, active.revision);
              if (alive.current) dispatch({ type: "receipt", connection: result.connection });
            });
          }}
          onSignOut={() => void run(async () => {
            const result = await api.logout(active.connectionId, active.revision);
            if (!alive.current) return;
            dispatch({ type: "receipt", connection: result.connection });
            setNotice(result.serverConfirmed ? kt("sign_out.done") : kt("sign_out.unconfirmed"));
          })}
          onRemove={() => void run(async () => {
            const result = await api.remove(active.connectionId, active.revision);
            if (!alive.current) return;
            dispatch({ type: "forget", connectionId: active.connectionId });
            setNotice(result.serverConfirmed ? kt("remove.done") : kt("sign_out.unconfirmed"));
          })} />
      ) : null}
      <SettingsChoiceSheet visible={dialog?.kind === "target"} testID="knowledge-hub-target-choice" title={kt("target_choice")}
        options={target.servers.map(server => ({ value: server.id, label: server.label, testID: `knowledge-hub-target-${server.id}` }))}
        selected={serverId} onSelect={id => { void target.selectServer(id).catch(() => {}); }} onClose={() => setDialog(null)} />
    </>
  );
}

/**
 * No signed-in connection: only the server prerequisite and the connect action. No list
 * skeletons, placeholder data or disabled knowledge actions are shown.
 */
function KnowledgeHubGate({ signedOut, onConnect, onSignIn }: {
  signedOut: KnowledgeHubConnection[]; onConnect: () => void; onSignIn: (connection: KnowledgeHubConnection) => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <ScrollView contentContainerStyle={styles.gate} testID="knowledge-hub-gate">
      <KnowledgeHubIcon size={32} color={colors.textMuted} />
      <Text accessibilityRole="header" style={styles.gateTitle}>{kt("gate.title")}</Text>
      <Text style={styles.gateBody}>{kt("gate.description")}</Text>
      <Text style={styles.gateHint}>{kt("gate.wiki_hint")}</Text>
      <Button testID="knowledge-hub-connect" variant="primary" onPress={onConnect}>{kt("gate.connect")}</Button>
      {signedOut.length > 0 ? (
        <View testID="knowledge-hub-signed-out" style={styles.signedOut}>
          <Text accessibilityRole="header" style={styles.signedOutTitle}>{kt("gate.signed_out")}</Text>
          {signedOut.map(connection => (
            <Pressable key={connection.connectionId} testID={`knowledge-hub-sign-in-${connection.connectionId}`} accessibilityRole="button"
              accessibilityLabel={`${kt("gate.sign_in")} ${serverHostLabel(connection.baseUrl)} · ${connection.principal.login}`}
              onPress={() => onSignIn(connection)} style={styles.signedOutRow}>
              <Text numberOfLines={1} style={styles.signedOutLabel}>{serverHostLabel(connection.baseUrl)} · {connection.principal.login}</Text>
              <LogIn size={18} color={colors.text} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

function Centered({ icon, title, testID }: { icon: ReactNode; title: string; testID: string }) {
  const styles = useThemedStyles(makeStyles);
  return <View testID={testID} style={styles.centered}>{icon}<Text style={styles.gateBody}>{title}</Text></View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.pageCanvas },
  header: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.sm },
  headerButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  headerTitleBlock: { flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", minHeight: 44 },
  headerTitle: { color: colors.text, fontSize: 17, fontWeight: "600" },
  subtitleRow: { flexDirection: "row", alignItems: "center", gap: 2, maxWidth: "100%" },
  subtitle: { flexShrink: 1, color: colors.textMuted, fontSize: 12 },
  targetRow: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.sm, marginHorizontal: spacing.lg, paddingHorizontal: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface },
  targetLabel: { color: colors.textMuted, fontSize: 13 },
  targetValue: { flex: 1, minWidth: 0, color: colors.text, fontSize: 14, fontWeight: "500" },
  notices: { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.xs },
  body: { flex: 1, minHeight: 0 },
  padded: { padding: spacing.lg, gap: spacing.md },
  gate: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: spacing.md, paddingHorizontal: spacing.xl, paddingVertical: spacing.xxl },
  gateTitle: { color: colors.text, fontSize: 18, fontWeight: "600", textAlign: "center" },
  gateBody: { color: colors.textMuted, fontSize: 14, lineHeight: 21, textAlign: "center", maxWidth: 360 },
  gateHint: { color: colors.textDim, fontSize: 13, textAlign: "center" },
  centered: { flex: 1, alignItems: "center", justifyContent: "center", gap: spacing.md, padding: spacing.xl },
  signedOut: { alignSelf: "stretch", gap: spacing.xs, marginTop: spacing.lg },
  signedOutTitle: { color: colors.textMuted, fontSize: 12, marginHorizontal: spacing.xs },
  signedOutRow: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: spacing.md, paddingHorizontal: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface },
  signedOutLabel: { flex: 1, minWidth: 0, color: colors.text, fontSize: 14 },
});
