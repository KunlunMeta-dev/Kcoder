import { hasAsyncQuestionText } from "../../../../shared/asyncQuestionRecordValidation";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { encodePeerUtf8 } from "@/gateway/peer-transport-bytes";
import { isPeerAgentMessage, peerAgentItem } from '../../../../shared/peerAgentMessage';
import { hasConflictingTurnIdentity } from "../../../../shared/turnNotificationIdentity";
import { refreshSharedTranscript } from './shared-transcript';
import { allowedFields, isApprovalResponse } from "../../../../shared/generated/contracts";
import { normalizeReviewEvidence } from "../../../../shared/reviewEvidence";
import { type RpcMessage } from "@/gateway/rpc";
import { decodeProviderFailure } from "../../../../shared/providerFailure";
import { normalizeTurnFileCapture } from "../../../../shared/turnFileCapture";
import { TaskRuntime } from "./core";
import { observeThreadEvicted } from "./threadResidency";
import { interactionServerIdentity } from "./threadDirectory";
import { profileAuthorizationScopeKey } from "@/state/profile-coordinator";
import { publishGoal } from "./goalProjection";
import { currentOwnerMatches, markTurnInteractionsEnded, matchesInteractionSelector, selectorForInteraction } from "./interactions";
import type { ApprovalInteraction, PendingInteraction, ThreadGoal } from "./types";
import {
  fileChangesFromValue,
  hasAsyncQuestionNotificationBinding,
  isInteractionRequestId,
  numberValue,
  record,
  text,
  turnIdFrom,
} from "./normalizers";

// Keep opaque question data aligned with Rust whitespace without changing bytes.
function questionText(value: unknown): string | null {
  return typeof value === "string" && hasAsyncQuestionText(value) ? value : null;
}

export function handleRpc(this: TaskRuntime, message: RpcMessage): void {
  if (message.method === "thread/evicted") {
    observeThreadEvicted(this, message);
    return;
  }
  const params = record(message.params);
  // A mixed interaction identity cannot bind a card or justify replying to its ID.
  if ((message.method === "question/request" && params.approvalId != null) ||
      (message.method === "approval/request" && params.questionId != null)) return;
  // Validate routing before observers or replay tracking, including on direct
  // subscriptions that bypass the recovery buffer.
  if (message.method === "asyncQuestion/changed" &&
      (params.threadId !== this.snapshot.threadId ||
        !hasAsyncQuestionNotificationBinding(params) ||
        (params.sequence !== undefined && (!Number.isSafeInteger(params.sequence) || Number(params.sequence) < 0)) ||
        Object.keys(params).some(field => field !== "serverId" && field !== "sequence" &&
          !allowedFields.AsyncQuestionChangedNotification.includes(field)))) return;
  // Older transports can bypass Gateway admission. Invalid choices must not
  // reserve the first card or turn an explicit restriction into default choices.
  const decisions = params.availableDecisions;
  if (message.method === "approval/request" && decisions != null &&
      (!Array.isArray(decisions) || decisions.length === 0 ||
        decisions.some(decision => !isApprovalResponse({ decision })))) return;
  // An explicit list must contain input before observers or replay registration.
  const invalidQuestionPayload = message.method === "question/request" && params.questions !== undefined &&
    (!Array.isArray(params.questions) || params.questions.length === 0);
  if (hasConflictingTurnIdentity(message)) return;
  // Answers and card state share these projected IDs, including legacy defaults.
  // Reject collisions before observers or replay registration retain the card.
  const duplicateQuestionIds = message.method === "question/request" && Array.isArray(params.questions) &&
    new Set(params.questions.map((value, index) =>
      questionText(record(value).id) ?? `question-${index + 1}`)).size !== params.questions.length;
  // Legacy Gateways may forward unusable prompts or choices. Reject before observers or
  // input registration can retain substituted text under the original waiter.
  const invalidQuestionContent = message.method === "question/request" && Array.isArray(params.questions) &&
      params.questions.some(value => {
        const question = record(value);
        return (question.id !== undefined && (questionText(question.id) === null ||
          /\p{Surrogate}/u.test(question.id as string))) ||
          ["prompt", "question"].some(field => question[field] !== undefined &&
            (typeof question[field] !== "string" || !hasAsyncQuestionText(question[field]) ||
              /\p{Surrogate}/u.test(question[field]))) ||
          (question.options !== undefined && (!Array.isArray(question.options) ||
            question.options.some(option => {
              const choice = record(option);
              return (choice.label === undefined && choice.value === undefined) ||
                ["label", "value"].some(field => choice[field] !== undefined &&
                  (typeof choice[field] !== "string" || !hasAsyncQuestionText(choice[field]) ||
                    /\p{Surrogate}/u.test(choice[field])));
            }) ||
            // Choices are keyed by their wire answer value, including legacy label fallback.
            new Set(question.options.map(option => {
              const choice = record(option);
              return choice.value ?? choice.label;
            })).size !== question.options.length));
      });
  const malformedQuestion = invalidQuestionPayload || duplicateQuestionIds || invalidQuestionContent;
  if (malformedQuestion) {
    // A bad replay must not answer an ID that already has a live interaction.
    // Settle only a first request with a valid current task/turn/connection
    // envelope; malformed or conflicting bindings remain silent drops.
    if (this.pendingInteractions.some(interaction => interaction.requestId === message.id)) return;
    const threadId = this.snapshot.threadId;
    const turnId = text(params.turnId);
    const threadAliases = [params.threadId, params.thread_id, record(params.thread).threadId,
      record(params.thread).id, record(params.widget).threadId, record(params.turn).threadId];
    const turnAliases = [params.turnId, params.turn_id, record(params.turn).turnId, record(params.turn).id];
    const aliasesMatch = (values: unknown[], expected: string) => values.every(value =>
      value == null || typeof value === "string" && value === expected);
    const owner = interactionOwner(this, params);
    const trustedCurrentOwner = isInteractionRequestId(message.id) &&
      (message.jsonrpc === undefined || message.jsonrpc === "2.0") &&
      Boolean(owner && this.client && turnId && this.snapshot.activeTurnId === turnId &&
        params.threadId === threadId && params.turnId === turnId &&
        aliasesMatch(threadAliases, threadId) && aliasesMatch(turnAliases, turnId) &&
        (params.questionId == null || questionText(params.questionId) !== null) &&
        (params.appServerEpoch == null || questionText(params.appServerEpoch) !== null));
    if (trustedCurrentOwner)
      this.client!.respondError(message.id!, -32602, "Invalid question/request payload");
    return;
  }
  const peerItem = (message.method === 'item/started' || message.method === 'item/completed') &&
    (isPeerAgentMessage(params.item) || isPeerAgentMessage(record(record(params.item).content ?? record(params.item).message)));
  if (peerItem && (message.id !== undefined || params.threadId !== this.snapshot.threadId ||
      params.serverId !== this.client?.getAppServerId())) return;
  // Legacy transports may bypass Gateway fences. Reused task/turn IDs cannot
  // bind a foreign producer or request envelope to this connection's input.
  // Reject before observers and replay tracking; legacy omissions stay valid.
  if (["asyncQuestion/changed", "question/resolved", "approval/resolved", "gateway/interaction/replyRejected", "turn/started", "turn/completed"].includes(message.method ?? "") &&
      (message.id !== undefined ||
        (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") || (params.serverId !== undefined &&
        params.serverId !== this.client?.getAppServerId()))) return;
  // Legacy transports can bypass the Gateway's terminal-outcome validation.
  // Invalid outcomes must not close a card or claim its recovery replay ID.
  if ((message.method === "question/resolved" || message.method === "approval/resolved") &&
      (!isInteractionRequestId(params.requestId) || typeof params.reason !== "string" || !hasAsyncQuestionText(params.reason) || /\p{Surrogate}/u.test(params.reason) ||
        (message.method === "approval/resolved" && params.decision !== undefined &&
          !isApprovalResponse({ decision: params.decision })))) return;
  // Turn IDs are task-local. Reject conflicting task identities before replay
  // tracking or a peer's terminal event can close this task's question input.
  if ((message.method === "turn/started" || message.method === "turn/completed") &&
      ([params.threadId, record(params.turn).threadId].some(threadId =>
        threadId !== undefined && threadId !== this.snapshot.threadId) ||
      [params.thread_id, record(params.thread).threadId, record(params.thread).id,
        record(params.widget).threadId].some(threadId =>
        threadId != null && threadId !== this.snapshot.threadId))) return;
  // A recovered terminal already settled this exact attempt. Its delayed start
  // cannot replace a retry or reopen input, including before protocol observers.
  // Omitted legacy attempts remain compatible; a distinct retry still starts.
  if (message.method === "turn/started") {
    const attemptId = text(params.attemptId) ?? text(record(params.turn).attemptId);
    if (attemptId && this.finishedAttempts.has(attemptId)) return;
  }
  let replayScope: string | undefined;
  if (message.method === "asyncQuestion/changed" && params.serverId !== undefined && params.sequence !== undefined) {
    // A transport sequence can be reused for a different durable snapshot.
    // Keep exact wire content distinct until the question handler validates
    // and normalizes it. The replay cache retains only the digest.
    const identity = JSON.stringify(params.question);
    replayScope = `${this.clientGeneration}:${bytesToHex(sha256(encodePeerUtf8(identity)))}`;
  }
  if (
    message.id == null &&
    !this.notificationReplayGuard.accept(message.method ?? "", params, replayScope)
  )
    return;
  try {
    this.handleAcceptedRpc(message, replayScope);
  } catch (error) {
    this.notificationReplayGuard.release(message.method ?? "", params, replayScope);
    throw error;
  }
}

export function handleAcceptedRpc(
  this: TaskRuntime,
  message: RpcMessage,
  replayScope?: string,
): void {
  const originalClient = this.client;
  const originalGeneration = this.clientGeneration;
  const arrivalOrdinal = this.transcriptArrivalOrdinal++;
  const params = record(message.params);
  const disconnected = message.method === "connection/closed" ||
    message.method === "server/disconnected" || message.method === "server/transportError";
  // Revoke input before protocol observers or reconnect's interaction projection
  // can synchronously dispatch through the still-open Gateway transport.
  if (disconnected) this.patch({ connected: false });
  for (const listener of this.protocolListeners) listener(message);
  // Observers can synchronously close or replace this connection. An old frame
  // must not acquire the replacement's owner or consume its recovery replay.
  if (this.disposed || this.client !== originalClient || this.clientGeneration !== originalGeneration) {
    this.notificationReplayGuard.release(message.method ?? "", params, replayScope);
    return;
  }
  if (message.method === 'gateway/interaction/replyRejected' && params.threadId === this.snapshot.threadId &&
      isInteractionRequestId(params.requestId)) {
    const candidates = this.pendingInteractions.filter(interaction =>
      interaction.requestId === params.requestId && interaction.owner.threadId === params.threadId);
    // New Gateways carry the complete original binding. Partial or stale
    // bindings cannot unlock a different request that reused its transport ID.
    const bound = ["turnId", "appServerEpoch", "questionId", "approvalId"]
      .some(key => Object.hasOwn(params, key));
    const matches = bound ? candidates.filter(interaction =>
      interaction.owner.turnId === params.turnId &&
      (interaction.owner.appServerEpoch ?? null) === (params.appServerEpoch ?? null) &&
      (interaction.kind === "question"
        ? interaction.questionId === params.questionId && params.approvalId == null
        : interaction.approvalId === params.approvalId && params.questionId == null)) : candidates;
    // Legacy notifications can recover only an unambiguous local request.
    const interaction = matches.length === 1 ? matches[0] : undefined;
    if (interaction && interaction.owner.originClientGeneration === this.clientGeneration &&
        currentOwnerMatches(this, interaction)) {
      // A fully bound turn-ended refusal closes this exact request even if its
      // terminal event was missed. Preserve the unknown receipt for reconciliation.
      if (bound && params.reason === "turn_ended") {
        this.pendingInteractions = this.pendingInteractions.map(item => item === interaction
          ? { ...item, turnEnded: true } : item);
        // Its unknown receipt must not keep obsolete focus over another card.
        if (this.focusedInteractionSelector &&
            matchesInteractionSelector(interaction, this.focusedInteractionSelector))
          this.focusInteraction(null);
      }
      this.markInteractionResponding(selectorForInteraction(interaction), false);
    } else {
      // A retained card cannot consume a refusal for a stale workspace or
      // authorization owner. Preserve the original receipt's recovery replay.
      this.notificationReplayGuard.release(message.method, params);
    }
    return;
  }
  // App-server loss revokes task input before the Gateway socket finishes closing.
  if (disconnected) {
    this.scheduleReconnect(text(params.reason) ?? "连接已断开");
    return;
  }
  if (message.method === "asyncQuestion/changed") {
    // Producer identity was checked before replay tracking. Transport sequence
    // metadata is separate from the strict question notification contract.
    const { serverId: _serverId, sequence: _sequence, ...questionParams } = params;
    // Rejected content cannot claim the sequence of its corrected recovery
    // replay, including when the original-task readback fails in the meantime.
    if (!this.handleAsyncQuestionChanged(questionParams))
      this.notificationReplayGuard.release(message.method, params, replayScope);
    return;
  }
  if (isInteractionRequestId(message.id) && message.method === "approval/request") {
    const owner = interactionOwner(this, params);
    const approvalId = text(params.approvalId);
    if (!owner || !approvalId?.trim()) return;
    this.enqueueInteraction({
      kind: "approval",
      requestId: message.id,
      approvalId,
      reason: text(params.reason) ?? "KCoder 请求执行此操作",
      action: record(params.action),
      availableDecisions: params.availableDecisions == null ? undefined
        : [...params.availableDecisions as NonNullable<ApprovalInteraction["availableDecisions"]>],
      owner,
    });
    return;
  }
  if (isInteractionRequestId(message.id) && message.method === "question/request") {
    const owner = interactionOwner(this, params);
    const questionId = text(params.questionId);
    if (!owner || !questionId?.trim()) return;
    const questions = Array.isArray(params.questions) ? params.questions : [];
    const sourceAgentValue = params.sourceAgent;
    const sourceAgent = record(sourceAgentValue);
    const sourceAgentId = text(sourceAgent.agentId);
    const sourceAgentParent = text(sourceAgent.parentSessionId);
    const hasSourceAgent = sourceAgentValue !== undefined && sourceAgentValue !== null;
    const hasBackgroundRun = sourceAgent.backgroundRun !== undefined && sourceAgent.backgroundRun !== null;
    const backgroundRun = record(sourceAgent.backgroundRun);
    const sourceAgentValid = !hasSourceAgent || Boolean(
      sourceAgentId?.trim() && sourceAgentParent === this.snapshot.threadId &&
      (!hasBackgroundRun || (text(backgroundRun.runId)?.trim() &&
        backgroundRun.parentSessionId === sourceAgentParent && backgroundRun.agentId === sourceAgentId)),
    );
    this.enqueueInteraction({
      kind: "question",
      requestId: message.id,
      questionId,
      ...(hasSourceAgent && sourceAgentValid
        ? {
            sourceAgent: {
              agentId: sourceAgentId!,
              parentSessionId: this.snapshot.threadId,
              ...(hasBackgroundRun ? { backgroundRun } : {}),
            },
          }
        : {}),
      questions: questions.map((value, index) => {
        const question = record(value);
        return {
          id: questionText(question.id) ?? `question-${index + 1}`,
          header: questionText(question.header) ?? "问题",
          prompt: questionText(question.prompt) ?? questionText(question.question) ?? "请选择",
          options: (Array.isArray(question.options)
            ? question.options
            : []
          ).map((option) => {
            const item = record(option);
            return {
              label: questionText(item.label) ?? questionText(item.value) ?? "选项",
              value: questionText(item.value) ?? questionText(item.label) ?? "",
              description: text(item.description),
            };
          }),
          allowsFreeform: question.allowsFreeform !== false,
          multiSelect: question.multiSelect === true,
        };
      }),
      ...(hasSourceAgent && !sourceAgentValid ? { sourceBindingConflict: true as const } : {}),
      owner: hasSourceAgent && !sourceAgentValid
        ? { ...owner, status: "unsupported" }
        : owner,
    });
    return;
  }
  if (
    message.method === "approval/resolved" ||
    message.method === "question/resolved"
  ) {
    const resolved = this.resolveInteraction(
      message.method === "approval/resolved" ? "approval" : "question",
      params,
    );
    // Only a projected receipt consumes its sequenced replay identity. A stale
    // binding must leave the authoritative recovery receipt eligible.
    if (!resolved) this.notificationReplayGuard.release(message.method, params);
    return;
  }
  if (message.method === "thread/goal/updated") {
    if (params.threadId !== this.snapshot.threadId) return;
    const goal = params.goal;
    if (goal === null) publishGoal(this, null);
    else if (goal && typeof goal === "object" && !Array.isArray(goal) &&
      typeof record(goal).objective === "string" && typeof record(goal).revision === "number")
      publishGoal(this, goal as unknown as ThreadGoal);
    return;
  }
  if (message.method === "thread/goal/continuation") {
    if (params.threadId !== this.snapshot.threadId || !text(params.status)) return;
    this.patch({ goalContinuation: { status: text(params.status)!, reason: text(params.reason) } });
    return;
  }
  if (message.method === "turn/started") {
    refreshSharedTranscript(this, "started", turnIdFrom(message));
    this.flushPendingDeltas();
    const turnId = turnIdFrom(message);
    const attemptId =
      text(params.attemptId) ?? text(record(params.turn).attemptId) ?? turnId;
    this.attemptByTurn.set(turnId, attemptId);
    if (Number.isSafeInteger(params.sequence))
      this.attemptSequence.set(turnId, Number(params.sequence));
    if (this.attemptByTurn.size > 256) {
      const first = this.attemptByTurn.keys().next().value!;
      this.attemptByTurn.delete(first);
      this.attemptSequence.delete(first);
    }
    const messages = this.snapshot.messages.map((item) =>
      item.role === "assistant" &&
      item.turnId === turnId &&
      item.status === "failed" &&
      !item.continuedByAttemptId &&
      (item.attemptId ?? turnId) !== attemptId
        ? { ...item, continuedByAttemptId: attemptId }
        : item,
    );
    this.patch({
      running: true,
      activeTurnId: turnId,
      messages,
      error: null,
      continuationUnknown: null,
      interruptedTurnRecoveryV1: undefined,
    });
    return;
  }
  const eventTurn = turnIdFrom(message);
  const floor = this.attemptSequence.get(eventTurn);
  if (
    floor !== undefined &&
    Number.isSafeInteger(params.sequence) &&
    Number(params.sequence) < floor
  )
    return;
  if (message.method === "item/delta") {
    const delta = text(record(params.delta).text);
    if (!delta) return;
    this.appendAssistantDelta(
      turnIdFrom(message),
      delta,
      text(params.itemId),
      numberValue(params.sequence),
      arrivalOrdinal,
    );
    return;
  }
  if (message.method === "agent/steer/applied") {
    const agentId = text(params.agentId);
    const messageId = text(params.messageId);
    if (agentId && messageId) {
      this.updateSubagentSteer(
        agentId,
        "applied",
        messageId,
        text(params.clientMessageId),
        numberValue(params.sequence),
        arrivalOrdinal,
      );
    }
    return;
  }
  if (message.method === "item/event") {
    const event = record(params.event);
    if (event.type === "assistant_thinking_delta") {
      const delta = text(event.text);
      if (delta)
        this.appendThinkingDelta(
          turnIdFrom(message),
          delta,
          numberValue(params.sequence),
          arrivalOrdinal,
        );
      return;
    }
    this.updateActivity(
      turnIdFrom(message),
      event,
      numberValue(params.sequence),
      arrivalOrdinal,
    );
    return;
  }
  if ((message.method === 'item/started' || message.method === 'item/completed') &&
      (isPeerAgentMessage(params.item) || isPeerAgentMessage(record(record(params.item).content ?? record(params.item).message)))) {
    const row = peerAgentItem(params.item, this.snapshot.threadId);
    if (row && !this.snapshot.messages.some(existing => existing.id === row.id)) {
      this.flushPendingDeltas();
      this.patch({ messages: [...this.snapshot.messages, row] });
    }
    return;
  }
  if (message.method === "item/started") {
    refreshSharedTranscript(this, "progress", turnIdFrom(message));
    this.flushPendingDeltas();
    const item = record(params.item);
    if (item.type === "agentMessage") {
      this.updateAssistantItem(
        turnIdFrom(message),
        item,
        numberValue(params.sequence),
        false,
        arrivalOrdinal,
      );
    } else if (item.type === "toolCall") {
      if (text(item.name)?.toLowerCase() === "todowrite")
        this.updateTodos(turnIdFrom(message), item);
      else
        this.updateTool(
          turnIdFrom(message),
          item,
          false,
          numberValue(params.sequence),
          arrivalOrdinal,
        );
    }
    return;
  }
  if (message.method === "item/completed") {
    this.flushPendingDeltas();
    const item = record(params.item);
    if (item.type === "agentMessage")
      this.updateAssistantItem(
        turnIdFrom(message),
        item,
        numberValue(params.sequence),
        true,
        arrivalOrdinal,
      );
    else if (
      item.type === "toolCall" &&
      text(item.name)?.toLowerCase() !== "todowrite"
    )
      this.updateTool(
        turnIdFrom(message),
        item,
        true,
        numberValue(params.sequence),
        arrivalOrdinal,
      );
    return;
  }
  if (message.method === "turn/completed") {
    refreshSharedTranscript(this, "completed", turnIdFrom(message));
    const turnId = turnIdFrom(message);
    const turn = record(params.turn);
    const attemptId =
      text(params.attemptId) ?? text(turn.attemptId) ?? this.attemptByTurn.get(turnId) ?? turnId;
    if (
      this.attemptByTurn.has(turnId) &&
      this.attemptByTurn.get(turnId) !== attemptId
    )
      return;
    this.flushPendingDeltas();
    this.attemptByTurn.set(turnId, attemptId);
    if (!this.finishedAttempts.has(attemptId)) this.completedTranscriptRevision++;
    this.finishedAttempts.add(attemptId);
    if (this.finishedAttempts.size > 256)
      this.finishedAttempts.delete(
        this.finishedAttempts.values().next().value!,
      );
    markTurnInteractionsEnded(this, turnId);
    const error = text(record(params.error).message);
    const providerFailure = decodeProviderFailure(record(params.error).details);
    const messages = [...this.snapshot.messages];
    const index = this.ensureAssistantMessage(messages, turnId);
    const cancelled = ["interrupted", "cancelled"].includes(
      String(turn.status),
    );
    const status =
      cancelled
        ? "cancelled"
        : turn.status === "failed" || error
          ? "failed"
          : "completed";
    const fileChanges = fileChangesFromValue(
      params.fileChanges ?? params.file_changes,
    );
    const assistant = { ...messages[index] };
    if (cancelled) {
      delete assistant.error;
      delete assistant.providerFailure;
    }
    messages[index] = {
      ...assistant,
      tools: assistant.tools?.map(tool => tool.status === "running" ? { ...tool, status: "unknown" as const } : tool),
      orderedBlocks: assistant.orderedBlocks?.map(block => block.kind === "tool" && block.status === "running" ? { ...block, status: "unknown" as const } : block),
      status,
      attemptId,
      ...(!cancelled && providerFailure ? { providerFailure } : {}),
      ...(!cancelled && error ? { error } : {}),
      ...(fileChanges ? { fileChanges } : {}),
      fileChangesCapture: normalizeTurnFileCapture(params.fileChangesCapture, { threadId: this.snapshot.threadId, turnId, attemptId }),
      reviewEvidence: normalizeReviewEvidence(params.reviewEvidence, { threadId: this.snapshot.threadId, turnId, attemptId }) ?? assistant.reviewEvidence,
    };
    if (this.snapshot.activeTurnId && this.snapshot.activeTurnId !== turnId) {
      this.patch({ messages });
      return;
    }
    this.patch({
      messages,
      running: false,
      activeTurnId: null,
      interaction: null,
      interactionCount: 0,
      error: cancelled ? null : (error ?? null),
    });
    void this.reconcilePendingInteractions(true);
  }
}

function interactionOwner(
  runtime: TaskRuntime,
  params: Record<string, unknown>,
): PendingInteraction["owner"] | null {
  const context = runtime.reconnectContext;
  if (!context) return null;
  const appServerId = runtime.client?.getAppServerId() ?? null;
  const threadId = text(params.threadId);
  const turnId = text(params.turnId);
  if (!appServerId || params.serverId !== appServerId ||
      !threadId || threadId !== runtime.snapshot.threadId || !turnId) return null;
  const appServerEpoch = text(params.appServerEpoch) ?? null;
  return {
    profileId: context.profile.id,
    profileAuthorizationScopeKey: profileAuthorizationScopeKey(context.profile),
    serverId: context.server.id,
    appServerId,
    serverConfigIdentity: interactionServerIdentity(context.server),
    threadId,
    turnId,
    appServerEpoch,
    runtimeInstanceNonce: runtime.runtimeInstanceNonce,
    profileActivationEpoch: context.profileActivationEpoch ?? -1,
    originClientGeneration: runtime.clientGeneration,
    status: appServerEpoch && turnId ? "pending" : "unsupported",
  };
}
