import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { useInterfaceVersion } from "@/storage/interface-version";
import { TaskSubagentPanel, TaskSubagentList, subagentStatusLabel } from "./TaskSubagentView";
import { TaskSubagentComposer, TaskSubagentConversation, type SubagentComposerProps } from "./TaskSubagentConversation";
import { useSubagentConversation } from "./useSubagentConversation";
import { isSubagentMessageUnsent, subagentMessageAction, subagentMessageDisposition, subagentReceiptDisposition } from "./subagent-message-policy";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button } from "@/components/ui";
import { interactionCardIdentity, QuestionCard } from "@/components/interaction-cards";
import {
  spacing,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import type { TaskRuntime } from "@/runtime/task-runtime";
import { taskRuntimeRegistry } from "@/runtime/task-runtime";
import { selectorForInteraction, matchesInteractionSelector } from "@/runtime/task-runtime/interactions";
import { interactionServerIdentity } from "@/runtime/task-runtime/threadDirectory";
import { profileAuthorizationScopeKey } from "@/state/profile-coordinator";
import { useApp } from "@/state/AppContext";
import {
  sourceAgentQuestionRouteRow,
  sourceAgentQuestionSelection,
  type SourceAgentQuestionRouteFocus,
} from "@/features/interaction-inbox/locator";
import type {
  AgentSteerTarget,
  AgentSummary,
  QuestionInteraction,
} from "@/runtime/task-runtime/types";
import type { AgentCommands, AgentPage, AgentReceiptArchive } from "@/runtime/task-runtime/agents";
import {
  clearAgentIntent,
  readAgentIntent,
  saveAgentIntent,
  type MobileAgentIntent,
} from "./mobileAgentIntent";

const viewIds = new WeakMap<TaskRuntime, number>();
type SubagentDraft = { value: string; revision: number };
type ScopedIntent = { command: MobileAgentIntent; draftScope: string; storageScope: string };
let nextViewId = 0;
export function taskSubagentViewKey(task: TaskRuntime): number {
  let id = viewIds.get(task);
  if (id === undefined) {
    id = ++nextViewId;
    viewIds.set(task, id);
  }
  return id;
}

/** A native overlay leaves the parent composer mounted and uses the same resident connection. */
export function TaskSubagents({
  task,
  bottomInset,
  focusQuestion = null,
  sourceAgentRouteFocus = null,
  openRequest,
  hideTrigger = false,
}: {
  task: TaskRuntime;
  bottomInset: number;
  focusQuestion?: QuestionInteraction | null;
  sourceAgentRouteFocus?: SourceAgentQuestionRouteFocus | null;
  openRequest?: object;
  hideTrigger?: boolean;
}) {
  useLocale();
  const v3 = useInterfaceVersion() === "v3";
  const { colors, styles } = useThemedStyles(createTaskSubagentAppearance);
  const {
    activeProfile,
    runtime: appRuntime,
    demo,
    runtimeActivationEpoch,
    isCurrentInteractionOwner,
  } = useApp();
  const [open, setOpen] = useState(false),
    [agents, setAgents] = useState<AgentSummary[]>([]);
  const [selected, select] = useState<string | null>(null),
    [page, setPage] = useState<AgentPage | null>(null);
  const [commandObservation, setCommands] = useState<{ scope: string; value: AgentCommands } | null>(null),
    [intentRecord, setIntentRecord] = useState<ScopedIntent | null>(null);
  const [archiveReview, setArchiveReview] = useState<{ scope: string; archive: AgentReceiptArchive } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, SubagentDraft>>({}),
    [expanded, expand] = useState(false),
    [history, setHistory] = useState(false);
  const [failure, setFailure] = useState<string | null>(null),
    [notice, setNotice] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const [observationFailure, setObservationFailure] = useState<string | null>(null);
  const [sendingScope, setSendingScope] = useState<string | null>(null);
  const sendingScopes = useRef(new Set<string>());
  const archivingScopes = useRef(new Set<string>());
  const submittedRevisions = useRef(new Map<string, number>());
  const generation = useRef(0),
    flight = useRef<number | null>(null),
    actionEpoch = useRef(0);
  const autoOpenedRef = useRef(false);
  const [readyScope, setReadyScope] = useState<string | null>(null);
  const [agentListOwnerKey, setAgentListOwnerKey] = useState<string | null>(null);
  const agent = agents.find((row) => row.agentId === selected);
  const profile = task.reconnectContext;
  const authorizedServer = profile
    ? appRuntime.servers.find((row) => row.id === profile.server.id)
    : undefined;
  const targetIdentity = authorizedServer ? interactionServerIdentity(authorizedServer) : "";
  const activeAuthorizationScope = activeProfile ? profileAuthorizationScopeKey(activeProfile) : "";
  const ownerKey = JSON.stringify([
    task.snapshot.threadId,
    activeProfile?.id ?? "",
    activeAuthorizationScope,
    profile?.profile.id ?? "",
    profile ? profileAuthorizationScopeKey(profile.profile) : "",
    profile?.server.id ?? "",
    targetIdentity,
    task.runtimeInstanceNonce,
    runtimeActivationEpoch,
    task.clientGeneration,
  ]);
  const navigationOwner = JSON.stringify([task.snapshot.threadId, activeProfile?.id, activeAuthorizationScope,
    profile?.profile.id, profile ? profileAuthorizationScopeKey(profile.profile) : "", profile?.server.id,
    targetIdentity, task.runtimeInstanceNonce, runtimeActivationEpoch]);
  const previousNavigationOwner = useRef(navigationOwner);
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  const scopeGateRef = useRef<() => boolean>(() => false);
  scopeGateRef.current = () => {
    const context = task.reconnectContext;
    const server = context
      ? appRuntime.servers.find((row) => row.id === context.server.id)
      : undefined;
    if (!context || !activeProfile || !server || demo || appRuntime.reauthorizationRequired ||
        !appRuntime.serversReady || activeProfile.id !== context.profile.id ||
        profileAuthorizationScopeKey(activeProfile) !== profileAuthorizationScopeKey(context.profile) ||
        activeProfile.accessToken !== context.profile.accessToken ||
        activeProfile.refreshToken !== context.profile.refreshToken ||
        interactionServerIdentity(server) !== interactionServerIdentity(context.server) ||
        context.profileActivationEpoch !== runtimeActivationEpoch)
      return false;
    return isCurrentInteractionOwner({
      profileId: activeProfile.id,
      profileAuthorizationScopeKey: profileAuthorizationScopeKey(activeProfile),
      serverId: server.id,
      serverConfigIdentity: interactionServerIdentity(server),
      profileActivationEpoch: runtimeActivationEpoch,
    });
  };
  const ownerGateRef = useRef<() => boolean>(() => false);
  ownerGateRef.current = () => {
    const context = task.reconnectContext;
    const server = context
      ? appRuntime.servers.find((row) => row.id === context.server.id)
      : undefined;
    return Boolean(scopeGateRef.current() && context && server && !task.isDisposed() &&
      !task.reconnecting && task.getSnapshot().connected && task.client?.isTransportOpen() &&
      taskRuntimeRegistry.entries().some((entry) => entry.profileId === context.profile.id &&
        entry.serverId === server.id && entry.threadId === task.snapshot.threadId && entry.runtime === task));
  };
  const scope = agent
    ? JSON.stringify([ownerKey, agent.agentId, agent.presentation?.journalScope ?? ""])
    : "";
  const commands = commandObservation?.scope === scope ? commandObservation.value : null;
  // Drafts survive transport replacement, but never cross an account, target, parent or worker journal.
  const draftScope = agent ? JSON.stringify([activeProfile?.id, activeAuthorizationScope, profile?.server.id,
    targetIdentity, task.snapshot.threadId, agent.agentId, agent.presentation?.journalScope ?? ""]) : "";
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const intent = intentRecord?.draftScope === draftScope ? intentRecord : null;
  const commandsAtLimit = Boolean(commands && commands.retainedLimit > 0 &&
    commands.retainedCount >= commands.retainedLimit);
  const latestIntent = useRef(intentRecord);
  latestIntent.current = intentRecord;

  const capabilities = task.agentCapabilities();
  const handledOpenRequest = useRef<object | undefined>(undefined);
  useEffect(() => {
    if (!openRequest || handledOpenRequest.current === openRequest || !capabilities.discover) return;
    handledOpenRequest.current = openRequest;
    setOpen(true);
  }, [openRequest, capabilities.discover]);
  const questions = task.pendingInteractions.filter(
    (row): row is QuestionInteraction =>
      row.kind === "question" &&
      row.sourceAgent?.agentId === selected &&
      row.sourceAgent.parentSessionId === task.snapshot.threadId,
  );
  const focusQuestionKey = focusQuestion ? interactionCardIdentity(focusQuestion) : "";
  const sourceAgentRouteFocusKey = sourceAgentRouteFocus
    ? JSON.stringify([
      sourceAgentRouteFocus.kind,
      sourceAgentRouteFocus.requestId,
      sourceAgentRouteFocus.interactionId,
      sourceAgentRouteFocus.turnId,
      sourceAgentRouteFocus.appServerEpoch,
      sourceAgentRouteFocus.agentId,
      sourceAgentRouteFocus.parentSessionId,
      sourceAgentRouteFocus.status,
      sourceAgentRouteFocus.liveActionable,
    ])
    : "";
  const ownerToken = () => ({
    key: ownerKey,
    runtime: task,
    client: task.client,
    generation: task.clientGeneration,
    runtimeNonce: task.runtimeInstanceNonce,
  });
  const ownerTokenCurrent = (captured: ReturnType<typeof ownerToken>) =>
    captured.key === ownerKeyRef.current && captured.runtime === task &&
    captured.client === task.client && captured.generation === task.clientGeneration &&
    captured.runtimeNonce === task.runtimeInstanceNonce && ownerGateRef.current();
  const canAnswerQuestion = (question: QuestionInteraction) => {
    const selector = selectorForInteraction(question);
    return Boolean(agent && agent.agentId === question.sourceAgent?.agentId &&
      question.sourceAgent?.parentSessionId === task.snapshot.threadId &&
      task.pendingInteractions.some((candidate) => matchesInteractionSelector(candidate, selector)) &&
      isCurrentInteractionOwner(question.owner) && ownerGateRef.current() &&
      task.isInteractionActionable(question));
  };
  const ownerAuthorized = scopeGateRef.current();
  const currentSocketOwner = ownerGateRef.current();
  const [streamRefresh, setStreamRefresh] = useState<object>();
  const conversation = useSubagentConversation(task, agent?.agentId, draftScope,
    Boolean(v3 && open && !history && agent && capabilities.conversation && currentSocketOwner),
    () => ownerGateRef.current(), typeof agent?.backgroundRun?.runId === "string" ? agent.backgroundRun.runId : undefined, streamRefresh);
  const conversationWritable = !v3 || Boolean(capabilities.conversation && conversation?.snapshot.connected && !conversation.loading && !conversation.error && currentSocketOwner);

  const refresh = useCallback(async () => {
    if (!open || flight.current === generation.current || !ownerGateRef.current()) return;
    const current = generation.current;
    const capturedOwner = ownerToken();
    flight.current = current;
    try {
      const result = await task.listSubagents();
      if (current !== generation.current || !ownerTokenCurrent(capturedOwner)) return;
      setAgents(result.agents);
      setAgentListOwnerKey(ownerKey);
      const value = result.agents.find((row) => row.agentId === selected);
      if (focusQuestion?.sourceAgent?.agentId === selected && !value)
        setNotice(t("inbox.subagent_not_found"));
      else if (focusQuestion?.sourceAgent?.agentId === selected && value)
        setNotice(null);
      if (value && !history && !(v3 && capabilities.conversation)) {
        const content = await task.readSubagent(value);
        if (current !== generation.current || !ownerTokenCurrent(capturedOwner)) return;
        if (!content.unchanged) setPage(content);
      }
      if (value && task.agentCapabilities().commands) {
        const rows = await task.readSubagentCommands(value.agentId);
        if (current !== generation.current || !ownerTokenCurrent(capturedOwner)) return;
        setCommands({
          scope: JSON.stringify([ownerKey, value.agentId, value.presentation?.journalScope ?? ""]),
          value: rows,
        });
      }
      setObservationFailure(null);
    } catch (error) {
      if (current === generation.current && ownerTokenCurrent(capturedOwner))
        setObservationFailure(error instanceof Error ? error.message : String(error));
    } finally {
      if (flight.current === current) flight.current = null;
    }
  }, [task, open, selected, history, ownerKey, focusQuestionKey, v3, capabilities.conversation]);
  useEffect(() => {
    generation.current++;
    const initial = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      generation.current++;
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [refresh]);
  useEffect(() => {
    const changedOwner = previousNavigationOwner.current !== navigationOwner;
    previousNavigationOwner.current = navigationOwner;
    setCommands(null);
    setReadyScope(null);
    setAgentListOwnerKey(null);
    setFailure(null);
    setObservationFailure(null);
    setNotice(null);
    setBusy(false);
    if (changedOwner) {
      setAgents([]);
      setPage(null);
      setOpen(false);
      select(null);
      autoOpenedRef.current = false;
    }
  }, [ownerKey, navigationOwner]);
  useEffect(() => {
    const liveAgentId = focusQuestion
      ? sourceAgentQuestionSelection(focusQuestion, task.snapshot.threadId, task.pendingInteractions)
      : null;
    const liveTarget = Boolean(liveAgentId && focusQuestion && ownerGateRef.current() &&
      task.isInteractionActionable(focusQuestion));
    const scopedRows = activeAuthorizationScope
      ? taskRuntimeRegistry.interactionInboxRows(activeAuthorizationScope)
      : [];
    const routeRow = sourceAgentQuestionRouteRow(
      sourceAgentRouteFocus,
      scopedRows,
      task.snapshot.threadId,
    );
    const routeTarget = Boolean(routeRow && activeProfile && profile && authorizedServer &&
      routeRow.profileId === activeProfile.id &&
      routeRow.profileAuthorizationScopeKey === activeAuthorizationScope &&
      routeRow.serverId === profile.server.id &&
      routeRow.serverConfigIdentity === targetIdentity &&
      routeRow.threadId === task.snapshot.threadId && scopeGateRef.current());
    const agentId = liveTarget ? liveAgentId : routeTarget ? routeRow?.sourceAgent?.agentId : null;
    if (!agentId) {
      if (autoOpenedRef.current) {
        setOpen(false);
        select(null);
        autoOpenedRef.current = false;
      }
      return;
    }
    autoOpenedRef.current = true;
    setOpen(true);
    select(agentId);
    setPage(null);
    setCommands(null);
    setHistory(false);
    expand(false);
  }, [task, focusQuestionKey, sourceAgentRouteFocusKey, ownerKey,
    activeAuthorizationScope, activeProfile?.id, profile?.server.id,
    authorizedServer?.id, targetIdentity]);
  useEffect(() => {
    actionEpoch.current++;
    setReadyScope(null);
    if (!scope) return;
    const retainedIntent = latestIntent.current?.draftScope === draftScope ? latestIntent.current : null;
    const timer = setTimeout(() => {
      setNotice(null);
      setBusy(false);
      setFailure(null);
      if (retainedIntent) {
        setReadyScope(scope);
        return;
      }
      setIntentRecord(null);
      void readAgentIntent(draftScope)
        .then(async (value): Promise<ScopedIntent | null> => {
          if (value) return { command: value, draftScope, storageScope: draftScope };
          // Older clients stored lookup handles under the live connection scope.
          const legacy = await readAgentIntent(scope);
          return legacy ? { command: legacy, draftScope, storageScope: scope } : null;
        })
        .then((value) => {
          if (currentScope.current !== scope) return;
          setIntentRecord(value);
          setReadyScope(scope);
        })
        .catch((error) => {
          if (currentScope.current === scope) setFailure(String(error));
        });
    }, 0);
    return () => clearTimeout(timer);
  }, [scope, draftScope]);
  const choose = (id: string) => {
    select(id);
    setPage(null);
    setCommands(null);
    setHistory(false);
    expand(false);
    setFailure(null);
    setObservationFailure(null);
    setArchiveReview(null);
  };
  const settleSubmittedDraft = (clientMessageId: string, accepted: boolean) => {
    const revision = submittedRevisions.current.get(clientMessageId);
    submittedRevisions.current.delete(clientMessageId);
    if (accepted && revision !== undefined) {
      setDrafts((values) => values[draftScope]?.revision === revision
        ? { ...values, [draftScope]: { value: "", revision: revision + 1 } }
        : values);
    }
  };
  const checkIntent = async () => {
    if (!agent || !intent || busy || readyScope !== scope || !ownerGateRef.current()) return;
    const captured = scope,
      epoch = actionEpoch.current,
      capturedOwner = ownerToken();
    setBusy(true);
    setFailure(null);
    try {
      const result = await task.readSubagentCommand(
        agent.agentId,
        intent.command.clientMessageId,
      );
      if (currentScope.current !== captured || actionEpoch.current !== epoch || !ownerTokenCurrent(capturedOwner))
        return;
      const receipt = result.receipt;
      const disposition = receipt && subagentReceiptDisposition(receipt.status);
      if (receipt?.clientMessageId === intent.command.clientMessageId && disposition && disposition !== "unknown") {
        await clearAgentIntent(intent.storageScope, intent.command.clientMessageId);
        if (currentScope.current !== captured || actionEpoch.current !== epoch || !ownerTokenCurrent(capturedOwner))
          return;
        setIntentRecord(null);
        settleSubmittedDraft(intent.command.clientMessageId, disposition === "accepted");
        setNotice(
          t("task.target_receipt_applied_does_not_mean_the_task", {
            p0: receipt.status,
          }),
        );
      } else if (receipt) {
        setNotice(t("task.the_result_may_be_unknown_check_the_original", { p0: receipt.status }));
      } else setNotice(t("task.the_target_has_no_receipt_yet_this_does"));
    } catch (error) {
      if (currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner))
        setFailure(String(error));
    } finally {
      if (currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner))
        setBusy(false);
    }
  };
  const send = async (immediate = false) => {
    const draft = drafts[draftScope];
    const message = draft?.value.trim();
    if (
      !agent ||
      !messageAction ||
      (immediate && !canInterrupt) ||
      !conversationWritable ||
      !message ||
      busy ||
      sendingScopes.current.has(draftScope) ||
      intent ||
      !commands ||
      commandsAtLimit ||
      readyScope !== scope ||
      !ownerGateRef.current()
    )
      return;
    if (new TextEncoder().encode(message).byteLength > 64 * 1024) {
      setFailure(t("task.subagent_message_too_large"));
      return;
    }
    const captured = scope, epoch = actionEpoch.current, capturedOwner = ownerToken();
    const isCurrent = () => currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner);
    const target = immediate && steerTarget ? { ...steerTarget, interruptAndSend: true } : steerTarget ?? undefined;
    const next = {
        clientMessageId: `cmd:${commands.receiptEpoch}:${Date.now()}-${Math.random().toString(36).slice(2)}`,
        createdAt: Date.now(),
    };
    let saved = false;
    const clearIntent = async () => {
      await clearAgentIntent(draftScope, next.clientMessageId);
      setIntentRecord((previous) => previous?.storageScope === draftScope &&
        previous.command.clientMessageId === next.clientMessageId ? null : previous);
    };
    sendingScopes.current.add(draftScope);
    setSendingScope(draftScope);
    setBusy(true);
    setFailure(null);
    try {
      if (await saveAgentIntent(draftScope, next, isCurrent) === false) return;
      saved = true;
      if (!isCurrent()) {
        // The durable lookup was prepared, but no RPC has started.
        await clearIntent();
        return;
      }
      submittedRevisions.current.set(next.clientMessageId, draft.revision);
      setIntentRecord({ command: next, draftScope, storageScope: draftScope });
      const argumentsForTarget: [string, string, string, AgentSteerTarget?] =
        [agent.agentId, message, next.clientMessageId];
      if (target) argumentsForTarget.push(target);
      const result = await task.steerSubagent(...argumentsForTarget);
      const disposition = subagentMessageDisposition(result);
      if (disposition === "unknown") {
        if (isCurrent()) setNotice(t("task.the_result_may_be_unknown_check_the_original", { p0: result.status }));
        return;
      }
      await clearIntent();
      settleSubmittedDraft(next.clientMessageId, disposition === "accepted");
      if (!isCurrent()) return;
      setNotice(
        disposition === "accepted"
          ? t("task.instruction_status_applied_does_not_mean_the_task", { p0: result.status })
          : result.status === "finishing" ? t("task.subagent_finishing")
          : t("task.subagent_not_accepted", { p0: result.reasonCode || result.status }),
      );
      await refresh();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!saved) {
        if (isCurrent()) setFailure(detail);
      } else if (isSubagentMessageUnsent(error)) {
        try {
          await clearIntent();
          settleSubmittedDraft(next.clientMessageId, false);
          if (isCurrent()) setFailure(t("task.subagent_not_accepted", { p0: detail }));
        } catch (storageError) {
          if (isCurrent()) setFailure(String(storageError));
        }
      } else if (isCurrent()) {
        setFailure(t("task.the_result_may_be_unknown_check_the_original", { p0: detail }));
      }
    } finally {
      sendingScopes.current.delete(draftScope);
      setSendingScope((value) => value === draftScope ? null : value);
      if (isCurrent()) setBusy(false);
    }
  };
  const archive = async (confirmed?: AgentReceiptArchive) => {
    if (!agent || !commandsAtLimit || intent || busy || readyScope !== scope ||
        archivingScopes.current.has(scope) || !ownerGateRef.current()) return;
    const captured = scope, epoch = actionEpoch.current, capturedOwner = ownerToken();
    const isCurrent = () => currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner);
    archivingScopes.current.add(captured);
    setBusy(true);
    setFailure(null);
    try {
      if (!confirmed) {
        const review = await task.prepareSubagentReceiptArchive(agent.agentId);
        if (isCurrent()) setArchiveReview({ scope: captured, archive: review });
        return;
      }
      // On an unknown archive outcome the panel must fetch the new epoch before another confirmation.
      setArchiveReview(null);
      setCommands(null);
      await task.archiveSubagentReceipts(agent.agentId, confirmed);
      if (!isCurrent()) return;
      setNotice(t("task.subagent_archive_done"));
    } catch (error) {
      if (isCurrent())
        setFailure(confirmed ? t("task.subagent_archive_unconfirmed") :
          (error instanceof Error ? error.message : String(error)));
    } finally {
      archivingScopes.current.delete(captured);
      if (isCurrent()) {
        if (confirmed) {
          // A poll started before the archive cannot republish its old receipt epoch.
          generation.current++;
          await refresh();
        }
        if (isCurrent()) setBusy(false);
      }
    }
  };
  const loadHistory = async (offset = 0, revision?: string) => {
    if (!agent || busy || !ownerGateRef.current()) return;
    const captured = scope,
      epoch = actionEpoch.current,
      capturedOwner = ownerToken();
    setBusy(true);
    try {
      const result = await task.readSubagent(agent, {
        history: true,
        offset,
        revision,
      });
      if (currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner)) {
        setHistory(true);
        setPage(result);
        expand(true);
        setFailure(null);
      }
    } catch (error) {
      if (currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner))
        setFailure(String(error));
    } finally {
      if (currentScope.current === captured && actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner))
        setBusy(false);
    }
  };
  const answerAgentQuestion = async (
    question: QuestionInteraction,
    answers: Record<string, string[]>,
    ignored: boolean,
  ) => {
    if (!agent || busy || !canAnswerQuestion(question)) return;
    const selector = selectorForInteraction(question);
    const capturedOwner = ownerToken();
    setBusy(true);
    setFailure(null);
    try {
      const currentAgents = await task.listSubagents();
      if (!ownerTokenCurrent(capturedOwner)) return;
      const exact = task.pendingInteractions.find((candidate) =>
        matchesInteractionSelector(candidate, selector),
      );
      if (currentAgents.threadId !== task.snapshot.threadId ||
          !currentAgents.agents.some((candidate) => candidate.agentId === question.sourceAgent?.agentId) ||
          exact?.kind !== "question" || exact.sourceAgent?.parentSessionId !== task.snapshot.threadId ||
          exact.sourceAgent.agentId !== question.sourceAgent?.agentId ||
          !isCurrentInteractionOwner(exact.owner) || !ownerGateRef.current() ||
          !task.isInteractionActionable(exact)) {
        setNotice(t("inbox.subagent_not_found"));
        return;
      }
      task.respondAgentQuestions(
        exact.sourceAgent.agentId,
        exact.requestId,
        answers,
        ignored,
        selector,
      );
      setNotice(null);
    } catch (error) {
      if (ownerTokenCurrent(capturedOwner))
        setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      if (ownerTokenCurrent(capturedOwner)) setBusy(false);
    }
  };
  const stopAgent = () => {
    if (!agent || !ownerGateRef.current()) return;
    const captured = scope,
      epoch = actionEpoch.current,
      capturedOwner = ownerToken();
    setBusy(true);
    void task
      .stopSubagent(agent)
      .then((result) => {
        if (
          currentScope.current !== captured ||
          actionEpoch.current !== epoch ||
          !ownerTokenCurrent(capturedOwner)
        )
          return;
        setNotice(
          t("task.stop_status", { p0: result.status }),
        );
        return refresh();
      })
      .catch((error) => {
        if (
          currentScope.current === captured &&
          actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner)
        )
          setFailure(String(error));
      })
      .finally(() => {
        if (
          currentScope.current === captured &&
          actionEpoch.current === epoch && ownerTokenCurrent(capturedOwner)
        )
          setBusy(false);
      });
  };
  const actionableQuestions = questions.filter(canAnswerQuestion);
  const readonlyQuestionCount = questions.length - actionableQuestions.length;
  const action = agent ? subagentMessageAction(agent) : null;
  const exact = action === "continue" ? capabilities.exactContinuation : capabilities.exactControl;
  const run = agent?.backgroundRun;
  const steerTarget: AgentSteerTarget | null = exact && agent && run?.agentId === agent.agentId &&
    run.parentSessionId === task.snapshot.threadId && typeof run.runId === "string" && run.runId
    ? {
        expectedBackgroundRun: { agentId: agent.agentId, parentSessionId: task.snapshot.threadId, runId: run.runId },
        continuation: action === "continue",
      }
    : null;
  const messageAction = exact && !steerTarget ? null : action;
  const canInterrupt = capabilities.interruptAndSend && steerTarget && messageAction === "send" &&
    agent && ["running", "pending"].includes(agent.status);
  const draft = drafts[draftScope]?.value ?? "";
  const composer: SubagentComposerProps | undefined = ownerAuthorized && agent &&
    agentListOwnerKey === ownerKey && !history && capabilities.commands && (!v3 || capabilities.conversation) ? {
      value: draft,
      onChange: (value) => {
        setDrafts((values) => ({ ...values, [draftScope]: { value, revision: (values[draftScope]?.revision ?? 0) + 1 } }));
        setFailure(null);
      },
      disabled: !currentSocketOwner,
      canSend: !busy && sendingScope !== draftScope && !intent && !commandsAtLimit && readyScope === scope && Boolean(commands) && currentSocketOwner &&
        conversationWritable && Boolean(messageAction && draft.trim()),
      onSend: () => void send(),
      onInterruptAndSend: canInterrupt ? () => void send(true) : undefined,
      label: t(messageAction === "continue" ? "task.subagent_continue" : canInterrupt ? "task.subagent_guide" : "task.send_instruction"),
      running: v3 ? Boolean(conversation?.snapshot.running) : agent.status === "running",
      sending: sendingScope === draftScope,
      bottomInset,
      stopAction: v3 && capabilities.stop && agent.presentation?.canStop && agent.backgroundRun &&
        conversation?.snapshot.running && !conversation.loading && !conversation.error ? {
          label: t("task.stop_this_agent"), disabled: busy || !currentSocketOwner, onPress: stopAgent,
        } : undefined,
    } : undefined;
  const visibleFailure = failure ?? observationFailure;
  const reviewedArchive = archiveReview?.scope === scope ? archiveReview.archive : null;
  const content = <>
              {!ownerAuthorized ? (
                <Text accessibilityRole="alert" testID="subagent-owner-readonly" style={styles.secondary}>
                  {t("inbox.out_of_scope")}
                </Text>
              ) : null}
              {ownerAuthorized && visibleFailure ? (
                <Text accessibilityRole="alert" style={styles.error}>
                  {visibleFailure}
                </Text>
              ) : null}
              {ownerAuthorized && !currentSocketOwner && questions.length === 0 ? (
                <Text accessibilityRole="alert" testID="subagent-offline-readonly" style={styles.secondary}>
                  {t("inbox.focused_readonly")}
                </Text>
              ) : null}
              {ownerAuthorized && selected && !agent && sourceAgentRouteFocus?.agentId === selected ? (
                <View testID="subagent-route-focus-readonly">
                  <Text style={styles.title}>{selected}</Text>
                  <Text style={styles.secondary}>
                    {t("inbox.subagent_parent", { p0: sourceAgentRouteFocus.parentSessionId })}
                  </Text>
                  <Text style={styles.secondary}>
                    {t("inbox.target_workspace", {
                      p0: authorizedServer?.label ?? profile?.server.id ?? "—",
                      p1: task.snapshot.cwd,
                    })}
                  </Text>
                  <Text accessibilityRole="alert" style={styles.secondary}>
                    {sourceAgentRouteFocus.status === "unsupported"
                      ? t("inbox.status_unsupported")
                      : sourceAgentRouteFocus.status === "unknown"
                        ? t("inbox.status_unknown")
                        : !sourceAgentRouteFocus.liveActionable || !currentSocketOwner
                          ? t("inbox.original_connection_only")
                          : t("inbox.focused_readonly")}
                  </Text>
                  {notice ? <Text style={styles.secondary}>{notice}</Text> : null}
                </View>
              ) : null}
              {ownerAuthorized && !selected ? (
                v3 ? <TaskSubagentList agents={agents} onChoose={choose}
                  pendingCount={id => task.pendingInteractions.filter(row => row.kind === "question" && row.sourceAgent?.agentId === id && row.sourceAgent.parentSessionId === task.snapshot.threadId).length} /> : <View>
                  {agents.length ? (
                    agents.map((row) => (
                      <View key={row.agentId} style={styles.row}>
                        <Button
                          testID={`mobile-subagent-${row.agentId}`}
                          onPress={() => choose(row.agentId)}
                        >
                          {row.agentName ||
                            row.presentation?.goal ||
                            row.agentId}
                        </Button>
                        <Text style={styles.secondary}>
                          {subagentStatusLabel(row.status)} · {t("inbox.subagent_pending_count", {
                            p0: questions.filter((question) => question.sourceAgent?.agentId === row.agentId).length,
                          })}
                        </Text>
                      </View>
                    ))
                  ) : (
                    <Text style={styles.secondary}>
                      {t("task.no_subagents_to_display")}
                    </Text>
                  )}
                </View>
              ) : ownerAuthorized && agent ? (
                <>
                  {v3 ? null : <>
                  <Text style={styles.title}>
                    {agent.agentName ||
                      agent.presentation?.goal ||
                      agent.agentId}
                  </Text>
                  <Text style={styles.secondary}>
                    {subagentStatusLabel(agent.status)} ·{" "}
                    {agent.presentation?.role || t("task.agent")}
                  </Text>
                  <Text style={styles.secondary}>
                    {t("inbox.subagent_parent", { p0: task.snapshot.threadId })}
                  </Text>
                  <Text style={styles.secondary}>
                    {t("inbox.target_workspace", {
                      p0: authorizedServer?.label ?? profile?.server.id ?? "—",
                      p1: agent.presentation?.directory || task.snapshot.cwd,
                    })}
                  </Text>
                  <Text style={styles.secondary}>
                    {t("inbox.subagent_pending_count", { p0: questions.length })}
                  </Text>
                  </>}
                  {sourceAgentRouteFocus?.agentId === selected &&
                    (sourceAgentRouteFocus.status !== "pending" ||
                      !sourceAgentRouteFocus.liveActionable || !currentSocketOwner) ? (
                    <Text accessibilityRole="alert" testID="subagent-route-focus-status" style={styles.secondary}>
                      {sourceAgentRouteFocus.status === "unsupported"
                        ? t("inbox.status_unsupported")
                        : sourceAgentRouteFocus.status === "unknown"
                          ? t("inbox.status_unknown")
                          : t("inbox.original_connection_only")}
                    </Text>
                  ) : null}
                  {!v3 && agent.presentation?.goal ? (
                    <Text style={styles.text}>{agent.presentation.goal}</Text>
                  ) : null}
                  <View style={styles.actions}>
                    {!v3 ? <Button onPress={() => expand((value) => !value)}>
                      {expanded
                        ? t("task.collapse_transcript")
                        : t("task.expand_transcript")}
                    </Button> : null}
                    {capabilities.pages && !(v3 && capabilities.conversation) ? (
                      <Button
                        disabled={busy}
                        onPress={() => void loadHistory()}
                      >
                        {t("task.history")}
                      </Button>
                    ) : null}
                    {history && !v3 ? (
                      <Button onPress={() => setHistory(false)}>
                        {t("task.live")}
                      </Button>
                    ) : null}
                  </View>
                  {!v3 && expanded ? (
                    <Text selectable style={styles.output}>
                      {page?.content || t("task.no_public_transcript")}
                    </Text>
                  ) : null}
                  {history && page?.nextOffset != null ? (
                    <Button
                      disabled={busy}
                      onPress={() =>
                        void loadHistory(
                          page.nextOffset,
                          typeof page.revision === "string"
                            ? page.revision
                            : undefined,
                        )
                      }
                    >
                      {t("task.next_page")}
                    </Button>
                  ) : null}
                  {readonlyQuestionCount > 0 ? (
                    <Text testID="subagent-question-readonly" accessibilityRole="alert" style={styles.secondary}>
                      {t("inbox.focused_readonly")}
                    </Text>
                  ) : null}
                  {actionableQuestions.map((question) => (
                    <QuestionCard
                      key={interactionCardIdentity(question)}
                      interaction={question}
                      pendingCount={questions.length}
                      disabled={busy}
                      cancelLabel={t("task.ignore_question")}
                      onSubmit={(answers) =>
                        void answerAgentQuestion(question, answers, false)
                      }
                      onCancel={() =>
                        void answerAgentQuestion(question, {}, true)
                      }
                    />
                  ))}
                  {!v3 && !capabilities.commands ? (
                    <Text style={styles.secondary}>{t("task.this_target_only_supports_viewing_transcripts_update_the")}</Text>
                  ) : null}
                  {intent ? <Button testID="mobile-subagent-query" disabled={busy || !currentSocketOwner || readyScope !== scope}
                    onPress={() => void checkIntent()}>{t("task.check_original_instruction_status")}</Button> : null}
                  {commandsAtLimit ? <>
                    <Text accessibilityRole="alert" style={styles.secondary}>{t("task.subagent_receipts_full")}</Text>
                    {!intent && (reviewedArchive ? <>
                      <Text style={styles.secondary}>{t("task.subagent_archive_confirmation", { p0: reviewedArchive.messageIds.length })}</Text>
                      <View style={styles.actions}>
                        <Button testID="mobile-subagent-archive-confirm" disabled={busy || !currentSocketOwner}
                          onPress={() => void archive(reviewedArchive)}>{t("task.subagent_archive_confirm")}</Button>
                        <Button disabled={busy} onPress={() => setArchiveReview(null)}>{t("common.cancel")}</Button>
                      </View>
                    </> : <Button testID="mobile-subagent-archive-review" disabled={busy || !currentSocketOwner || readyScope !== scope}
                      onPress={() => void archive()}>{t("task.subagent_archive_review")}</Button>)}
                  </> : null}
                  {composer && !messageAction ? <Text testID="mobile-subagent-send-unavailable" style={styles.secondary}>
                    {t("task.subagent_send_unavailable")}
                  </Text> : null}
                  {v3 && !capabilities.conversation ? <Text style={styles.secondary}>{t("task.this_target_only_supports_viewing_transcripts_update_the")}</Text> : null}
                  {notice ? (
                    <Text style={styles.secondary}>{notice}</Text>
                  ) : null}
                  {!v3 ? commands?.receipts.map((row) => (
                    <Text key={row.clientMessageId} style={styles.secondary}>
                      {row.status} · {row.clientMessageId}
                    </Text>
                  )) : null}
                  {!v3 && capabilities.stop &&
                  agent.presentation?.canStop &&
                  agent.backgroundRun ? (
                    <Button
                      testID="mobile-subagent-stop"
                      disabled={busy || !ownerAuthorized}
                      variant="danger"
                      onPress={stopAgent}
                    >
                      {t("task.stop_this_agent")}
                    </Button>
                  ) : null}
                </>
              ) : ownerAuthorized && selected && agentListOwnerKey === ownerKey ? (
                <Text accessibilityRole="alert" testID="subagent-target-not-found" style={styles.secondary}>
                  {notice || t("inbox.subagent_not_found")}
                </Text>
              ) : ownerAuthorized ? (
                <ActivityIndicator color={colors.textMuted} />
              ) : null}
  </>;
  return (
    <>
      {capabilities.discover && !hideTrigger ? (
        <Button
          testID="mobile-subagents-open"
          variant="ghost"
          disabled={!ownerGateRef.current()}
          onPress={() => setOpen(true)}
        >
          {t("task.view_subagents")}
        </Button>
      ) : null}
      {v3 ? <TaskSubagentPanel visible={open} onBack={() => selected ? select(null) : setOpen(false)}
        onRefresh={() => { setStreamRefresh({}); void refresh(); }} refreshDisabled={busy || !ownerGateRef.current()} bottomInset={bottomInset}
        information={ownerAuthorized && agentListOwnerKey === ownerKey && agent ? {
          agentId: agent.agentId, directory: agent.presentation?.directory || task.snapshot.cwd, goal: agent.presentation?.goal,
        } : undefined}
        title={ownerAuthorized && agentListOwnerKey === ownerKey && agent ? agent.agentName || agent.presentation?.goal || agent.agentId : undefined}
        onHistory={agent && capabilities.pages && !history ? () => void loadHistory() : undefined}
        onLive={agent && history ? () => setHistory(false) : undefined}
        historyDisabled={history ? false : busy || !currentSocketOwner}
        scrollable={!Boolean(ownerAuthorized && agent)}>
        {ownerAuthorized && agent ? <TaskSubagentConversation key={scope} agent={agent} history={history} view={history ? undefined : conversation} page={page}
          parentTitle={task.snapshot.title || t("task.agent")} targetLabel={authorizedServer?.label ?? profile?.server.id ?? "—"}
          directory={agent.presentation?.directory || task.snapshot.cwd} onParent={() => { select(null); setOpen(false); }}
          controls={visibleFailure || notice || intent || commandsAtLimit || questions.length || history || !currentSocketOwner || !capabilities.conversation || (composer && !messageAction) ? content : null}
          composer={composer} /> : content}
      </TaskSubagentPanel> : (
      <Modal
        visible={open}
        animationType="slide"
        onRequestClose={() => setOpen(false)}
      >
        <SafeAreaView style={styles.root} edges={["top", "left", "right"]}>
          <KeyboardAvoidingView
            style={styles.root}
            behavior={Platform.OS === "ios" ? "padding" : "height"}
          >
            <View style={styles.header}>
              <Button
                variant="ghost"
                onPress={() => (selected ? select(null) : setOpen(false))}
              >
                {t("task.back")}
              </Button>
              <Text style={styles.title}>{t("task.subagents")}</Text>
              <Button
                variant="ghost"
                disabled={busy || !ownerGateRef.current()}
                onPress={() => void refresh()}
              >
                {t("task.refresh")}
              </Button>
            </View>
            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{
                padding: spacing.md,
                paddingBottom: composer ? spacing.md : Math.max(bottomInset, spacing.md),
              }}
            >
              {content}
            </ScrollView>
            {composer ? <TaskSubagentComposer key={scope} {...composer} /> : null}
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
      )}
    </>
  );
}


const createTaskSubagentAppearance = (colors: ThemeColors) => ({
  colors,
  styles: StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.background },
    header: {
      minHeight: 56,
      paddingTop: 16,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    title: { color: colors.text, fontSize: 18, fontWeight: "500" },
    text: { color: colors.text, fontSize: 14, marginVertical: 8 },
    secondary: { color: colors.textMuted, fontSize: 13, marginVertical: 6 },
    row: {
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      paddingVertical: 8,
    },
    actions: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 8,
      marginVertical: 12,
    },
    output: { color: colors.text, fontSize: 13, lineHeight: 20 },
    error: { color: colors.red, marginVertical: 12 },
  }),
});
