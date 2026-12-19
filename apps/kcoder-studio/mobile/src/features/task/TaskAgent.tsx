import { useConversationModelLabel } from "./use-conversation-model-label";
import { useRememberDraftProject } from "./useLastDraftProject";
import { useInterfaceVersion } from "@/storage/interface-version";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { ApprovalCard, AsyncQuestionCard, AsyncQuestionListError, QuestionCard, interactionCardIdentity } from "@/components/interaction-cards";
import { reasoningEffortLabel } from "@/storage/new-workspace-preferences";
import { spacing } from "@/theme";
import { ArchiveRestore } from "lucide-react-native";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { CachedTaskComposer, ComposerMetaRow, TaskComposer } from "./TaskComposer";
import { TaskGoalControls } from "./TaskGoalControls";
import { TaskComposerNotices } from "./TaskComposerNotices";
import { TaskPlanControls } from "./TaskPlanControls";
import { composerBottomPadding, useKeyboardVisible } from "@/components/use-keyboard-visible";
import { TaskPermissionSelector } from "./TaskPermissionSelector";
import { LiveTaskExpertSelector } from "./TaskExpertSelector";
import { TaskInteractions } from "./TaskInteractions";
import { useTaskAppearance } from "./taskStyles";
import { TaskSubagents, taskSubagentViewKey } from "./TaskSubagents";
import { JumpToLatestButton, TaskTranscript, type TranscriptReadAnchor } from "./TaskTranscript";
import { handleTranscriptLayoutChange } from "./useTaskHistory";
import { type AgentPanelProps } from "./types";
import { useTaskAgentState } from "./useTaskAgentState";
import { useTaskAttachments } from "./useTaskAttachments";
import { useTaskCommands } from "./useTaskCommands";
import { useTaskHistory } from "./useTaskHistory";
import { useTaskModelPreferences } from "./useTaskModelPreferences";
import { useTaskSending } from "./useTaskSending";
import { useTranscriptActions } from "./useTranscriptActions";
import { selectorForInteraction } from "@/runtime/task-runtime/interactions";
import { interruptedTurnRecoveryForDraft } from "@/runtime/task-runtime/interrupted-turn-recovery";
import { ComposerFloatingLayer } from "./ComposerFloatingLayer";
import { TaskConnectionNotice } from "./TaskConnectionNotice";
import { Button } from "@/components/ui";
import { useRouter } from "expo-router";
import { getQuestionDisposition } from "../../../../shared/composerQuestionDisposition";

export function AgentPanel(props: AgentPanelProps & { draftFlushRef?: RefObject<(() => Promise<void>) | null>; planOpenRequest?: object; permissionOpenRequest?: object; expertOpenRequest?: object; subagentsOpenRequest?: object; quickPhrasesOpenRequest?: object; workspaceReady?: boolean; displayOwner?: object; searchOpen?: boolean; onSearchClose?(): void; initialReadAnchor?: TranscriptReadAnchor; onReadAnchor?(anchor: TranscriptReadAnchor, userDecision?: boolean): void }) {
  useLocale();
  const router = useRouter();
  const { styles } = useTaskAppearance();
  const workspaceReady = props.workspaceReady !== false;
  const state = useTaskAgentState(props, workspaceReady);
  useEffect(() => {
    const ref = props.draftFlushRef;
    if (!ref || !workspaceReady) return;
    const flush = () => Promise.resolve(props.onDraftChange?.(state.latestInputRef.current || undefined));
    ref.current = flush;
    return () => { if (ref.current === flush) ref.current = null; };
  }, [props.draftFlushRef, props.onDraftChange, workspaceReady, state.latestInputRef]);
  const history = useTaskHistory(state);
  const { task, snapshot, bottomInset, showJumpToLatest } = history;
  const historyReadOnly = task.isHistoryReadOnly();
  const v3 = useInterfaceVersion() === "v3";
  const jumpInComposer = v3 && workspaceReady && !snapshot.archivedAt;
  const latestAction = showJumpToLatest ? <JumpToLatestButton model={history} onReadAnchor={props.onReadAnchor} inComposer={jumpInComposer} /> : null;
  const focused = useIsFocused();
  useRememberDraftProject(props.profile ?? null, props.server, snapshot.cwd,
    v3 && !props.demo && focused && workspaceReady && snapshot.connected && snapshot.configurationReady !== false);
  const actions = useTranscriptActions(task, workspaceReady && !historyReadOnly && !props.demo && Boolean(props.profile && props.server));
  const transcriptOwnerRef = useRef<object | undefined>(props.displayOwner ?? task);
  transcriptOwnerRef.current = props.displayOwner ?? task;
  return (
    <ComposerFloatingLayer style={styles.panel}>
      {workspaceReady && !historyReadOnly ? <TaskSubagents key={taskSubagentViewKey(task)} task={task} bottomInset={bottomInset}
        hideTrigger openRequest={props.subagentsOpenRequest}
        focusQuestion={snapshot.interaction?.kind === "question" && snapshot.interaction.sourceAgent
          ? snapshot.interaction : null}
        sourceAgentRouteFocus={props.interactionRouteSourceAgentFocus ?? null} /> : null}
      <View key="history" onLayout={(event) => handleTranscriptLayoutChange({
        ...history,
        ownerRef: transcriptOwnerRef,
      }, event)} style={styles.messageListStage}>
        <TaskTranscript connectionNoticeOwned actions={actions} searchOpen={props.searchOpen} onSearchClose={props.onSearchClose} model={{ ...history, displayOwner: props.displayOwner }} readOnly={!workspaceReady || historyReadOnly}
          initialAnchor={props.initialReadAnchor} onReadAnchor={props.onReadAnchor} />
        {!jumpInComposer ? latestAction : null}
      </View>
      {v3 && workspaceReady && !historyReadOnly ? <TaskPlanControls owner={task} snapshot={snapshot} openRequest={props.planOpenRequest} /> : null}
      <TaskConnectionNotice key={snapshot.threadId} snapshot={snapshot} onReconnect={() => task.reconnectNow()}
        onReauthorize={() => router.push("/settings-connections")} />
      {actions.recovery}
      {actions.dialog}
      {historyReadOnly ? <>
        <Text testID="owned-history-notice" style={styles.connection} accessibilityRole="text">{t('task.history_read_only_body')}</Text>
        <CachedTaskComposer onlineHistory model={snapshot.model} draft={state.input} bottomInset={bottomInset}
          offline={!snapshot.connected} aboveComposer={jumpInComposer ? latestAction : undefined} />
      </> : workspaceReady ? <TaskWritablePanel state={state} history={history} aboveComposer={jumpInComposer ? latestAction : undefined} quickPhrasesOpenRequest={props.quickPhrasesOpenRequest} permissionOpenRequest={props.permissionOpenRequest} expertOpenRequest={props.expertOpenRequest} /> : null}
    </ComposerFloatingLayer>
  );
}

// Mount the mutation hooks only after the exact owner's local preferences are restored.
// The parent owns the transcript and follow refs across this transition.
function TaskWritablePanel({ state, history, quickPhrasesOpenRequest, permissionOpenRequest, expertOpenRequest, aboveComposer }: {
  aboveComposer?: ReactNode;
  quickPhrasesOpenRequest?: object;
  permissionOpenRequest?: object;
  expertOpenRequest?: object;
  state: ReturnType<typeof useTaskAgentState>;
  history: ReturnType<typeof useTaskHistory<ReturnType<typeof useTaskAgentState>>>;
}) {
  const v3 = useInterfaceVersion() === "v3";
  const isFocused = useIsFocused();
  const keyboardVisible = useKeyboardVisible();
  const [permissionSheetOpen, setPermissionSheetOpen] = useState(false);
  const [expertSheetOpen, setExpertSheetOpen] = useState(false);
  const [composerOverlayPressPending, setComposerOverlayPressPending] = useState(false);
  const composerOverlayPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdComposerForOverlay = () => {
    if (composerOverlayPressTimer.current) clearTimeout(composerOverlayPressTimer.current);
    setComposerOverlayPressPending(true);
    composerOverlayPressTimer.current = setTimeout(() => {
      composerOverlayPressTimer.current = null;
      setComposerOverlayPressPending(false);
    }, 250);
  };
  const setPermissionOverlayOpen = (open: boolean) => {
    setPermissionSheetOpen(open);
    if (!open) {
      if (composerOverlayPressTimer.current) {
        clearTimeout(composerOverlayPressTimer.current);
        composerOverlayPressTimer.current = null;
      }
      setComposerOverlayPressPending(false);
    }
  };
  const setExpertOverlayOpen = useCallback((open: boolean) => {
    setExpertSheetOpen(open);
    if (!open) {
      if (composerOverlayPressTimer.current) {
        clearTimeout(composerOverlayPressTimer.current);
        composerOverlayPressTimer.current = null;
      }
      setComposerOverlayPressPending(false);
    }
  }, []);
  useEffect(() => () => {
    if (composerOverlayPressTimer.current) clearTimeout(composerOverlayPressTimer.current);
  }, []);
  const { styles, colors } = useTaskAppearance();
  const commands = useTaskCommands(state);
  const sending = useTaskSending(commands);
  const attachmentsModel = useTaskAttachments({ ...sending, ...history });
  const model = useTaskModelPreferences(attachmentsModel);
  const { task, bottomInset, snapshot, queuedMessages, attachments, attachmentError,
    unarchiveError, setUnarchiveError, unarchiving, setUnarchiving, queueError,
    composerNotice, setComposerNotice, slashCommands, selectSlashCommand, removeQueuedMessage, editQueuedMessage,
    removeAttachment, openModelPicker } = model;
  const queueOwner = useMemo(() => ({}), [task, task.client, task.clientGeneration, snapshot.threadId]);
  const expertProfileScope = JSON.stringify([model.profile?.id, model.profile?.baseUrl,
    model.profile?.authorizationGeneration, model.profile?.deviceId]);
  const expertServerScope = JSON.stringify([model.server?.id, model.server?.transport,
    model.server?.workspacePath, model.server?.host, model.server?.user, model.server?.port,
    model.server?.command, model.server?.settingsFile, model.server?.profile]);
  const expertOwner = useMemo(() => ({}), [task, task.client, task.clientGeneration,
    snapshot.threadId, snapshot.cwd, expertProfileScope, expertServerScope]);
  const expertBusyOwner = useMemo(() => ({}), [task, task.runtimeInstanceNonce,
    snapshot.threadId, snapshot.cwd, expertProfileScope, expertServerScope]);
  const expertBusyOwnerRef = useRef(expertBusyOwner);
  expertBusyOwnerRef.current = expertBusyOwner;
  const expertBusyRef = useRef<{ owner: object; busy: boolean }>({ owner: expertBusyOwner, busy: false });
  const [expertBusyState, setExpertBusyState] = useState<{ owner: object; busy: boolean }>({ owner: expertBusyOwner, busy: false });
  const expertSendLocked = expertBusyState.owner === expertBusyOwner && expertBusyState.busy;
  const expertSendLockRef = useMemo(() => ({
    get current() { return expertBusyRef.current.owner === expertBusyOwner && expertBusyRef.current.busy; },
  }), [expertBusyOwner]);
  const onExpertBusyChange = useCallback((busy: boolean) => {
    if (expertBusyOwnerRef.current !== expertBusyOwner) return;
    const next = { owner: expertBusyOwner, busy };
    expertBusyRef.current = next;
    setExpertBusyState(next);
  }, [expertBusyOwner]);
  const asyncQuestions = useSyncExternalStore(
    task.subscribe,
    task.getAsyncQuestionSnapshot,
    task.getAsyncQuestionSnapshot,
  );
  const visibleAsyncQuestions = asyncQuestions.questions.filter(
    question => getQuestionDisposition(question) !== "hidden",
  );
  const modelLabel = useConversationModelLabel(task, snapshot, model.modelOptions, model.profile, model.server, model.demo);
  const recovery = interruptedTurnRecoveryForDraft(snapshot);
  const canReviewRecovery = recovery && isFocused && model.draftHydrated && !model.demo &&
    !model.attachmentLoading && queuedMessages.length === 0;
  const prepareRecoveryDraft = () => {
    if (!canReviewRecovery || !model.mountedRef.current || task.isDisposed() ||
      interruptedTurnRecoveryForDraft(task.getSnapshot()) !== recovery ||
      model.latestInputRef.current.trim() || model.stagedAttachmentsRef.current.length ||
      model.messageQueue.getSnapshot().length) return;
    model.setInput(t("task.interrupted_recovery_prompt"));
    model.messageInputRef.current?.focus();
  };
  return <>
      {visibleAsyncQuestions.length > 0 ? (
        <ScrollView
          testID="async-question-list"
          style={{ maxHeight: 260, marginHorizontal: spacing.lg, marginBottom: spacing.md }}
          contentContainerStyle={{ gap: spacing.md }}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator
        >
          {visibleAsyncQuestions.map((question, index) => (
            <AsyncQuestionCard
              key={question.questionId}
              question={question}
              runtimeInstanceNonce={task.runtimeInstanceNonce}
              ownerKey={String(task.clientGeneration)}
              disabled={!task.canMutateAsyncQuestions(question.questionId)}
              busy={asyncQuestions.mutatingQuestionIds.includes(question.questionId)}
              listError={index === 0 ? asyncQuestions.error ?? (!asyncQuestions.supported
                ? t("task.async_question.connection_unavailable") : undefined) : undefined}
              onAnswer={(input) => task.answerAsyncQuestion(input)}
              onCancel={(input) => task.cancelAsyncQuestion(input)}
              onRefresh={() => void task.refreshAsyncQuestions()}
            />
          ))}
        </ScrollView>
      ) : asyncQuestions.supported && asyncQuestions.error ? (
        <AsyncQuestionListError
          error={asyncQuestions.error}
          onRefresh={() => void task.refreshAsyncQuestions()}
        />
      ) : null}
      {snapshot.interactionFocusStatus ? (
        <Text testID={`interaction-focus-${snapshot.interactionFocusStatus}`} accessibilityRole="alert"
          style={{ color: colors.textMuted, marginHorizontal: spacing.lg, marginBottom: spacing.sm }}>
          {snapshot.interactionFocusStatus === "stale" ? t("inbox.stale") : t("inbox.focused_readonly")}
        </Text>
      ) : null}
      {snapshot.interaction?.kind === "approval" ? (
        <ApprovalCard
          key={interactionCardIdentity(snapshot.interaction)}
          interaction={snapshot.interaction}
          pendingCount={snapshot.interactionCount}
          onRespond={(decision) => task.respondApproval(decision, selectorForInteraction(snapshot.interaction!))}
        />
      ) : null}
      {snapshot.interaction?.kind === "question" && !snapshot.interaction.sourceAgent ? (
        <QuestionCard
          key={interactionCardIdentity(snapshot.interaction)}
          interaction={snapshot.interaction}
          pendingCount={snapshot.interactionCount}
          onSubmit={(answers) => task.respondQuestions(answers, selectorForInteraction(snapshot.interaction!))}
          onCancel={() => task.cancelQuestions(selectorForInteraction(snapshot.interaction!))}
        />
      ) : null}
      {snapshot.archivedAt ? (
        <View
          style={[
            styles.archivedCalloutWrap,
            { paddingBottom: Math.max(bottomInset, spacing.md) },
          ]}
        >
          <View style={styles.archivedCallout}>
            <ArchiveRestore size={19} color={colors.textMuted} />
            <Text style={styles.archivedCalloutText}>
              {t("task.this_task_is_archived_restore_it_to_continue")}
            </Text>
            <Pressable
              testID="unarchive-task"
              disabled={!snapshot.connected || unarchiving}
              accessibilityState={{
                disabled: !snapshot.connected || unarchiving,
                busy: unarchiving,
              }}
              onPress={() =>
                void (async () => {
                  if (unarchiving) return;
                  setUnarchiving(true);
                  setUnarchiveError(null);
                  try {
                    await task.unarchive();
                  } catch (value) {
                    setUnarchiveError(
                      value instanceof Error ? value.message : String(value),
                    );
                  } finally {
                    setUnarchiving(false);
                  }
                })()
              }
              style={[
                styles.archivedCalloutButton,
                (!snapshot.connected || unarchiving) && styles.sendDisabled,
              ]}
            >
              {unarchiving ? (
                <ActivityIndicator size="small" color={colors.textMuted} />
              ) : (
                <Text style={styles.archivedCalloutButtonText}>
                  {t("task.restore")}
                </Text>
              )}
            </Pressable>
          </View>
          {unarchiveError ? (
            <Text accessibilityRole="alert" style={styles.attachmentError}>
              {unarchiveError}
            </Text>
          ) : null}
        </View>
      ) : (
        <View
          style={[
            styles.composerWrap,
            { paddingBottom: composerBottomPadding(Platform.OS, keyboardVisible, bottomInset, spacing.sm) },
          ]}
        >
          <TaskGoalControls task={task} snapshot={snapshot} />
          {model.draftAttachmentError ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text accessibilityRole="alert" style={[styles.attachmentError, { flex: 1 }]}>{model.draftAttachmentError}</Text>
              <Pressable testID="retry-draft-attachments" accessibilityRole="button" onPress={model.retryDraftAttachments}
                style={styles.failedDraftRetry}>
                <Text style={styles.failedDraftRetryText}>{t("task.retry")}</Text>
              </Pressable>
            </View>
          ) : null}
          {attachmentError ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              style={styles.attachmentError}
            >
              {attachmentError}
            </Text>
          ) : null}
          {queueError ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              style={styles.attachmentError}
            >
              {queueError}
            </Text>
          ) : null}
          {slashCommands.length > 0 ? (
            <ScrollView
              testID="slash-command-menu"
              accessibilityRole="menu"
              nestedScrollEnabled
              showsVerticalScrollIndicator
              contentContainerStyle={styles.slashMenuContent}
              style={styles.slashMenu}
            >
              {slashCommands.map((command) => (
                <Pressable
                  key={command.name}
                  testID={`slash-command-${command.name.slice(1)}`}
                  accessibilityRole="menuitem"
                  onPress={() => selectSlashCommand(command)}
                  style={({ pressed }) => [
                    styles.slashMenuRow,
                    pressed && styles.slashMenuRowPressed,
                  ]}
                >
                  <Text style={styles.slashMenuName}>{command.name}</Text>
                  <Text numberOfLines={1} style={styles.slashMenuDescription}>
                    {command.description}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
          <TaskComposerNotices owner={queueOwner} messages={queuedMessages} notice={composerNotice}
            editable={snapshot.connected && !snapshot.archivedAt && !snapshot.sendAcceptanceUnknown && Boolean(snapshot.running || snapshot.interaction)}
            onEdit={editQueuedMessage} onRemove={removeQueuedMessage} onDismissNotice={() => setComposerNotice(null)} />
          {canReviewRecovery ? (
            <View testID="interrupted-turn-recovery" style={{ gap: spacing.xs, marginHorizontal: spacing.md }}>
              <Text accessibilityLiveRegion="polite" style={{ color: colors.textMuted }}>
                {t(recovery.reason === "hostExit" ? "task.interrupted_recovery_host_exit" : "task.interrupted_recovery_unconfirmed")}
              </Text>
              <Button testID="prepare-interrupted-turn-recovery" onPress={prepareRecoveryDraft}
                disabled={Boolean(model.input.trim() || attachments.length)}>
                {t("task.interrupted_recovery_prepare")}
              </Button>
            </View>
          ) : null}
          <TaskComposer
            aboveComposer={aboveComposer}
            quickPhrasesOpenRequest={quickPhrasesOpenRequest}
            sendLocked={expertSendLocked}
            sendLockRef={expertSendLockRef}
            toolbar={<ComposerMetaRow reserveStatusSpace={false}
            modelSelector={<Pressable
              testID="conversation-model-selector"
              hitSlop={v3 ? { top: 8, bottom: 8 } : undefined}
              accessibilityLabel={`${t("task.change_model_and_reasoning_effort")} · ${modelLabel}`}
              disabled={
                !snapshot.connected ||
                snapshot.running ||
                Boolean(snapshot.archivedAt)
              }
              accessibilityState={{
                disabled:
                  !snapshot.connected ||
                  snapshot.running ||
                  Boolean(snapshot.archivedAt),
              }}
              onPress={openModelPicker}
              onPressIn={holdComposerForOverlay}
              style={styles.modelSelectorMeta}
            >
              <Text numberOfLines={1} style={styles.model}>
                {modelLabel}
                {snapshot.reasoningEffort
                  ? ` · ${reasoningEffortLabel(snapshot.reasoningEffort)}`
                  : ""}
              </Text>
            </Pressable>}
            permissionSelector={<TaskPermissionSelector
              openRequest={permissionOpenRequest}
              hideTrigger={v3}
              task={task}
              snapshot={snapshot}
              profile={state.profile}
              server={state.server}
              demo={state.demo}
              scopeActive={isFocused}
              onOpenChange={setPermissionOverlayOpen}
              onTriggerPressIn={holdComposerForOverlay}
            />}
            expertSelector={<LiveTaskExpertSelector owner={expertOwner} busyOwner={expertBusyOwner} task={task} snapshot={snapshot} scopeActive={isFocused}
              openRequest={expertOpenRequest} hideTrigger
              onOpenChange={setExpertOverlayOpen} onTriggerPressIn={holdComposerForOverlay} onBusyChange={onExpertBusyChange} />}
            status={null}
          />}
            model={model}
            externalOverlayOpen={permissionSheetOpen || expertSheetOpen || composerOverlayPressPending}
          />

        </View>
      )}
      <TaskInteractions model={model} />
    </>;
}
