import { useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { PencilLine, Trash2, X } from "lucide-react-native";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { Button } from "@/components/ui";
import { KeyboardSafeView } from "@/components/keyboard-safe-view";
import { MAX_TASK_MESSAGE_CHARACTERS } from "@/protocol/task-message-limits";
import type { QueuedTaskMessage } from "@/runtime/task-message-queue";
import { radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { useInterfaceVersion } from "@/storage/interface-version";
import { v3ConversationPalette } from "@/features/interface/v3-styles";

/** Real queued messages use compact rows; transient disclosure state never owns the queue. */
export function TaskComposerNotices({ owner, messages, notice, editable, onEdit, onRemove, onDismissNotice }: {
  owner: object;
  messages: readonly QueuedTaskMessage[];
  notice: string | null;
  editable: boolean;
  onEdit(id: string, expectedContent: string, content: string): Promise<void>;
  onRemove(id: string): void;
  onDismissNotice(): void;
}) {
  useLocale();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const v3 = useInterfaceVersion() === "v3";
  const actionColor = v3 ? v3ConversationPalette(colors).goalAction : colors.textMuted;
  const latestOwner = useRef(owner);
  latestOwner.current = owner;
  const saving = useRef<{ owner: object } | null>(null);
  const [editing, setEditing] = useState<{ owner: object; message: QueuedTaskMessage; content: string; busy: boolean; error: boolean } | null>(null);
  const current = editing?.owner === owner ? editing : null;
  const live = current ? messages.find(message => message.id === current.message.id) : undefined;
  const canSave = Boolean(current && live && editable && !live.staging && !current.busy &&
    (current.content.trim() || live.attachments.length));
  const save = async () => {
    if (!current || !canSave || latestOwner.current !== owner || saving.current?.owner === owner) return;
    const operation = { owner };
    saving.current = operation;
    setEditing({ ...current, busy: true, error: false });
    try {
      await onEdit(current.message.id, current.message.content, current.content);
      if (latestOwner.current === owner) setEditing(null);
    } catch {
      if (latestOwner.current === owner) setEditing({ ...current, busy: false, error: true });
    } finally { if (saving.current === operation) saving.current = null; }
  };
  if (!messages.length && !notice && !current) return null;
  return <View testID="composer-notices" style={v3 ? styles.v3Root : undefined}>
    {notice ? <View style={[styles.row, v3 && styles.v3Row]}>
      <Text accessibilityLiveRegion="polite" style={styles.copy}>{notice}</Text>
      <Pressable testID="dismiss-composer-notice" accessibilityRole="button" accessibilityLabel={t("common.close")}
        onPress={onDismissNotice} style={styles.action}><X size={18} color={actionColor} /></Pressable>
    </View> : null}
    {messages.length ? <ScrollView testID="queued-messages" style={styles.list} nestedScrollEnabled
      keyboardShouldPersistTaps="handled" contentContainerStyle={styles.listContent}>
      {messages.map((message, index) => {
        const busy = Boolean(current?.busy && current.message.id === message.id);
        const disabled = message.staging || busy;
        const label = message.content || t("task.attachments", { p0: message.attachments.length });
        return <View key={message.id} testID={`queued-message-${index}`} style={[styles.row, v3 && styles.v3Row]}>
          <View style={styles.copy}>
            <Text numberOfLines={1} style={styles.content}>{label}</Text>
            {message.staging ? <Text style={styles.meta}>{t("task.saving_queued_message")}</Text> : null}
            {message.attachments.length ? <Text style={styles.meta}>{t("task.attachments", { p0: message.attachments.length })}</Text> : null}
          </View>
          <Pressable testID={`edit-queued-message-${index}`} accessibilityRole="button"
            accessibilityLabel={`${t("task.edit_queued_message")} · ${label}`} disabled={disabled || !editable}
            accessibilityState={{ disabled: disabled || !editable }}
            onPress={() => setEditing({ owner, message, content: message.content, busy: false, error: false })}
            style={[styles.action, (disabled || !editable) && styles.disabled]}><PencilLine size={18} color={actionColor} /></Pressable>
          <Pressable testID={`remove-queued-message-${index}`} accessibilityRole="button"
            accessibilityLabel={t("task.remove_queued_message", { p0: label })} disabled={disabled}
            accessibilityState={{ disabled }} onPress={() => onRemove(message.id)}
            style={[styles.action, disabled && styles.disabled]}><Trash2 size={18} color={actionColor} /></Pressable>
        </View>;
      })}
    </ScrollView> : null}
    <Modal visible={Boolean(current)} transparent animationType="slide" onRequestClose={() => { if (!current?.busy) setEditing(null); }}>
      {current ? <KeyboardSafeView scope="modal" style={styles.overlay}>
        <ScrollView keyboardShouldPersistTaps="handled" style={styles.sheetScroll} contentContainerStyle={styles.sheet} accessibilityViewIsModal>
          <View style={styles.heading}><Text style={styles.content}>{t("task.edit_queued_message")}</Text>
            <Pressable testID="queued-message-edit-close" accessibilityRole="button" accessibilityLabel={t("common.close")}
              disabled={current.busy} onPress={() => setEditing(null)} style={styles.action}><X size={20} color={colors.textMuted} /></Pressable></View>
          <TextInput testID="queued-message-edit-input" accessibilityLabel={t("task.edit_queued_message")} multiline
            maxLength={MAX_TASK_MESSAGE_CHARACTERS} value={current.content} editable={!current.busy}
            onChangeText={content => setEditing({ ...current, content })} style={styles.input} />
          {!live || !editable || current.error ? <Text testID="queued-message-edit-error" accessibilityRole="alert" style={styles.error}>
            {t(!live || !editable ? "task.queued_message_edit_unavailable" : "task.queued_message_edit_failed")}</Text> : null}
          <Button testID="queued-message-edit-save" disabled={!canSave} loading={current.busy} onPress={() => void save()}>{t("task.save_queued_message")}</Button>
        </ScrollView>
      </KeyboardSafeView> : null}
    </Modal>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  v3Root: { marginHorizontal: spacing.md, marginBottom: spacing.xs },
  list: { maxHeight: 144, flexGrow: 0 }, listContent: { gap: spacing.xs },
  row: { minHeight: 44, flexDirection: "row", alignItems: "center", paddingLeft: spacing.sm,
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceRaised },
  v3Row: { borderColor: colors.surfaceRaised, backgroundColor: v3ConversationPalette(colors).goalSurface },
  copy: { flex: 1, minWidth: 0, color: colors.text, paddingVertical: spacing.xs },
  content: { color: colors.text, fontSize: 12, lineHeight: 18 }, meta: { color: colors.textDim, fontSize: 10, lineHeight: 16 },
  action: { width: 44, height: 44, alignItems: "center", justifyContent: "center" }, disabled: { opacity: 0.4 },
  heading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  overlay: { flex: 1, justifyContent: "center", backgroundColor: colors.overlay, padding: spacing.lg },
  sheetScroll: { flexGrow: 0, maxHeight: "100%" }, sheet: { padding: spacing.lg, gap: spacing.sm, borderRadius: radius.lg, backgroundColor: colors.surfaceRaised },
  input: { minHeight: 100, maxHeight: 200, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md,
    color: colors.text, padding: spacing.md, textAlignVertical: "top" }, error: { color: colors.red, fontSize: 12 },
});
