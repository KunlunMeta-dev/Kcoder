import { useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance } from "react-native";
import { ArrowUp, ChevronDown, MessageSquarePlus, Square, Trash2 } from "lucide-react-native";
import { Button } from "@/components/ui";
import { KeyboardSafeView } from "@/components/keyboard-safe-view";
import { requestConfirmation } from "@/platform/confirmation";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { isLiveTurn, type KnowledgeHubChatTurn } from "../../../../shared/knowledgeHubChatStore";
import type { KnowledgeHubChatReference, KnowledgeHubChatSession, KnowledgeHubKnowledgeBase } from "../../../../shared/generated/contracts";
import type { KnowledgeHubViewContext } from "./knowledge-hub-view";
import { MAX_QUERY_CHARS, useKnowledgeHubChat } from "./use-knowledge-hub-chat";
import { useAppActive, formatDate } from "./KnowledgeHubDocuments";
import { KnowledgeHubAnswer, KnowledgeHubQuestion, type CitationOpenResult } from "./KnowledgeHubAnswer";
import { FailureLine, LoadingLine, Notice, Sheet, failureText, kt } from "./KnowledgeHubParts";

/** Q&A over one knowledge base: server sessions, streamed answers with citations, stop. */
export function KnowledgeHubChat({ context, kb, onOpenCitation, retrySupported = false }: {
  context: KnowledgeHubViewContext;
  kb: KnowledgeHubKnowledgeBase;
  onOpenCitation: (reference: KnowledgeHubChatReference) => Promise<CitationOpenResult>;
  retrySupported?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const appActive = useAppActive();
  const chat = useKnowledgeHubChat(context, kb, appActive, retrySupported);
  const { targetName } = context;
  const [draft, setDraft] = useState("");
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const transcript = useRef<ScrollViewInstance>(null);
  const nearBottom = useRef(true);
  const { turn } = chat;
  const busy = chat.sending || isLiveTurn(turn);
  const query = draft.trim();
  const canSend = query.length > 0 && draft.length <= MAX_QUERY_CHARS && !busy;
  const sessionItems = chat.sessions?.items ?? [];
  const selectedSession = sessionItems.find(item => item.id === chat.selectedId);
  const title = (session: KnowledgeHubChatSession) => chat.sessionTitle(session) || kt("chat.untitled");
  const nextSessionCursor = chat.sessions?.next;
  const failedSessionsPage = chat.sessionsFailure;
  const confirmDelete = (session: KnowledgeHubChatSession) => requestConfirmation({
    title: kt("chat.delete_title"),
    message: kt("chat.delete_description", { title: title(session) }),
    confirmLabel: kt("chat.delete_action"),
    cancelLabel: kt("actions.cancel"),
    destructive: true,
    onConfirm: () => void chat.removeSession(session),
  });
  const send = () => {
    if (!canSend) return;
    void chat.send(query, () => setDraft(""), text => setDraft(current => current || text));
  };

  return (
    <KeyboardSafeView style={styles.root} testID="knowledge-hub-chat">
      <View style={styles.sessionBar}>
        <Pressable testID="knowledge-hub-chat-sessions" accessibilityRole="button" accessibilityLabel={kt("chat.session_choice")}
          onPress={() => setSessionsOpen(true)} style={styles.sessionPicker}>
          <Text numberOfLines={1} style={styles.sessionTitle}>{selectedSession ? title(selectedSession) : kt("chat.new_session")}</Text>
          <ChevronDown size={16} color={colors.textMuted} />
        </Pressable>
        <Pressable testID="knowledge-hub-chat-new" accessibilityRole="button" accessibilityLabel={kt("chat.new_session")}
          onPress={() => chat.select(null)} style={styles.iconButton}>
          <MessageSquarePlus size={20} color={colors.text} />
        </Pressable>
      </View>
      <ScrollView ref={transcript} testID="knowledge-hub-chat-transcript" style={styles.transcript} contentContainerStyle={styles.transcriptContent}
        keyboardShouldPersistTaps="handled"
        onScroll={event => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          nearBottom.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 160;
        }}
        scrollEventThrottle={64}
        onContentSizeChange={() => { if (nearBottom.current || turn?.status === "starting") transcript.current?.scrollToEnd({ animated: false }); }}>
        {chat.selectedId && chat.messages?.sessionId === chat.selectedId && chat.messages.next ? (
          <Button testID="knowledge-hub-chat-load-earlier" variant="ghost" disabled={chat.loadingMessages}
            onPress={() => void chat.loadMessages(chat.selectedId!, chat.messages!.next)}>{kt("chat.load_earlier")}</Button>
        ) : null}
        {chat.messagesFailure && chat.selectedId ? (
          <FailureLine failure={chat.messagesFailure} target={targetName} onRetry={() => void chat.loadMessages(chat.selectedId!)} />
        ) : null}
        {chat.selectedId && !chat.messages && chat.loadingMessages ? <LoadingLine label={kt("chat.loading_messages")} /> : null}
        {!chat.selectedId && !turn ? <Text testID="knowledge-hub-chat-empty" style={styles.empty}>{kt("chat.empty")}</Text> : null}
        {chat.history.map(message => message.role === "user"
          ? <KnowledgeHubQuestion key={message.id} text={message.content} />
          : <KnowledgeHubAnswer key={message.id} onOpenCitation={onOpenCitation} view={{
              answer: message.content, thinking: "", references: message.references, phase: "done", stage: null,
              finishReason: message.status === "cancelled" ? "cancelled" : message.status === "failed" ? "error" : null,
              serverError: message.error ?? (message.status === "failed" ? { code: "failed", message: "" } : null),
            }} footer={chat.retryable?.messageId === message.id ? (
              <Button testID="knowledge-hub-chat-retry-answer" variant="ghost" disabled={busy} onPress={() => void chat.retry()}>
                {kt("chat.retry_answer")}
              </Button>
            ) : null} />)}
        {turn ? <LiveTurn turn={turn} reconnecting={chat.reconnecting} onReconnect={() => void chat.reconnect()} onOpenCitation={onOpenCitation} /> : null}
      </ScrollView>
      {chat.notice ? <View style={styles.noticeBox}><FailureLine failure={chat.notice} target={targetName} /></View> : null}
      <View testID="knowledge-hub-chat-composer" style={styles.composer}>
        <TextInput testID="knowledge-hub-chat-input" accessibilityLabel={kt("chat.question")} placeholder={kt("chat.placeholder")}
          placeholderTextColor={colors.textDim} selectionColor={colors.blue} multiline value={draft} editable={!chat.sending}
          onChangeText={setDraft} style={styles.input} />
        {draft.length > MAX_QUERY_CHARS ? <Text style={styles.tooLong}>{kt("chat.too_long", { count: MAX_QUERY_CHARS })}</Text> : null}
        {turn?.status === "streaming" ? (
          <Pressable testID="knowledge-hub-chat-stop" accessibilityRole="button" accessibilityLabel={turn.stopping ? kt("chat.stopping") : kt("chat.stop")}
            disabled={turn.stopping || !turn.streamId} onPress={() => void chat.stop()} style={[styles.sendButton, styles.stopButton, turn.stopping && styles.disabled]}>
            <Square size={16} color={colors.text} fill={colors.text} />
          </Pressable>
        ) : (
          <Pressable testID="knowledge-hub-chat-send" accessibilityRole="button" accessibilityLabel={kt("chat.send")} disabled={!canSend}
            onPress={send} style={[styles.sendButton, !canSend && styles.disabled]}>
            <ArrowUp size={20} color={colors.actionPrimaryText} />
          </Pressable>
        )}
      </View>
      <Sheet visible={sessionsOpen} testID="knowledge-hub-chat-session-sheet" title={kt("chat.sessions")} onClose={() => setSessionsOpen(false)}>
        <Pressable testID="knowledge-hub-chat-session-new" accessibilityRole="button" onPress={() => { chat.select(null); setSessionsOpen(false); }} style={styles.sessionRow}>
          <MessageSquarePlus size={18} color={colors.text} />
          <Text style={styles.sessionRowTitle}>{kt("chat.new_session")}</Text>
        </Pressable>
        {failedSessionsPage ? <FailureLine failure={failedSessionsPage.cause} target={targetName} retrying={chat.sessionsLoading}
          onRetry={() => void chat.loadSessions(failedSessionsPage.cursor)} /> : null}
        {chat.sessions === null && !chat.sessionsFailure ? <LoadingLine label={kt("chat.loading_sessions")} />
          : sessionItems.length === 0 ? <Text testID="knowledge-hub-chat-no-sessions" style={styles.empty}>{kt("chat.no_sessions")}</Text>
            : sessionItems.map(session => (
              <View key={session.id} style={[styles.sessionRow, session.id === chat.selectedId && styles.sessionSelected]}>
                <Pressable testID={`knowledge-hub-chat-session-${session.id}`} accessibilityRole="radio" accessibilityState={{ checked: session.id === chat.selectedId }}
                  onPress={() => { chat.select(session.id); setSessionsOpen(false); }} style={styles.sessionMain}>
                  <Text numberOfLines={1} style={styles.sessionRowTitle}>{title(session)}</Text>
                  <Text numberOfLines={1} style={styles.sessionMeta}>{chat.live.has(session.id) ? kt("chat.answering") : formatDate(session.lastMessageAt ?? session.updatedAt)}</Text>
                </Pressable>
                <Pressable testID={`knowledge-hub-chat-delete-${session.id}`} accessibilityRole="button" accessibilityLabel={kt("chat.delete_named", { title: title(session) })}
                  onPress={() => confirmDelete(session)} style={styles.iconButton}>
                  <Trash2 size={18} color={colors.textMuted} />
                </Pressable>
              </View>
            ))}
        {nextSessionCursor ? (
          <Button testID="knowledge-hub-chat-sessions-more" variant="ghost" disabled={chat.sessionsLoading}
            onPress={() => void chat.loadSessions(nextSessionCursor)}>
            {kt(chat.sessionsLoading ? "chat.loading_sessions" : "actions.load_more")}
          </Button>
        ) : null}
      </Sheet>
    </KeyboardSafeView>
  );
}

function LiveTurn({ turn, reconnecting, onReconnect, onOpenCitation }: {
  turn: KnowledgeHubChatTurn; reconnecting: boolean; onReconnect: () => void;
  onOpenCitation: (reference: KnowledgeHubChatReference) => Promise<CitationOpenResult>;
}) {
  const phase = turn.status === "complete" || turn.status === "interrupted" || turn.status === "failed" ? "done"
    : turn.lastSeq === 0 && !turn.answer ? "pending" : "streaming";
  return (
    <View testID="knowledge-hub-chat-live" style={{ gap: spacing.lg }}>
      {turn.question !== null ? <KnowledgeHubQuestion text={turn.question} /> : null}
      <KnowledgeHubAnswer onOpenCitation={onOpenCitation} referencesSettled={turn.status === "complete"}
        view={{ answer: turn.answer, thinking: turn.thinking, references: turn.references, phase, stage: turn.stage,
          finishReason: turn.finishReason, serverError: turn.serverError, diagnostics: turn.diagnostics }}
        footer={turn.status === "interrupted" ? (
          <Notice testID="knowledge-hub-chat-interrupted" tone="warning" text={kt("chat.interrupted")}
            action={reconnecting ? undefined : kt("chat.reconnect")} onAction={onReconnect} />
        ) : turn.status === "failed" && turn.failure ? (
          <FailureLine failure={turn.failure} testID="knowledge-hub-chat-failure" />
        ) : turn.failure ? <Text accessibilityRole="alert" testID="knowledge-hub-chat-stop-failure">{failureText(turn.failure)}</Text> : null} />
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  sessionBar: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.lg },
  sessionPicker: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface },
  sessionTitle: { flex: 1, minWidth: 0, color: colors.text, fontSize: 14, fontWeight: "500" },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
  transcript: { flex: 1, minHeight: 0 },
  transcriptContent: { gap: spacing.lg, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  empty: { color: colors.textMuted, fontSize: 14, lineHeight: 21, textAlign: "center", paddingVertical: spacing.xl },
  noticeBox: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xs },
  composer: { flexDirection: "row", alignItems: "flex-end", gap: spacing.sm, marginHorizontal: spacing.lg, marginBottom: spacing.sm, paddingLeft: spacing.md, paddingRight: 6, paddingVertical: 6, borderRadius: radius.chatComposer, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background },
  input: { flex: 1, minWidth: 0, minHeight: 44, maxHeight: 120, color: colors.text, fontSize: 16, paddingTop: 10, paddingBottom: 10 },
  tooLong: { color: colors.red, fontSize: 12, alignSelf: "center" },
  sendButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: colors.actionPrimary },
  stopButton: { backgroundColor: colors.surfaceRaised, borderWidth: 1, borderColor: colors.borderAccent },
  disabled: { opacity: 0.45 },
  sessionRow: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingLeft: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface },
  sessionSelected: { backgroundColor: colors.actionTint },
  sessionMain: { flex: 1, minWidth: 0, minHeight: 52, justifyContent: "center" },
  sessionRowTitle: { flex: 1, minWidth: 0, color: colors.text, fontSize: 15 },
  sessionMeta: { color: colors.textMuted, fontSize: 12 },
});
