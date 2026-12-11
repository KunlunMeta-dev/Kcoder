import { useState, type ReactNode } from "react";
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, RefreshCw, X } from "lucide-react-native";
import { setStringAsync } from "expo-clipboard";
import { failureText, kt } from "./knowledge-hub-text";
import { useModalFocusTrap } from "@/components/use-modal-focus-trap";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  isTerminalDocumentStatus,
  knowledgeHubFailureDetails,
  type KnowledgeHubFailure,
} from "../../../../shared/knowledgeHubLogic";
import type { KnowledgeHubDocumentStatusKind } from "../../../../shared/generated/contracts";

export { failureText, kt } from "./knowledge-hub-text";

/** `HH:MM` in the device locale, for "last failed at" notices. */
export function clockTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** One actionable line; request ID, version and raw codes stay behind the details toggle. */
export function FailureLine({ failure, target, serverVersion, onRetry, retrying = false, testID = "knowledge-hub-failure" }: {
  failure: KnowledgeHubFailure; target?: string; serverVersion?: string; onRetry?: () => void; retrying?: boolean; testID?: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const details = knowledgeHubFailureDetails(failure, serverVersion);
  return (
    <View testID={testID} accessibilityRole="alert" style={styles.failure}>
      {/* A non-accessible marker lets tests identify the failure class without parsing copy. */}
      <View testID={`${testID}-kind-${failure.kind}`} accessible={false} importantForAccessibility="no-hide-descendants" style={styles.marker} />
      <View style={styles.row}>
        <AlertTriangle size={16} color={colors.red} />
        <Text style={styles.failureText}>{failureText(failure, target)}</Text>
      </View>
      <View style={styles.actions}>
        {details.length > 0 ? (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.inlineAction}>
            {open ? <ChevronDown size={14} color={colors.textMuted} /> : <ChevronRight size={14} color={colors.textMuted} />}
            <Text style={styles.muted}>{kt("details.toggle")}</Text>
          </Pressable>
        ) : null}
        {onRetry ? (
          <Pressable accessibilityRole="button" disabled={retrying} onPress={onRetry} style={[styles.inlineAction, retrying && styles.disabled]}>
            <RefreshCw size={14} color={colors.text} />
            <Text style={styles.actionText}>{kt("actions.retry")}</Text>
          </Pressable>
        ) : null}
      </View>
      {open ? details.map(([label, value]) => (
        <Text key={label} selectable style={styles.detail}>{kt(`details.${label}`)}: {value}</Text>
      )) : null}
    </View>
  );
}

/** The last successful projection stays visible after an unreachable refresh. */
export function StaleNotice({ failedAt, onRetry, retrying = false }: { failedAt: number; onRetry: () => void; retrying?: boolean }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View testID="knowledge-hub-stale" accessibilityRole="summary" style={styles.stale}>
      <AlertTriangle size={16} color={colors.yellow} />
      <Text style={styles.staleText}>{kt("stale.notice", { time: clockTime(failedAt) })}</Text>
      <Pressable testID="knowledge-hub-stale-retry" accessibilityRole="button" disabled={retrying} onPress={onRetry} style={[styles.inlineAction, retrying && styles.disabled]}>
        <Text style={styles.actionText}>{kt("actions.retry")}</Text>
      </Pressable>
    </View>
  );
}

export function Notice({ text, tone = "neutral", action, onAction, testID }: {
  text: string; tone?: "neutral" | "warning"; action?: string; onAction?: () => void; testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View testID={testID} accessibilityRole="summary" style={[styles.notice, tone === "warning" && styles.stale]}>
      <Text style={styles.noticeText}>{text}</Text>
      {action && onAction ? (
        <Pressable accessibilityRole="button" onPress={onAction} style={styles.noticeButton}>
          <Text style={styles.actionText}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function LoadingLine({ label }: { label: string }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View testID="knowledge-hub-loading" accessibilityRole="progressbar" accessibilityLabel={label} style={styles.loading}>
      <ActivityIndicator size="small" color={colors.textMuted} />
      <Text style={styles.muted}>{label}</Text>
    </View>
  );
}

export function StatusChip({ status }: { status: KnowledgeHubDocumentStatusKind }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const pending = !isTerminalDocumentStatus(status);
  const tone = status === "ready" ? colors.green : status === "failed" ? colors.red : pending ? colors.yellow : colors.textMuted;
  return (
    <View testID={`knowledge-hub-status-${status}`} style={[styles.chip, { borderColor: tone }]}>
      {pending ? <ActivityIndicator size="small" color={tone} style={{ transform: [{ scale: 0.6 }] }} /> : null}
      <Text style={[styles.chipText, { color: tone }]} numberOfLines={1}>{kt(`doc_status.${status}`)}</Text>
    </View>
  );
}

/** Compact segmented tabs; each option is at least 44 points tall. */
export function Segmented<T extends string>({ label, value, options, onChange, testIDPrefix }: {
  label: string; value: T; options: Array<{ value: T; label: string }>; onChange: (value: T) => void; testIDPrefix: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View accessibilityRole="tablist" accessibilityLabel={label} style={styles.segmented}>
      {options.map(option => {
        const selected = option.value === value;
        return (
          <Pressable key={option.value} testID={`${testIDPrefix}-${option.value}`} accessibilityRole="tab"
            accessibilityState={{ selected }} aria-selected={Platform.OS === "web" ? selected : undefined}
            onPress={() => onChange(option.value)} style={[styles.segment, selected && styles.segmentSelected]}>
            <Text numberOfLines={1} style={[styles.segmentText, selected && styles.segmentTextSelected]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Bottom sheet with a title, close button and scrollable content. */
export function Sheet({ visible, title, onClose, children, testID, footer }: {
  visible: boolean; title: string; onClose: () => void; children: ReactNode; testID: string; footer?: ReactNode;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const ref = useModalFocusTrap(visible, onClose);
  return (
    <Modal visible={visible} transparent animationType={Platform.OS === "web" ? "none" : "slide"} onRequestClose={onClose} accessibilityLabel={title}>
      <View style={styles.sheetRoot}>
        <Pressable accessibilityLabel={kt("actions.close")} style={styles.overlay} onPress={onClose} />
        <View testID={testID} ref={ref} role="dialog" accessibilityViewIsModal
          style={[styles.sheet, { maxHeight: Math.max(0, window.height - insets.top - spacing.lg), paddingBottom: Math.max(insets.bottom, spacing.lg) }]}>
          <View style={styles.sheetHeader}>
            <Text accessibilityRole="header" numberOfLines={2} style={styles.sheetTitle}>{title}</Text>
            <Pressable testID={`${testID}-close`} accessibilityRole="button" accessibilityLabel={kt("actions.close")} onPress={onClose} style={styles.iconButton}>
              <X size={20} color={colors.textMuted} />
            </Pressable>
          </View>
          <ScrollView style={styles.sheetBody} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetContent}>{children}</ScrollView>
          {footer}
        </View>
      </View>
    </Modal>
  );
}

/** Copy a `kh1:` citation handle; feedback keeps the control's geometry. */
export function CopyCitationButton({ handle }: { handle: string }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [copied, setCopied] = useState(false);
  return (
    <Pressable testID="knowledge-hub-copy-citation" accessibilityRole="button"
      accessibilityLabel={copied ? kt("citation.copied") : kt("citation.copy")}
      onPress={() => {
        void setStringAsync(handle).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }, () => setCopied(false));
      }} style={styles.inlineAction}>
      {copied ? <Check size={14} color={colors.green} /> : <Copy size={14} color={colors.textMuted} />}
      <Text style={styles.muted}>{kt("citation.copy")}</Text>
    </Pressable>
  );
}

export const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  marker: { width: 0, height: 0 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm },
  failure: { gap: spacing.xs, borderRadius: radius.lg, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.red },
  failureText: { flex: 1, minWidth: 0, color: colors.red, fontSize: 14, lineHeight: 20 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.md },
  inlineAction: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.xs },
  actionText: { color: colors.text, fontSize: 14, fontWeight: "600" },
  muted: { color: colors.textMuted, fontSize: 13 },
  detail: { color: colors.textMuted, fontSize: 12, lineHeight: 17 },
  disabled: { opacity: 0.45 },
  stale: { flexDirection: "row", alignItems: "center", gap: spacing.sm, borderRadius: radius.lg, paddingLeft: spacing.md, paddingRight: spacing.xs, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.yellow },
  staleText: { flex: 1, minWidth: 0, color: colors.text, fontSize: 13, lineHeight: 19, paddingVertical: spacing.sm },
  notice: { flexDirection: "row", alignItems: "center", gap: spacing.sm, borderRadius: radius.lg, paddingLeft: spacing.md, paddingRight: spacing.xs, minHeight: 44, backgroundColor: colors.surface },
  noticeText: { flex: 1, minWidth: 0, color: colors.text, fontSize: 13, lineHeight: 19, paddingVertical: spacing.sm },
  noticeButton: { minHeight: 44, justifyContent: "center", paddingHorizontal: spacing.sm },
  loading: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: spacing.sm, paddingVertical: spacing.xl },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", borderWidth: 1, borderRadius: radius.pill, paddingHorizontal: spacing.sm, paddingVertical: 2 },
  chipText: { fontSize: 12 },
  segmented: { flexDirection: "row", gap: 4, padding: 4, borderRadius: radius.xl, backgroundColor: colors.surface },
  segment: { flex: 1, minHeight: 40, alignItems: "center", justifyContent: "center", borderRadius: radius.lg, paddingHorizontal: spacing.sm },
  segmentSelected: { backgroundColor: colors.surfaceRaised, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  segmentText: { color: colors.textMuted, fontSize: 14 },
  segmentTextSelected: { color: colors.text, fontWeight: "600" },
  sheetRoot: { flex: 1, justifyContent: "flex-end", alignItems: "center" },
  overlay: { ...StyleSheet.absoluteFill, backgroundColor: colors.overlay },
  sheet: { width: "100%", maxWidth: 720, flexShrink: 1, paddingHorizontal: spacing.lg, paddingTop: spacing.md, borderTopLeftRadius: radius.settingsGroup, borderTopRightRadius: radius.settingsGroup, backgroundColor: colors.settingsGroupBackground },
  sheetHeader: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.sm },
  sheetTitle: { flex: 1, minWidth: 0, color: colors.text, fontSize: 17, fontWeight: "600" },
  sheetBody: { flexShrink: 1 },
  sheetContent: { gap: spacing.md, paddingBottom: spacing.sm },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
});
