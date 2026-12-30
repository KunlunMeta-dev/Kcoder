import { useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Check, Info, Layers, LogOut, Plus, Server, Trash2 } from "lucide-react-native";
import { Button } from "@/components/ui";
import { requestConfirmation } from "@/platform/confirmation";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { activeWorkspaceName, serverHostLabel, type KnowledgeHubFailure } from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubConnection } from "../../../../shared/generated/contracts";
import { FailureLine, Sheet, kt } from "./KnowledgeHubParts";

/** Switch connection or workspace, inspect the connection, add a server, sign out or remove. */
export function KnowledgeHubSourceSheet({ connections, active, targetName, disabled, onClose, onSelectConnection, onSelectWorkspace, onAddServer, onSignOut, onRemove, onRefresh }: {
  connections: KnowledgeHubConnection[];
  active: KnowledgeHubConnection;
  targetName: string;
  disabled: boolean;
  onClose: () => void;
  onSelectConnection: (connectionId: string) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onAddServer: () => void;
  onSignOut: () => void;
  onRemove: () => void;
  onRefresh?: () => Promise<KnowledgeHubFailure | null | undefined>;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [details, setDetails] = useState(false);
  const inFlight = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshResult, setRefreshResult] = useState<KnowledgeHubFailure | null | undefined>(undefined);
  const refresh = async () => {
    if (!onRefresh || disabled || inFlight.current) return;
    inFlight.current = true;
    setRefreshing(true);
    setRefreshResult(undefined);
    try { setRefreshResult(await onRefresh()); }
    finally {
      inFlight.current = false;
      setRefreshing(false);
    }
  };
  const account = active.principal.displayName || active.principal.login;
  const choose = (run: () => void) => () => { if (!disabled) { onClose(); run(); } };
  return (
    <Sheet visible testID="knowledge-hub-source-sheet" title={kt("switcher.title")} onClose={onClose}>
      {connections.length > 1 ? (
        <Group title={kt("switcher.connections")}>
          {connections.map(connection => (
            <Item key={connection.connectionId} testID={`knowledge-hub-source-connection-${connection.connectionId}`}
              icon={<Server size={18} color={colors.text} />} checked={connection.connectionId === active.connectionId}
              label={`${serverHostLabel(connection.baseUrl)} · ${connection.principal.displayName || connection.principal.login}`}
              onPress={choose(() => onSelectConnection(connection.connectionId))} />
          ))}
        </Group>
      ) : null}
      {active.state === "active" && active.workspaces.length > 1 ? (
        <Group title={kt("switcher.workspaces")}>
          {active.workspaces.map(workspace => (
            <Item key={workspace.id} testID={`knowledge-hub-source-workspace-${workspace.id}`}
              icon={<Layers size={18} color={colors.text} />} checked={workspace.id === active.activeWorkspaceId}
              label={workspace.name} onPress={choose(() => onSelectWorkspace(workspace.id))} />
          ))}
        </Group>
      ) : null}
      <Group>
        <Item testID="knowledge-hub-source-details" icon={<Info size={18} color={colors.text} />} label={kt("switcher.details")}
          expanded={details} onPress={() => setDetails(!details)} />
        {details ? (
          <View testID="knowledge-hub-connection-details" style={styles.details}>
            {[
              ["details.server", active.baseUrl],
              ["details.account", `${account} (${active.principal.login})`],
              ["details.workspace", activeWorkspaceName(active) ?? "—"],
              ["details.version", `${active.serverIdentity.product} ${active.serverIdentity.version}`],
              ["details.token_storage", kt(active.tokenStorage === "keyring" ? "details.token_keyring" : "details.token_file")],
              ["details.target", targetName],
            ].map(([label, value]) => (
              <View key={label} style={styles.detailRow}>
                <Text style={styles.detailLabel}>{kt(label)}</Text>
                <Text selectable style={styles.detailValue}>{value}</Text>
              </View>
            ))}
            {refreshResult ? <FailureLine failure={refreshResult} target={targetName} /> : null}
            {refreshResult === null ? <Text accessibilityLiveRegion="polite" style={styles.detailValue}>{kt("details.capabilities_refreshed")}</Text> : null}
            {onRefresh ? (
              <Button testID="knowledge-hub-connection-refresh" variant="secondary" loading={refreshing}
                disabled={disabled} onPress={() => void refresh()}>{kt("details.refresh_capabilities")}</Button>
            ) : null}
          </View>
        ) : null}
        <Item testID="knowledge-hub-source-add" icon={<Plus size={18} color={colors.text} />} label={kt("switcher.add_server")} onPress={choose(onAddServer)} />
        {active.state !== "signedOut" ? (
          <Item testID="knowledge-hub-source-sign-out" icon={<LogOut size={18} color={colors.text} />} label={kt("switcher.sign_out")} onPress={choose(onSignOut)} />
        ) : null}
        <Item testID="knowledge-hub-source-remove" icon={<Trash2 size={18} color={colors.red} />} label={kt("switcher.remove")} danger
          onPress={choose(() => requestConfirmation({
            title: kt("remove.title"),
            message: kt("remove.description", { server: serverHostLabel(active.baseUrl), account: active.principal.login }),
            confirmLabel: kt("remove.confirm"),
            cancelLabel: kt("actions.cancel"),
            destructive: true,
            onConfirm: onRemove,
          }))} />
      </Group>
    </Sheet>
  );
}

function Group({ title, children }: { title?: string; children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View>
      {title ? <Text accessibilityRole="header" style={styles.groupTitle}>{title}</Text> : null}
      <View style={styles.group}>{children}</View>
    </View>
  );
}

function Item({ testID, icon, label, onPress, checked, expanded, danger = false }: {
  testID: string; icon: ReactNode; label: string; onPress: () => void; checked?: boolean; expanded?: boolean; danger?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable testID={testID} accessibilityRole={checked === undefined ? "button" : "radio"}
      accessibilityState={checked === undefined ? (expanded === undefined ? undefined : { expanded }) : { checked }}
      aria-checked={Platform.OS === "web" && checked !== undefined ? checked : undefined}
      onPress={onPress} style={({ pressed }) => [styles.item, pressed && styles.pressed]}>
      {icon}
      <Text numberOfLines={2} style={[styles.itemLabel, danger && { color: colors.red }]}>{label}</Text>
      {checked ? <Check size={18} color={colors.text} /> : null}
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  groupTitle: { color: colors.textMuted, fontSize: 12, fontWeight: "500", marginBottom: spacing.xs, marginHorizontal: spacing.xs },
  group: { overflow: "hidden", borderRadius: radius.xl, backgroundColor: colors.surface },
  item: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: spacing.md, paddingHorizontal: spacing.md },
  itemLabel: { flex: 1, minWidth: 0, color: colors.text, fontSize: 15 },
  pressed: { opacity: 0.72 },
  details: { gap: spacing.xs, paddingHorizontal: spacing.md, paddingBottom: spacing.sm },
  detailRow: { flexDirection: "row", gap: spacing.md },
  detailLabel: { width: 96, color: colors.textMuted, fontSize: 13 },
  detailValue: { flex: 1, minWidth: 0, color: colors.text, fontSize: 13 },
});
