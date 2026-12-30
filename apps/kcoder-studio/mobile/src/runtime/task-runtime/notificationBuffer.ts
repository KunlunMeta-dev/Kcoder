import { GatewayRpcClient, type RpcMessage } from "@/gateway/rpc";
import { allowedFields, isApprovalResponse, isAsyncQuestionRecord, isAsyncQuestionStatus, type AsyncQuestionRecord } from "../../../../shared/generated/contracts";
import { type BufferedSubscription } from "./types";
import { hasAsyncQuestionNotificationBinding, isInteractionRequestId, record } from "./normalizers";
import { hasAsyncQuestionText, hasValidAsyncQuestionRevision, hasValidQuestionAnswers } from "../../../../shared/asyncQuestionRecordValidation";
import { asyncQuestionRevisionFingerprint } from "../../../../shared/asyncQuestionRevision";
import { hasConflictingTurnIdentity } from "../../../../shared/turnNotificationIdentity";

const QUESTION_LOCATOR_FIELDS = ["threadId", "questionId", "requestId", "sourceTurnId", "toolCallId", "revision"];

function questionHintReplayKey(serverId: unknown, question: Record<string, unknown>): string {
  const { threadId, questionId, requestId, sourceTurnId, toolCallId } = question;
  return JSON.stringify(["legacy-question-hint", serverId, threadId, questionId, requestId, sourceTurnId, toolCallId]);
}

function isSameQuestionEvent(hint: RpcMessage, snapshot: RpcMessage, sequence = snapshot.params?.sequence): boolean {
  if (sequence === undefined || hint.params?.sequence !== sequence ||
      hint.params?.serverId !== snapshot.params?.serverId) return false;
  const locator = record(hint.params.question);
  const question = record(snapshot.params?.question);
  // Older locators can omit source fields. Explicit values still bind the event.
  return locator.threadId === question.threadId && locator.questionId === question.questionId &&
    ["requestId", "sourceTurnId", "toolCallId"].every(field =>
      locator[field] === undefined || locator[field] === question[field]);
}

function notificationReplayKey(message: RpcMessage): string {
  // JSON object members are unordered. Keep arrays and scalars unchanged.
  return JSON.stringify(message, (_key, value) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}

export function bufferNotifications(
  client: GatewayRpcClient,
  recoveringThreadId?: string,
): BufferedSubscription {
  const byteLimit = 2 * 1024 * 1024;
  const frameLimit = 512;
  const messages = new Map<string | symbol, { message: RpcMessage; bytes: number; hintRevision?: number; locatorOnly?: boolean }>();
  const questionReplaySequences = new Map<number, RpcMessage>();
  let target: ((message: RpcMessage) => void) | null = null;
  let cancelled = false;
  let overflowed = false;
  let bufferedBytes = 0;
  const unsubscribe = client.subscribe((message) => {
    if (cancelled) return;
    if (hasConflictingTurnIdentity(message)) return;
    // Unknown envelope fields cannot consume recovery capacity before the
    // strict question contract rejects them. Keep legacy transport omissions.
    if (message.method === "asyncQuestion/changed" && Object.keys(message.params ?? {}).some(field =>
        field !== "serverId" && field !== "sequence" &&
        !allowedFields.AsyncQuestionChangedNotification.includes(field))) return;
    // Older transports may bypass Gateway validation. Reject unusable async
    // ordering before it fills recovery capacity or reaches live observers.
    const sequence = message.params?.sequence;
    if (message.method === "asyncQuestion/changed" && sequence !== undefined &&
        (!Number.isSafeInteger(sequence) || Number(sequence) < 0)) return;
    // Reject unusable request choices before they spend recovery capacity or
    // reach a card through an older Gateway's compatibility transport.
    const decisions = message.params?.availableDecisions;
    if (message.method === "approval/request" && decisions != null &&
        (!Array.isArray(decisions) || decisions.length === 0 ||
          decisions.some(decision => !isApprovalResponse({ decision })))) return;
    // Invalid envelopes and foreign producers cannot reserve recovery capacity
    // before the runtime gets a chance to reject their input/terminal binding.
    if (["asyncQuestion/changed", "question/resolved", "approval/resolved", "gateway/interaction/replyRejected", "turn/started", "turn/completed"].includes(message.method ?? "") &&
        (message.id !== undefined ||
          (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") || (message.params?.serverId !== undefined &&
          message.params.serverId !== client.getAppServerId()))) return;
    // Uncorrelatable or unusable terminal outcomes cannot consume recovery slots or reach
    // protocol observers after activation.
    const epoch = message.params?.appServerEpoch;
    if (["question/resolved", "approval/resolved"].includes(message.method ?? "") &&
        // A transport ID alone cannot identify the original task, turn or card.
        (!["threadId", "turnId", message.method === "question/resolved" ? "questionId" : "approvalId"]
          .every(field => typeof message.params?.[field] === "string" &&
            /[^\s\p{White_Space}]/u.test(message.params[field] as string) &&
            !/\p{Surrogate}/u.test(message.params[field] as string)) ||
          message.params?.[message.method === "question/resolved" ? "approvalId" : "questionId"] != null ||
          !isInteractionRequestId(message.params?.requestId) ||
          // Match Gateway lifetime validation before an unusable receipt fills recovery.
          (epoch != null && (typeof epoch !== "string" || !/[^\s\p{White_Space}]/u.test(epoch) ||
            /\p{Surrogate}/u.test(epoch))) ||
          typeof message.params?.reason !== "string" || !hasAsyncQuestionText(message.params.reason) ||
          /\p{Surrogate}/u.test(message.params.reason) ||
          (message.method === "approval/resolved" && message.params.decision !== undefined &&
            !isApprovalResponse({ decision: message.params.decision })))) return;
    if (target) target(message);
    else if (!overflowed) {
      let questionReplayKey: string | undefined;
      let questionForReadback: AsyncQuestionRecord | undefined;
      let hintRevision: number | undefined;
      let locatorOnly = false;
      if (message.method === "asyncQuestion/changed") {
        const params = record(message.params);
        // Match Gateway routing admission before reserving recovery capacity.
        // Correlatable malformed content still reaches normal reconciliation.
        // Live handling already checks the original task. Apply the same
        // scope before a peer's updates can spend this task's recovery budget.
        if ((recoveringThreadId !== undefined && params.threadId !== recoveringThreadId) ||
            !hasAsyncQuestionNotificationBinding(params)) return;
        const question = record(params.question);
        const { revision, status, answer, deliveryError } = question;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) return;
        // Keep the newest locator for readback and the first malformed
        // snapshot for reconciliation. Full updates keep their wire order.
        const legacyHint = question.questions === undefined;
        // Legacy hints can omit state. Explicit state must be possible at
        // this revision before the hint reserves a slot in the resume queue.
        if (legacyHint && ((status !== undefined && !isAsyncQuestionStatus(status)) ||
            !hasValidAsyncQuestionRevision({ status, revision, answer, deliveryError }))) return;
        locatorOnly = legacyHint && Object.keys(question).every(field => QUESTION_LOCATOR_FIELDS.includes(field));
        if (locatorOnly) {
          const replayed = typeof sequence === "number" ? questionReplaySequences.get(sequence) : undefined;
          if (replayed && record(replayed.params?.question).revision === revision &&
              isSameQuestionEvent(message, replayed, sequence)) return;
          // An already buffered snapshot triggers the same durable read. Keep
          // hints with extra state or a different source/revision for reconciliation.
          for (const { message: buffered } of messages.values()) {
            if (buffered.method !== message.method || buffered.params?.serverId !== params.serverId) continue;
            const snapshot = record(buffered.params?.question);
            if ((isSameQuestionEvent(message, buffered) ||
                QUESTION_LOCATOR_FIELDS.every(field => snapshot[field] === question[field])) &&
                isAsyncQuestionRecord(snapshot) && hasValidQuestionAnswers(snapshot)) return;
          }
        }
        if (legacyHint) {
          // Only the newest revision of the same source locator covers an older hint.
          questionReplayKey = questionHintReplayKey(params.serverId, question);
          hintRevision = revision;
        } else if (!isAsyncQuestionRecord(question) || !hasValidQuestionAnswers(question)) {
          questionReplayKey = JSON.stringify(["invalid-full-question", params.serverId, params.threadId, question.questionId]);
        } else {
          // The durable revision already accounts for State's optional fields
          // and defaults. Envelope version and transport sequence add no state.
          questionForReadback = question;
          // A complete replay corrects bare locators for the same event before
          // admission, even when the legacy frame omitted the source fields.
          if (sequence !== undefined) {
            for (const [key, hint] of messages) {
              if (!hint.locatorOnly || !isSameQuestionEvent(hint.message, message)) continue;
              messages.delete(key);
              bufferedBytes -= hint.bytes;
            }
          }
          const producer = params.serverId === undefined ? "legacy" : `server:${params.serverId}`;
          // The JSON fingerprint already includes the task and question IDs and
          // escapes NUL, so it needs no second serialization.
          questionReplayKey = `full-question:${producer}\0${asyncQuestionRevisionFingerprint(question)}`;
        }
      }
      // Equivalent snapshots and receipts keep their first position. Turn IDs
      // span retry attempts, so only sequenced lifecycle events can be deduped.
      let replayKey: string | symbol = Symbol();
      const replayable = ["asyncQuestion/changed", "question/resolved", "approval/resolved", "gateway/interaction/replyRejected"].includes(message.method ?? "") ||
        (["turn/started", "turn/completed"].includes(message.method ?? "") &&
          Number.isSafeInteger(message.params?.sequence) && Number(message.params?.sequence) >= 0);
      if (message.id == null && replayable) {
        // Canonicalize only the incoming frame. Reserializing every retained
        // prompt for each replay stalls the JS thread during task recovery.
        replayKey = questionReplayKey ?? notificationReplayKey(message);
        if (hintRevision === undefined) {
          const retained = messages.get(replayKey);
          if (retained) {
            // Keep the first delivery position and remember which replay
            // sequence can still be followed by a partial locator.
            if (questionForReadback && typeof sequence === "number" &&
                sequence !== retained.message.params?.sequence) {
              questionReplaySequences.delete(sequence);
              questionReplaySequences.set(sequence, retained.message);
              if (questionReplaySequences.size > frameLimit)
                questionReplaySequences.delete(questionReplaySequences.keys().next().value!);
            }
            return;
          }
        }
      }
      let bytes = JSON.stringify(message).length * 2;
      const bytePressure = bufferedBytes + bytes > byteLimit;
      if (questionForReadback && (messages.size >= frameLimit || bytePressure)) {
        const { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } = questionForReadback;
        const locator = { threadId, questionId, requestId, sourceTurnId, toolCallId, revision };
        const hintKey = questionHintReplayKey(message.params?.serverId, locator);
        const previousHint = messages.get(hintKey);
        const previousHintRevision = previousHint?.hintRevision;
        // Under byte pressure keep a locator for readback. At the frame limit,
        // a full snapshot can replace a bare locator for the exact revision.
        // A compacted snapshot or a hint with state may still hide a conflict.
        if (previousHint?.locatorOnly && revision === previousHintRevision &&
            bufferedBytes - previousHint.bytes + bytes <= byteLimit) {
          messages.delete(hintKey);
          bufferedBytes -= previousHint.bytes;
        } else if (bytePressure || (previousHintRevision !== undefined && revision > previousHintRevision)) {
          replayKey = hintKey;
          hintRevision = revision;
          message = { ...message, params: { ...message.params, question: locator } };
          bytes = JSON.stringify(message).length * 2;
        }
      }
      const previous = messages.get(replayKey);
      if (previous && (hintRevision === undefined || previous.hintRevision === undefined ||
          hintRevision <= previous.hintRevision)) return;
      const nextBytes = bufferedBytes - (previous?.bytes ?? 0) + bytes;
      if ((!previous && messages.size >= frameLimit) || nextBytes > byteLimit) {
        overflowed = true;
        messages.clear();
        questionReplaySequences.clear();
        bufferedBytes = 0;
      } else {
        // Reinsert a newer hint at its own position in the stream.
        if (previous) messages.delete(replayKey);
        messages.set(replayKey, { message, bytes, hintRevision, locatorOnly });
        bufferedBytes = nextBytes;
      }
    }
  });
  return {
    hasOverflowed: () => overflowed,
    activate(listener) {
      if (overflowed) {
        cancelled = true;
        unsubscribe();
        throw new Error("会话更新超过缓存上限，请重新连接以读取完整记录。");
      }
      target = listener;
      const pending = [...messages.values()];
      messages.clear();
      questionReplaySequences.clear();
      // Replay is synchronous, so new notifications cannot overtake cached notifications.
      for (const { message } of pending) listener(message);
      bufferedBytes = 0;
      return unsubscribe;
    },
    cancel() {
      cancelled = true;
      messages.clear();
      questionReplaySequences.clear();
      unsubscribe();
    },
  };
}
