import { newTaskHref } from "@/navigation/back-or-replace";
import { useEffect, useRef, useState } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import {
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  ClipboardPaste,
  Link2,
  QrCode,
  Settings,
  X,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Field } from "@/components/ui";
import { useApp } from "@/state/AppContext";
import { useTheme, useThemedStyles, type ThemeColors, radius, spacing } from "@/theme";
import { gatewayMobilePairingUrl, parsePairingLink, type ParsedPairingLink } from "@/gateway/pairing";
import { useModalFocusTrap } from "@/components/use-modal-focus-trap";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { gatewayHttpErrorPresentation } from "@/gateway/http-errors";
import { supportsWebQrScanner } from "@/platform/qr-scanner";
import { GatewayHttpErrorDetails } from "@/components/gateway-http-error-details";
import { normalizedBaseUrl } from "@/gateway/http";
import { getMobileClientVersion } from "@/runtime/mobile-client-version";
import appIcon from "../../assets/k-icon.png";

export default function WelcomeRoute() {
  useLocale();
  const { colors } = useTheme();
  const { value: clientVersion } = getMobileClientVersion();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const scanAvailable = Platform.OS !== "web" || supportsWebQrScanner();
  const params = useLocalSearchParams<{ gateway?: string | string[]; reauth?: string | string[]; connectMode?: string | string[] }>();
  const insets = useSafeAreaInsets();
  const { connectGateway, profileHydrationError, profileHydrationRetrying, retryStoredProfiles } = useApp();
  const [directOpen, setDirectOpen] = useState(() => Boolean(firstParam(params.reauth) || firstParam(params.connectMode) === "direct"));
  const [linkOpen, setLinkOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("http://127.0.0.1:4173");
  const [token, setToken] = useState("");
  const [pairingLink, setPairingLink] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | string | null>(null);
  const [httpDetailsOpen, setHttpDetailsOpen] = useState(false);
  const mountedRef = useRef(true);
  const connectionAttemptRef = useRef(0);
  const connectionControllerRef = useRef<AbortController | null>(null);
  const restoringRef = useRef(false);
  const requestedGateway = firstParam(params.gateway).trim();
  const reauthProfileId = firstParam(params.reauth);
  const connectMode = firstParam(params.connectMode);
  const routeOwner = JSON.stringify([requestedGateway, reauthProfileId]);
  const routeOwnerRef = useRef(routeOwner);
  routeOwnerRef.current = routeOwner;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectionAttemptRef.current += 1;
      connectionControllerRef.current?.abort();
      connectionControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    connectionAttemptRef.current += 1;
    connectionControllerRef.current?.abort();
    connectionControllerRef.current = null;
    setLoading(false);
    setError(null);
    setToken("");
    setPairingLink("");
    setDirectOpen(Boolean(reauthProfileId));
    setLinkOpen(false);
    const currentOrigin =
      Platform.OS === "web"
        ? (() => {
            const location = (globalThis as { location?: { origin?: string; pathname?: string } }).location;
            const mount = /^(\/g\/[A-Za-z0-9_-]{1,64})?\/mobile(?:\/|$)/.exec(location?.pathname ?? "");
            return location?.origin ? location.origin + (mount?.[1] ?? "") : undefined;
          })()
        : undefined;
    if (requestedGateway || currentOrigin)
      setEndpoint(requestedGateway || currentOrigin || endpoint);
    // endpoint is only the current value when no deep-link parameter exists; user input must not retrigger this initialization effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.gateway, params.reauth]);

  useEffect(() => {
    if (connectMode !== "direct" && connectMode !== "pairing") return;
    if (!reauthProfileId) {
      if (connectMode === "direct") {
        setDirectOpen(true);
        setLinkOpen(false);
      } else {
        setDirectOpen(false);
        setLinkOpen(true);
      }
      setError(null);
    }
    router.setParams({ connectMode: undefined });
  }, [connectMode, reauthProfileId, router]);

  useEffect(() => { setHttpDetailsOpen(false); }, [error]);

  const connect = async (baseUrl: string, token: string, connectionRoutes?: ParsedPairingLink["connectionRoutes"]) => {
    if (!mountedRef.current || routeOwner !== routeOwnerRef.current || connectionControllerRef.current) return;
    if (!baseUrl.trim() || !token.trim()) {
      setError(t("connect.missing_pairing_details"));
      return;
    }
    const attempt = ++connectionAttemptRef.current;
    const owner = routeOwner;
    const controller = new AbortController();
    connectionControllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      // Gateway-hosted Web uses the selected Gateway's origin; standalone Metro keeps its explicit CORS setup.
      if (Platform.OS === "web" && typeof location !== "undefined" && typeof location.assign === "function"
        && /^(?:\/g\/[A-Za-z0-9_-]+)?\/mobile(?:\/|$)/.test(location.pathname)) {
        baseUrl = normalizedBaseUrl(baseUrl, location.protocol === "http:");
        const destination = gatewayMobilePairingUrl({ gateway: baseUrl, token, connectionRoutes });
        if (new URL(destination).origin !== location.origin) {
          location.assign(destination);
          return;
        }
      }
      const profile = await connectGateway({ baseUrl, token, connectionRoutes, signal: controller.signal });
      if (!mountedRef.current || owner !== routeOwnerRef.current || attempt !== connectionAttemptRef.current) return;
      if (!profile) {
        setError(t("welcome.connection_superseded"));
        return;
      }
      // The committed profile owns activation; navigation cleanup must not cancel it.
      if (connectionControllerRef.current === controller) connectionControllerRef.current = null;
      setDirectOpen(false);
      setLinkOpen(false);
      router.replace(newTaskHref({ profileId: profile.id }));
    } catch (value) {
      if (mountedRef.current && owner === routeOwnerRef.current && attempt === connectionAttemptRef.current)
        setError(value instanceof Error ? value : String(value));
    } finally {
      if (mountedRef.current && owner === routeOwnerRef.current && attempt === connectionAttemptRef.current) {
        setLoading(false);
        if (connectionControllerRef.current === controller)
          connectionControllerRef.current = null;
      }
    }
  };

  const closeConnectionModal = (close: () => void) => {
    connectionAttemptRef.current += 1;
    connectionControllerRef.current?.abort();
    connectionControllerRef.current = null;
    setLoading(false);
    close();
  };

  const connectLink = () => {
    try {
      const pairing = parsePairingLink(pairingLink);
      void connect(pairing.gateway, pairing.token, pairing.connectionRoutes);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };

  const pastePairingLink = async () => {
    const owner = routeOwner;
    const previous = pairingLink;
    try {
      const { getStringAsync } = await import("expo-clipboard");
      const value = await getStringAsync();
      if (!mountedRef.current || owner !== routeOwnerRef.current) return;
      if (!value.trim()) { setError(t("welcome.clipboard_empty")); return; }
      setPairingLink(current => current === previous ? value.trim() : current);
    } catch {
      if (mountedRef.current && owner === routeOwnerRef.current) setError(t("welcome.clipboard_failed"));
    }
  };

  const renderConnectionError = () => {
    if (!error) return null;
    const presentation = gatewayHttpErrorPresentation(error);
    if (!presentation) {
      return <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={styles.error}>
        {error instanceof Error ? error.message : String(error)}
      </Text>;
    }
    return <View testID="gateway-http-error">
      <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={styles.error}>
        {presentation.detail ?? t(presentation.categoryKey)}
      </Text>
      {presentation.detail ? <Text style={styles.errorGuidance}>{t(presentation.categoryKey)}</Text> : null}
      <Pressable
        testID="gateway-http-error-details-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: httpDetailsOpen }}
        onPress={() => setHttpDetailsOpen(value => !value)}
        style={styles.httpDetailsToggle}
      >
        <Text style={styles.mutedActionText}>{t(httpDetailsOpen ? "connect.http_hide_details" : "connect.http_show_details")}</Text>
      </Pressable>
      {httpDetailsOpen ? <View testID="gateway-http-error-status"><GatewayHttpErrorDetails error={presentation} /></View> : null}
    </View>;
  };

  const retryHydration = async () => {
    if (!mountedRef.current || routeOwner !== routeOwnerRef.current || restoringRef.current || loading) return;
    restoringRef.current = true;
    const owner = routeOwner;
    const attempt = connectionAttemptRef.current;
    try {
      const profileId = await retryStoredProfiles();
      // A gateway URL does not prove which profile the global recovery selected.
      // Only an unscoped welcome or the exact reauthorization profile may redirect.
      const recoveryMatchesRoute = profileId && (
        (!requestedGateway && !reauthProfileId) ||
        (Boolean(reauthProfileId) && profileId === reauthProfileId)
      );
      if (mountedRef.current && owner === routeOwnerRef.current && attempt === connectionAttemptRef.current && recoveryMatchesRoute)
        router.replace(newTaskHref({ profileId }));
    } finally {
      restoringRef.current = false;
    }
  };

  return (
    <View
      style={[
        styles.root,
        { paddingTop: insets.top, paddingBottom: insets.bottom },
      ]}
    >
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.content}>
          <Image source={appIcon} style={styles.logo} resizeMode="contain" accessibilityLabel="KCoder" />
          <View style={styles.copy}>
            <Text style={styles.title}>{t("welcome.title")}</Text>
            <Text style={styles.subtitle}>{t("welcome.subtitle")}</Text>
          </View>
          <View style={styles.actions}>
            {profileHydrationError || profileHydrationRetrying ? (
              <View testID="stored-profile-hydration-error">
                <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>
                  {profileHydrationError ?? t("welcome.loading_local_connection_config")}
                </Text>
                <Button testID="retry-stored-profiles" variant="ghost" disabled={profileHydrationRetrying || loading} onPress={() => void retryHydration()}>
                  <Text style={styles.mutedActionText}>{profileHydrationRetrying ? t("task.recovering") : t("welcome.retry_local_recovery")}</Text>
                </Button>
              </View>
            ) : null}
            <Button
              testID="welcome-scan-qr"
              variant={scanAvailable ? "primary" : "ghost"}
              disabled={loading}
              onPress={() => router.push("/pair-scan")}
            >
              <QrCode size={19} color={scanAvailable ? colors.accentText : colors.textMuted} />
              <Text style={scanAvailable ? styles.primaryText : styles.mutedActionText}>{t("welcome.scan_qr")}</Text>
            </Button>
            <Button
              testID="welcome-paste-pairing-link"
              variant={scanAvailable ? "ghost" : "primary"}
              disabled={loading}
              onPress={() => {
                setError(null);
                setDirectOpen(false);
                setLinkOpen(true);
              }}
            >
              <ClipboardPaste size={19} color={scanAvailable ? colors.textMuted : colors.accentText} />
              <Text style={scanAvailable ? styles.mutedActionText : styles.primaryText}>{t("welcome.paste_pairing_link")}</Text>
            </Button>
            <Button
              testID="welcome-direct-connection"
              variant="ghost"
              disabled={loading}
              onPress={() => {
                setError(null);
                setLinkOpen(false);
                setDirectOpen(true);
              }}
            >
              <Link2 size={19} color={colors.textMuted} />
              <Text style={styles.mutedActionText}>{t("welcome.direct_connect")}</Text>
            </Button>
          </View>
          <Text style={styles.setup}>{t("welcome.setup_hint")}</Text>
        </View>
        <View style={styles.footer}>
          <Text style={styles.version}>{clientVersion ? t("welcome.version_line", { version: clientVersion }) : t("settings.product_name")}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("welcome.open_settings")}
            onPress={() => router.push("/settings")}
            style={styles.settings}
          >
            <Settings size={17} color={colors.textMuted} />
            <Text style={styles.settingsText}>{t("common.settings")}</Text>
          </Pressable>
        </View>
      </ScrollView>

      <ConnectModal
        title={t("welcome.direct_connect")}
        initialFocus='[data-testid="gateway-endpoint"]'
        visible={directOpen}
        onClose={() => closeConnectionModal(() => setDirectOpen(false))}
      >
        <Field
          testID="gateway-endpoint"
          label={t("welcome.gateway_endpoint_label")}
          value={endpoint}
          editable={!loading}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setEndpoint}
          hint={t("welcome.gateway_endpoint_hint")}
        />
        <Field
          testID="gateway-token"
          label={t("welcome.gateway_token_label")}
          value={token}
          editable={!loading}
          secureTextEntry
          autoCapitalize="none"
          onChangeText={setToken}
          hint={t("welcome.gateway_token_hint")}
        />
        {renderConnectionError()}
        <Button
          testID="gateway-connect"
          variant="primary"
          loading={loading}
          disabled={!endpoint.trim() || !token.trim()}
          onPress={() => void connect(endpoint, token)}
        >
          {t("common.connect")}
        </Button>
      </ConnectModal>

      <ConnectModal
        title={t("welcome.paste_pairing_link")}
        initialFocus='[data-testid="pair-link-input"]'
        visible={linkOpen}
        onClose={() => closeConnectionModal(() => setLinkOpen(false))}
      >
        <Field
          testID="pair-link-input"
          action={<Pressable testID="pair-link-paste" accessibilityRole="button" accessibilityLabel={t("welcome.paste_pairing_link")} disabled={loading} onPress={pastePairingLink} style={styles.modalClose}><ClipboardPaste size={20} color={colors.text} /></Pressable>}
          label={t("welcome.pair_link_label")}
          placeholder={t("welcome.pair_link_placeholder")}
          value={pairingLink}
          editable={!loading}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setPairingLink}
          hint={t("welcome.pair_link_hint")}
        />
        {renderConnectionError()}
        <Button testID="pair-link-connect" variant="primary" loading={loading} disabled={!pairingLink.trim()} onPress={connectLink}>
          {t("common.connect")}
        </Button>
      </ConnectModal>
    </View>
  );
}

function ConnectModal({
  title,
  initialFocus,
  visible,
  onClose,
  children,
}: {
  title: string;
  initialFocus: string;
  visible: boolean;
  onClose(): void;
  children: React.ReactNode;
}) {
  useLocale();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const modalRef = useModalFocusTrap(visible, onClose, initialFocus);
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      accessibilityLabel={title}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={styles.modalOverlay}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <ScrollView
          style={styles.modalScroll}
          contentContainerStyle={styles.modalScrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator
        >
          <View ref={modalRef} style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>{title}</Text>
              <Pressable accessibilityLabel={t("common.close")} onPress={onClose} style={styles.modalClose}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            {children}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  container: { flexGrow: 1, padding: spacing.xl, alignItems: "center" },
  content: {
    flex: 1,
    width: "100%",
    maxWidth: 420,
    alignItems: "center",
    justifyContent: "center",
  },
  logo: {
    width: 56,
    height: 56,
    borderRadius: 18,
    marginBottom: spacing.xl,
  },
  copy: { alignItems: "center", gap: spacing.sm, marginBottom: 44 },
  title: {
    color: colors.text,
    fontSize: 24,
    fontWeight: "700",
    textAlign: "center",
  },
  subtitle: {
    color: colors.textMuted,
    fontSize: 14,
    lineHeight: 21,
    textAlign: "center",
    maxWidth: 350,
  },
  actions: { width: "100%", gap: spacing.md },
  actionText: { color: colors.text, fontSize: 15, fontWeight: "600" },
  mutedActionText: { color: colors.textMuted, fontSize: 14, fontWeight: "600" },
  disabledActionText: {
    color: colors.textDim,
    fontSize: 14,
    fontWeight: "600",
  },
  primaryText: { color: colors.accentText, fontSize: 15, fontWeight: "700" },
  setup: {
    color: colors.textDim,
    fontSize: 12,
    lineHeight: 18,
    textAlign: "center",
    marginTop: spacing.xl,
  },
  footer: {
    width: "100%",
    maxWidth: 420,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  settings: {
    minWidth: 76,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  settingsText: { color: colors.textMuted, fontSize: 12, fontWeight: "600" },
  version: { color: colors.textMuted, fontSize: 12 },
  error: { color: colors.red, fontSize: 13, lineHeight: 19 },
  errorGuidance: { color: colors.textMuted, fontSize: 13, lineHeight: 19 },
  httpDetailsToggle: { minHeight: 44, justifyContent: "center", alignSelf: "flex-start" },
  httpStatus: { color: colors.textDim, fontSize: 12, lineHeight: 18 },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  modalScroll: { flex: 1, width: "100%" },
  modalScrollContent: { flexGrow: 1, justifyContent: "center" },
  modalCard: {
    width: "100%",
    maxWidth: 440,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceRaised,
    padding: spacing.lg,
    gap: spacing.lg,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  modalTitle: { flex: 1, color: colors.text, fontSize: 18, fontWeight: "700" },
  modalClose: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});
