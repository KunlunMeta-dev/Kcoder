import { StyleSheet, Text, View } from "react-native";
import { spacing, useThemedStyles, type ThemeColors } from "@/theme";
import type { KnowledgeCitationCount } from "../../../../shared/knowledgeCitationCounts";
import { kt } from "./knowledge-hub-text";

export function KnowledgeCitationSummary({ counts }: { counts: readonly KnowledgeCitationCount[] }) {
  const styles = useThemedStyles(makeStyles);
  if (!counts.length) return null;
  return (
    <View testID="knowledge-citation-summary" style={styles.row}>
      <Text style={styles.label}>{kt("citation_summary.title")}</Text>
      {counts.map(({ key, name, count }) => (
        <Text key={key} style={styles.source}>
          {kt(count === 1 ? "citation_summary.library_one" : "citation_summary.library", {
            name: name || kt("citation_summary.unknown_library"), count,
          })}
        </Text>
      ))}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, marginTop: spacing.xs, alignItems: "baseline" },
  label: { color: colors.textMuted, fontSize: 12 },
  source: { color: colors.textMuted, fontSize: 12, marginLeft: spacing.xs, maxWidth: "100%" },
});
