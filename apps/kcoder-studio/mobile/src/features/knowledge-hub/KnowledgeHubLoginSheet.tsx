import { useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { AlertTriangle } from "lucide-react-native";
import { Button, Field } from "@/components/ui";
import { spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { isUnencryptedAddress, normalizeServerAddress, type KnowledgeHubFailure } from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubConnection } from "../../../../shared/generated/contracts";
import { classifyMobileKnowledgeHubFailure, knowledgeHubLoginParams, type MobileKnowledgeHubApi } from "./knowledge-hub-api";
import { FailureLine, Sheet, kt } from "./KnowledgeHubParts";

export type KnowledgeHubLoginMode = { kind: "add" } | { kind: "relogin"; connection: KnowledgeHubConnection };

/**
 * Native sign-in: address, username and password. The password leaves the form as soon as
 * it is submitted and is sent once to the runtime target, which alone keeps tokens. A
 * password-only sign-in keeps the connection's address and username fixed.
 */
export function KnowledgeHubLoginSheet({ api, mode, targetName, isCurrent, onClose, onSignedIn, onUnknownOutcome }: {
  api: MobileKnowledgeHubApi;
  mode: KnowledgeHubLoginMode;
  targetName: string;
  isCurrent: () => boolean;
  onClose: () => void;
  onSignedIn: (connection: KnowledgeHubConnection) => void;
  /** A lost sign-in receipt: the connection list is the authority, never a blind resend. */
  onUnknownOutcome: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const relogin = mode.kind === "relogin" ? mode.connection : null;
  const [address, setAddress] = useState(relogin?.baseUrl ?? "");
  const [username, setUsername] = useState(relogin?.principal.login ?? "");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null);
  const inFlight = useRef(false);
  const unencrypted = relogin ? relogin.insecureTransport : isUnencryptedAddress(address);
  const ready = Boolean(address.trim() && username.trim() && password);

  const submit = async () => {
    if (!ready || inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    const params = knowledgeHubLoginParams(
      { address, username, password },
      relogin ? { connectionId: relogin.connectionId, baseUrl: relogin.baseUrl, login: relogin.principal.login } : null,
      normalizeServerAddress,
    );
    setPassword("");
    setPending(true);
    setFailure(null);
    try {
      const result = await api.login(params);
      if (!isCurrent()) return;
      onSignedIn(result.connection);
    } catch (cause) {
      if (!isCurrent()) return;
      const classified = classifyMobileKnowledgeHubFailure(cause);
      if (classified.kind === "scopeChanged") return;
      setFailure(classified);
      if (classified.kind === "timeout") onUnknownOutcome();
    } finally {
      inFlight.current = false;
      if (isCurrent()) setPending(false);
    }
  };

  return (
    <Sheet visible testID="knowledge-hub-login-sheet" title={relogin ? kt("login.relogin_title") : kt("login.title")} onClose={() => { if (!pending) onClose(); }}>
      {relogin ? <Text testID="knowledge-hub-relogin-hint" style={styles.hint}>{kt("login.relogin_hint")}</Text> : null}
      <Field testID="knowledge-hub-address" label={kt("login.address")} placeholder={kt("login.address_placeholder")}
        value={address} editable={!relogin && !pending} autoCapitalize="none" autoCorrect={false} keyboardType="url"
        inputMode="url" maxLength={2048} onChangeText={value => { setAddress(value); setFailure(null); }} />
      {unencrypted ? (
        <View testID="knowledge-hub-insecure-warning" style={styles.warning}>
          <AlertTriangle size={16} color={colors.yellow} />
          <Text style={styles.warningText}>{kt("login.insecure_warning")}</Text>
        </View>
      ) : null}
      <Field testID="knowledge-hub-username" label={kt("login.username")} placeholder={kt("login.username_placeholder")}
        value={username} editable={!relogin && !pending} autoCapitalize="none" autoCorrect={false} autoComplete="username"
        textContentType="username" maxLength={256} onChangeText={value => { setUsername(value); setFailure(null); }} />
      <Field testID="knowledge-hub-password" label={kt("login.password")} value={password} editable={!pending}
        secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="current-password" textContentType="password"
        maxLength={1024} autoFocus={Boolean(relogin)} returnKeyType="go" onSubmitEditing={() => void submit()}
        onChangeText={setPassword} />
      <Text style={styles.hint}>{kt("login.target_note", { target: targetName })}</Text>
      {failure ? <FailureLine failure={failure} target={targetName} testID="knowledge-hub-login-error" /> : null}
      <View style={styles.actions}>
        <Button variant="ghost" disabled={pending} onPress={onClose}>{kt("actions.cancel")}</Button>
        <Button testID="knowledge-hub-login-submit" variant="primary" loading={pending} disabled={!ready} onPress={() => void submit()}>
          {pending ? kt("login.signing_in") : kt("login.submit")}
        </Button>
      </View>
    </Sheet>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  hint: { color: colors.textMuted, fontSize: 13, lineHeight: 19 },
  warning: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm, marginTop: -spacing.xs },
  warningText: { flex: 1, minWidth: 0, color: colors.textMuted, fontSize: 13, lineHeight: 19 },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm },
});
