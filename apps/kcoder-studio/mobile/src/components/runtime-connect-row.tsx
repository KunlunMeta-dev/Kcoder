import { ChevronRight } from "lucide-react-native";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { t } from "@/i18n";
import { spacing, useTheme } from "@/theme";

export function RuntimeConnectRow({ targetLabel, testID, onPress }: {
  targetLabel: string;
  testID: string;
  onPress(): void;
}) {
  const { colors } = useTheme();
  return <Pressable testID={testID} accessibilityRole="button"
    accessibilityLabel={t("home.view_all_sessions_for", { p0: targetLabel })}
    onPress={onPress} style={({ pressed }) => [styles.row, { borderColor: colors.border,
      backgroundColor: pressed ? colors.surfaceHover : undefined }]}>
    <View style={styles.copy}>
      <Text numberOfLines={1} style={{ color: colors.text }}>{targetLabel}</Text>
      <Text style={{ color: colors.textMuted }}>{t("home.runtime_connection_deferred")}</Text>
    </View>
    <ChevronRight size={16} color={colors.textDim} />
  </Pressable>;
}

const styles = StyleSheet.create({
  row: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth },
  copy: { flex: 1, minWidth: 0, gap: spacing.xs },
});
