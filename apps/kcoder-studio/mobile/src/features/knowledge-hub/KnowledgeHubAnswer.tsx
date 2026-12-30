import { useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import Markdown, { type RenderRules } from "react-native-markdown-display";
import { AlertTriangle, ChevronDown, ChevronRight, FileText } from "lucide-react-native";
import { createConversationMarkdownRules } from "@/features/conversation/markdown-presentation";
import { useTaskMarkdownStyles } from "@/features/task/taskStyles";
import { useInterfaceVersion } from "@/storage/interface-version";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { citationHandleOfLink, linkAnswerCitations, orderedChatReferences } from "../../../../shared/knowledgeHubLogic";
import type {
  KnowledgeHubChatFailure,
  KnowledgeHubChatFinishReason,
  KnowledgeHubChatReference,
  KnowledgeHubChatStage,
} from "../../../../shared/generated/contracts";
import { kt } from "./KnowledgeHubParts";
import { KnowledgeCitationSummary } from "./KnowledgeCitationSummary";
import { retrievalNoticeKeys } from "./knowledge-hub-text";
import { projectKnowledgeQaCitations } from "../../../../shared/knowledgeCitationCounts";

export interface KnowledgeHubAnswerView {
  answer: string;
  thinking: string;
  references: KnowledgeHubChatReference[];
  /** `streaming` while events still arrive; `pending` before the first event. */
  phase: "pending" | "streaming" | "done";
  stage: KnowledgeHubChatStage | null;
  finishReason: KnowledgeHubChatFinishReason | null;
  serverError: KnowledgeHubChatFailure | null;
  diagnostics?: Parameters<typeof retrievalNoticeKeys>[0];
}

/** The result of opening a citation; unavailable citations show the snapshot instead. */
export type CitationOpenResult = { opened: true } | { opened: false; reason: string };

export function KnowledgeHubQuestion({ text }: { text: string }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View testID="knowledge-hub-chat-question" style={styles.questionRow}>
      <Text selectable style={styles.question}>{text}</Text>
    </View>
  );
}

/**
 * One answer: collapsed reasoning, Markdown whose `[n]` markers become numbered citation
 * links, the source list and the outcome notes. Citations always resolve through the target.
 */
export function KnowledgeHubAnswer({ view, footer, onOpenCitation, referencesSettled = true }: {
  view: KnowledgeHubAnswerView;
  footer?: ReactNode;
  referencesSettled?: boolean;
  onOpenCitation: (reference: KnowledgeHubChatReference) => Promise<CitationOpenResult>;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const markdownStyles = useTaskMarkdownStyles();
  const interfaceVersion = useInterfaceVersion();
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [unavailable, setUnavailable] = useState<{ handle: string; reason: string } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const inFlight = useRef(false);
  const ordered = useMemo(() => orderedChatReferences(view.references), [view.references]);
  const content = useMemo(() => linkAnswerCitations(view.answer, view.references, index => `[${index}]`), [view.answer, view.references]);
  const streaming = view.phase !== "done";
  const cited = useMemo(
    () => projectKnowledgeQaCitations(view.answer, view.references),
    [view.answer, view.references],
  );
  const showProgress = streaming && (view.phase === "pending" || !view.answer);

  const open = async (reference: KnowledgeHubChatReference) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(reference.citationHandle);
    setUnavailable(null);
    try {
      const result = await onOpenCitation(reference);
      if (!result.opened) setUnavailable({ handle: reference.citationHandle, reason: result.reason });
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  };
  const rules = useMemo<RenderRules>(() => createConversationMarkdownRules(interfaceVersion, {
    link: (node, children, _parents, ruleStyles) => {
      const href = String(node.attributes.href ?? "");
      const handle = citationHandleOfLink(href);
      const reference = handle ? ordered.find(item => item.citationHandle === handle) : undefined;
      if (reference) return (
        <Text key={node.key} testID="knowledge-hub-inline-citation" accessibilityRole="link"
          accessibilityLabel={kt("citation.open", { index: reference.index, title: reference.docTitle || kt("citation.untitled") })}
          onPress={() => void open(reference)} style={styles.inlineCitation}>{children}</Text>
      );
      return (
        <Text key={node.key} accessibilityRole="link" style={ruleStyles.link}
          onPress={() => { if (/^https?:/i.test(href)) void Linking.openURL(href).catch(() => {}); }}>{children}</Text>
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [interfaceVersion, ordered, styles.inlineCitation]);
  const selected = ordered.find(item => item.citationHandle === unavailable?.handle) ?? null;
  const note = view.phase !== "done" ? null
    : view.finishReason === "noMatch" ? kt("chat.no_match")
      : view.finishReason === "cancelled" ? kt("chat.cancelled")
        : view.finishReason === "length" ? kt("chat.truncated") : null;

  return (
    <View testID="knowledge-hub-chat-answer" accessibilityState={{ busy: streaming }} style={styles.answer}>
      {view.thinking.trim() ? (
        <View>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: thinkingOpen }} onPress={() => setThinkingOpen(!thinkingOpen)} style={styles.thinkingToggle}>
            {thinkingOpen ? <ChevronDown size={14} color={colors.textMuted} /> : <ChevronRight size={14} color={colors.textMuted} />}
            <Text style={styles.muted}>{kt("chat.thinking")}</Text>
          </Pressable>
          {thinkingOpen ? <Text selectable style={styles.thinking}>{view.thinking}</Text> : null}
        </View>
      ) : null}
      {showProgress ? (
        <View testID="knowledge-hub-chat-progress" accessibilityRole="progressbar" style={styles.progress}>
          <ActivityIndicator size="small" color={colors.textMuted} />
          <Text style={styles.muted}>{kt(`chat.stage.${view.phase === "pending" && !view.stage ? "starting" : (view.stage ?? "unknown")}`)}</Text>
        </View>
      ) : null}
      {view.answer ? (
        <View testID="knowledge-hub-chat-answer-text">
          <Markdown rules={rules} style={markdownStyles}>{content}</Markdown>
        </View>
      ) : null}
      {cited.references.length > 0 ? (
        <View testID="knowledge-hub-chat-sources" style={styles.sources}>
          <Text style={styles.muted}>{kt("chat.sources")}</Text>
          {cited.references.map(reference => (
            <Pressable key={reference.citationHandle} testID="knowledge-hub-citation-chip" accessibilityRole="button"
              accessibilityLabel={kt("citation.open", { index: reference.index, title: reference.docTitle || kt("citation.untitled") })}
              accessibilityState={{ busy: pending === reference.citationHandle, expanded: unavailable?.handle === reference.citationHandle }}
              onPress={() => void open(reference)} style={({ pressed }) => [styles.chip, pressed && styles.pressed]}>
              {pending === reference.citationHandle ? <ActivityIndicator size="small" color={colors.textMuted} /> : <Text style={styles.chipIndex}>[{reference.index}]</Text>}
              <Text numberOfLines={1} style={styles.chipTitle}>{reference.docTitle || reference.kbName || kt("citation.untitled")}</Text>
              <Text style={styles.chipMeta}>{kt("citation.chunk", { index: reference.chunkIndex + 1 })}</Text>
            </Pressable>
          ))}
          {selected && unavailable ? (
            <View testID="knowledge-hub-citation-unavailable" accessibilityRole="summary" style={styles.snapshot}>
              <Text style={styles.snapshotReason}>{kt(`citation_open.${unavailable.reason}`)}</Text>
              <Text style={styles.chipMeta}>{kt("citation_open.snapshot")}</Text>
              <View style={styles.snapshotTitle}>
                <FileText size={14} color={colors.textMuted} />
                <Text numberOfLines={1} style={styles.chipTitle}>{selected.docTitle || kt("citation.untitled")}{selected.kbName ? ` · ${selected.kbName}` : ""}</Text>
              </View>
              {selected.excerpt ? <Text numberOfLines={5} selectable style={styles.muted}>{selected.excerpt}</Text> : null}
            </View>
          ) : null}
        </View>
      ) : null}
      {note ? <Text testID="knowledge-hub-chat-note" style={styles.muted}>{note}</Text> : null}
      {retrievalNoticeKeys(view.diagnostics).map(key => (
        <Text key={key} testID="knowledge-hub-chat-degradation" accessibilityLiveRegion="polite" style={styles.muted}>{kt(key)}</Text>
      ))}
      {view.phase === "done" && view.serverError ? (
        <View testID="knowledge-hub-chat-server-error" accessibilityRole="alert" style={styles.serverError}>
          <AlertTriangle size={16} color={colors.red} />
          <Text style={styles.serverErrorText}>
            {view.serverError.message ? kt("chat.failed", { message: view.serverError.message }) : kt("chat.failed_no_message")}
          </Text>
        </View>
      ) : null}
      {footer}
      {!streaming && referencesSettled && <KnowledgeCitationSummary counts={cited.counts} />}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  questionRow: { flexDirection: "row", justifyContent: "flex-end" },
  question: { maxWidth: "85%", color: colors.text, fontSize: 16, lineHeight: 24, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.chatMessage, backgroundColor: colors.userMessageSurface, borderWidth: 1, borderColor: colors.userMessageBorder },
  answer: { gap: spacing.sm, minWidth: 0 },
  muted: { color: colors.textMuted, fontSize: 13, lineHeight: 19 },
  thinkingToggle: { minHeight: 36, flexDirection: "row", alignItems: "center", gap: spacing.xs, alignSelf: "flex-start" },
  thinking: { color: colors.textMuted, fontSize: 13, lineHeight: 20, paddingLeft: spacing.md, borderLeftWidth: 2, borderLeftColor: colors.border },
  progress: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  inlineCitation: { color: colors.actionPrimary, fontWeight: "600" },
  sources: { gap: spacing.xs },
  chip: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface },
  pressed: { opacity: 0.72 },
  chipIndex: { color: colors.text, fontSize: 13, fontWeight: "600" },
  chipTitle: { flex: 1, minWidth: 0, color: colors.text, fontSize: 13 },
  chipMeta: { color: colors.textMuted, fontSize: 12 },
  snapshot: { gap: 4, padding: spacing.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border },
  snapshotReason: { color: colors.text, fontSize: 13, lineHeight: 19 },
  snapshotTitle: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  serverError: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm, padding: spacing.sm, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.red },
  serverErrorText: { flex: 1, minWidth: 0, color: colors.red, fontSize: 13, lineHeight: 19 },
});
