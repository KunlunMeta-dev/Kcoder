import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { SettingsGroup } from "@/components/settings/settings-layout";
import { useSettingsTarget } from "@/components/settings/SettingsTargetContext";
import {
  evolutionStatusTotals,
  readTargetEvolutionStatus,
  supportsTargetEvolution,
  type TargetEvolutionStatus,
} from "@/storage/target-evolution";
import { spacing, useThemedStyles, type ThemeColors } from "@/theme";

/** Read-only self-evolution status for the selected target; editing stays in Studio. */
export function EvolutionStatusSummary() {
  useLocale();
  const target = useSettingsTarget();
  const supported = target.ready && supportsTargetEvolution(target.capabilities);
  const [state, setState] = useState<{ identity: string; status: TargetEvolutionStatus | null; failed: boolean } | null>(null);
  const generation = useRef(0);
  const identity = target.targetIdentity;
  const request = target.request;

  useEffect(() => {
    if (!supported || !identity) return;
    const ticket = ++generation.current;
    readTargetEvolutionStatus(request).then(
      (status) => {
        if (generation.current === ticket) setState({ identity, status, failed: false });
      },
      () => {
        if (generation.current === ticket) setState({ identity, status: null, failed: true });
      },
    );
    return () => {
      generation.current += 1;
    };
  }, [identity, request, supported]);

  if (!supported) return null;
  const current = state?.identity === identity ? state : null;
  return <EvolutionStatusView status={current?.status ?? null} failed={current?.failed ?? false} />;
}

export function EvolutionStatusView({ status, failed }: { status: TargetEvolutionStatus | null; failed: boolean }) {
  const styles = useThemedStyles(makeStyles);
  const totals = status ? evolutionStatusTotals(status) : null;
  return (
    <SettingsGroup title={t("evolution.title")} testID="settings-evolution-status">
      {failed ? (
        <Text accessibilityRole="alert" style={styles.error}>{t("evolution.load_failed")}</Text>
      ) : !status || !totals ? (
        <Text accessibilityLiveRegion="polite" style={styles.note}>{t("evolution.loading")}</Text>
      ) : (
        <View style={styles.body}>
          <Text testID="settings-evolution-enabled" style={styles.value}>
            {t(status.enabled ? "evolution.enabled" : "evolution.disabled")}
            {" · "}
            {t(`evolution.mode_${status.mode}`)}
          </Text>
          {status.disabledReason ? (
            <Text style={styles.note}>{t(`evolution.reason_${status.disabledReason}`)}</Text>
          ) : null}
          {status.diagnostics?.projectScopeIssue ? (
            <Text testID="settings-evolution-project-scope" style={styles.note}>
              {t(`evolution.project_scope_${status.diagnostics.projectScopeIssue}`)}
            </Text>
          ) : null}
          <Text testID="settings-evolution-counts" style={styles.note}>
            {t("evolution.counts", {
              types: status.targets.filter((item) => item.implemented && item.enabled).length,
              learned: totals.learnedItems,
              pending: totals.pendingProposals,
            })}
          </Text>
          <Text style={styles.note}>{t("evolution.read_only")}</Text>
        </View>
      )}
    </SettingsGroup>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  body: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, gap: spacing.xs },
  value: { color: colors.text, fontSize: 14, fontWeight: "600", lineHeight: 20 },
  note: { color: colors.textMuted, fontSize: 12, lineHeight: 18 },
  error: { color: colors.red, fontSize: 12, lineHeight: 18, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
});
