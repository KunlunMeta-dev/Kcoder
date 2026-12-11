import { hasAsyncQuestionText, hasValidAsyncQuestionDeliveryError, hasValidAsyncQuestionRevision, hasValidQuestionByteBudgets } from "../../../../shared/asyncQuestionRecordValidation";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { asyncQuestionRevisionFingerprint, asyncQuestionSourceFingerprint, asyncQuestionCommittedStateChanged } from "../../../../shared/asyncQuestionRevision";
import { encodePeerUtf8 } from "@/gateway/peer-transport-bytes";
import { profileAuthorizationScopeKey } from "@/state/profile-coordinator";
import {
  isAsyncQuestionAnswerResult,
  isAsyncQuestionAnswerValue,
  isAsyncQuestionCancelResult,
  isAsyncQuestionChangedNotification,
  isAsyncQuestionListParams,
  isAsyncQuestionListResult,
  isAsyncQuestionRecord,
  type AsyncQuestionAnswerParams,
  type AsyncQuestionCancelParams,
  type AsyncQuestionCancelResult,
  type AsyncQuestionListParams,
  type AsyncQuestionListResult,
} from "../../../../shared/generated/contracts";
import { interactionServerIdentity, workspaceThreadScopeIdentity } from "@/gateway/target-identity";
import { TaskRuntime } from "./core";
import type {
  AsyncQuestionAnswerPayload,
  AsyncQuestionRecord,
  AsyncQuestionSnapshot,
} from "./types";

const CAPABILITY = "asyncUserQuestionsV1";
const MAX_RECORDS = 512;
const MAX_ITEMS = 8;
const MAX_OPTIONS = 16;
const MAX_TEXT = 64 * 1024;
const MAX_ANSWER_BYTES = 16 * 1024;
const STATUSES = new Set([
  "pending",
  "answer_saved",
  "queued",
  "context_applied",
  "delivery_unknown",
  "delivery_failed",
  "cancelled",
  "stale",
]);

interface AsyncQuestionOwnerFence {
  client: NonNullable<TaskRuntime["client"]>;
  generation: number;
  runtimeInstanceNonce: number;
  threadId: string;
  current(): boolean;
}

// Retained cards are drafts, not authority for a replacement connection. Only
// its confirmed full list may reopen mutations; ordinary live refreshes do not
// revoke the already-confirmed owner's input.
const confirmedQuestionOwners = new WeakMap<TaskRuntime, AsyncQuestionOwnerFence>();
// First-seen notifications are provisional until an original-task list
// confirms their durable source and prompt.
const provisionalQuestionIds = new WeakMap<TaskRuntime, Set<string>>();

// Expose the existing runtime authority to retained cards without adding another
// readiness flag or treating an ordinary live refresh as a reconnect.
export function canMutateAsyncQuestions(this: TaskRuntime, questionId?: string): boolean {
  const owner = confirmedQuestionOwners.get(this);
  return owner?.current() === true && owner.client.supportsExperimental(CAPABILITY) === true &&
    this.asyncQuestionSnapshot.error === undefined &&
    (questionId === undefined || !provisionalQuestionIds.get(this)?.has(questionId));
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function requiredText(value: unknown): string | null {
  return typeof value === "string" && hasAsyncQuestionText(value) && value.length <= MAX_TEXT
    ? value
    : null;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MAX_TEXT ? value : undefined;
}

function safeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function finiteTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function parseAsyncQuestionRecord(value: unknown, expectedThreadId: string): AsyncQuestionRecord | null {
  if (!isAsyncQuestionRecord(value)) return null;
  const raw = object(value);
  if (!raw || raw.threadId !== expectedThreadId) return null;
  const questionId = requiredText(raw.questionId);
  const requestId = requiredText(raw.requestId);
  const sourceTurnId = requiredText(raw.sourceTurnId);
  const toolCallId = requiredText(raw.toolCallId);
  const revision = safeInteger(raw.revision);
  const createdAtMs = finiteTime(raw.createdAtMs);
  if (!questionId || requestId === null || !sourceTurnId || !toolCallId ||
      revision === null || createdAtMs === null || typeof raw.status !== "string" ||
      !STATUSES.has(raw.status) || !Array.isArray(raw.questions) ||
      raw.questions.length === 0 || raw.questions.length > MAX_ITEMS) return null;
  if (!hasValidAsyncQuestionRevision(value) || !hasValidAsyncQuestionDeliveryError(value)) return null;

  const itemIds = new Set<string>();
  const questions = [];
  for (const value of raw.questions) {
    const item = object(value);
    const id = requiredText(item?.id);
    const header = requiredText(item?.header);
    const question = requiredText(item?.question);
    if (!item || !id || itemIds.has(id) || !header || !question ||
        typeof item.multiSelect !== "boolean" || !Array.isArray(item.options) ||
        item.options.length > MAX_OPTIONS) return null;
    itemIds.add(id);
    const optionIds = new Set<string>();
    const options = [];
    for (const value of item.options) {
      const option = object(value);
      const optionId = requiredText(option?.id);
      const label = requiredText(option?.label);
      const description = optionalText(option?.description);
      if (!option || !optionId || optionIds.has(optionId) || !label ||
          (option.description !== undefined && description === undefined)) return null;
      optionIds.add(optionId);
      options.push({
        id: optionId,
        label,
        description: description ?? "",
      });
    }
    questions.push({
      id,
      header,
      question,
      options,
      multiSelect: item.multiSelect,
    });
  }

  if (!hasValidQuestionByteBudgets(value)) return null;

  let answer: AsyncQuestionRecord["answer"];
  if (raw.answer !== undefined && raw.answer !== null) {
    const answerRaw = object(raw.answer);
    const submissionId = requiredText(answerRaw?.submissionId);
    const acceptedAtMs = finiteTime(answerRaw?.acceptedAtMs);
    const answersRaw = object(answerRaw?.answers);
    if (!answerRaw || !submissionId || acceptedAtMs === null || !answersRaw) return null;
    const answerEntries: Array<[string, NonNullable<AsyncQuestionRecord["answer"]>["answers"][string]]> = [];
    // Answer maps are unordered. Canonicalize only their keys so semantically
    // identical replays cannot become same-revision content conflicts.
    for (const itemId of Object.keys(answersRaw).sort()) {
      const value = answersRaw[itemId];
      const answerValue = object(value);
      const selectedOptionIds = answerValue?.selectedOptionIds ?? [];
      if (!answerValue || !Array.isArray(selectedOptionIds) ||
          selectedOptionIds.some((id) => typeof id !== "string" || !id)) return null;
      const text = optionalText(answerValue.text);
      if (answerValue.text !== undefined && answerValue.text !== null &&
          text === undefined) return null;
      answerEntries.push([itemId, {
        selectedOptionIds: [...selectedOptionIds as string[]],
        // Saved answers are idempotency payloads. Preserve the server's exact
        // text, including empty/whitespace fields, when continuing delivery.
        ...(text === undefined ? {} : { text }),
      }]);
    }
    // Item IDs are protocol data. Define own properties without invoking the
    // legacy __proto__ setter, which would drop an answer from JSON and retries.
    const answers = Object.fromEntries(answerEntries);
    // Saved answers must satisfy the same item/selection rules as new input
    // before a list, notification or competing receipt can settle the card.
    try {
      validateAnswer({ questions }, answers);
    } catch {
      return null;
    }
    answer = { submissionId, answers, acceptedAtMs };
  }

  // Delivery states certify a saved answer. A structurally valid status alone
  // cannot consume the original card or its draft when the answer is missing.
  if (!answer && !["pending", "cancelled", "stale"].includes(raw.status)) return null;
  // State never reopens an answered question as pending. A contradictory
  // receipt cannot grant another answer or cancellation on the original card.
  if (answer && raw.status === "pending") return null;

  const deliveryError = value.deliveryError ?? undefined;
  return {
    questionId,
    requestId,
    threadId: expectedThreadId,
    sourceTurnId,
    toolCallId,
    revision,
    createdAtMs,
    status: raw.status as AsyncQuestionRecord["status"],
    questions,
    ...(answer ? { answer } : {}),
    ...(deliveryError === undefined ? {} : { deliveryError }),
  };
}

function parseQuestionList(value: unknown, threadId: string): AsyncQuestionRecord[] | null {
  if (!isAsyncQuestionListResult(value)) return null;
  const result = object(value) as AsyncQuestionListResult | null;
  if (!result || result.threadId !== threadId || !Array.isArray(result.questions) ||
      result.questions.length > MAX_RECORDS) return null;
  const questionIds = new Set<string>();
  const requestIds = new Set<string>();
  const sources = new Set<string>();
  const questions: AsyncQuestionRecord[] = [];
  for (const value of result.questions) {
    const question = parseAsyncQuestionRecord(value, threadId);
    if (!question || questionIds.has(question.questionId) || requestIds.has(question.requestId)) return null;
    // State permits one question per source turn and tool call in this task.
    const source = JSON.stringify([question.sourceTurnId, question.toolCallId]);
    if (sources.has(source)) return null;
    questionIds.add(question.questionId);
    requestIds.add(question.requestId);
    sources.add(source);
    questions.push(question);
  }
  return questions.sort((left, right) => left.createdAtMs - right.createdAtMs ||
    left.questionId.localeCompare(right.questionId));
}

function currentFence(runtime: TaskRuntime, requireCapability: boolean): AsyncQuestionOwnerFence | null {
  const client = runtime.client;
  const context = runtime.reconnectContext;
  const threadId = runtime.snapshot.threadId;
  const generation = runtime.clientGeneration;
  const runtimeInstanceNonce = runtime.runtimeInstanceNonce;
  const cwd = context?.threadCwd ?? runtime.snapshot.cwd;
  const workspace = workspaceThreadScopeIdentity(cwd);
  const appServerId = client?.getAppServerId();
  if (!client || !context || !threadId || !appServerId || !client.isTransportOpen() ||
      !runtime.snapshot.connected || runtime.disposed ||
      (requireCapability && client.supportsExperimental(CAPABILITY) !== true)) return null;
  const authorizationOwner = {
    profileId: context.profile.id,
    profileAuthorizationScopeKey: profileAuthorizationScopeKey(context.profile),
    serverId: context.server.id,
    serverConfigIdentity: interactionServerIdentity(context.server),
    profileActivationEpoch: context.profileActivationEpoch ?? -1,
  };
  const current = () => !runtime.disposed && runtime.client === client &&
    runtime.clientGeneration === generation && runtime.runtimeInstanceNonce === runtimeInstanceNonce &&
    // Reconnect invalidates input authority before the old socket is replaced.
    runtime.snapshot.connected &&
    runtime.snapshot.threadId === threadId && runtime.reconnectContext === context &&
    // Both public task state and reconnect routing can change in place. Neither
    // may renew the captured connection's question authority for another workspace.
    workspaceThreadScopeIdentity(runtime.snapshot.cwd) === workspace &&
    workspaceThreadScopeIdentity(context.threadCwd ?? runtime.snapshot.cwd) === workspace &&
    runtime.client?.getAppServerId() === appServerId && client.isTransportOpen() &&
    client.matchesRuntimeOwner(context.profile, context.server, cwd) &&
    context.isCurrentInteractionOwner?.(authorizationOwner) === true &&
    (!requireCapability || client.supportsExperimental(CAPABILITY) === true);
  const owner = { client, generation, runtimeInstanceNonce, threadId, current };
  return owner.current() ? owner : null;
}

function publish(runtime: TaskRuntime, update: Partial<AsyncQuestionSnapshot>): void {
  runtime.asyncQuestionSnapshot = { ...runtime.asyncQuestionSnapshot, ...update };
  for (const listener of runtime.listeners) listener();
}

function recoveredMutationIds(runtime: TaskRuntime): string[] {
  // A successful original-task snapshot retires locks from replaced connections.
  // Keep live requests locked; readback never repeats their side effects.
  for (const [id, owner] of runtime.asyncQuestionMutationIds) {
    if (!owner.current()) runtime.asyncQuestionMutationIds.delete(id);
  }
  return [...runtime.asyncQuestionMutationIds.keys()];
}

function finishMutation(runtime: TaskRuntime, questionId: string, owner: AsyncQuestionOwnerFence): void {
  // A late completion cannot release a replacement connection's request lock.
  if (runtime.asyncQuestionMutationIds.get(questionId) !== owner) return;
  runtime.asyncQuestionMutationIds.delete(questionId);
  if (!runtime.disposed) publish(runtime, { mutatingQuestionIds: [...runtime.asyncQuestionMutationIds.keys()] });
}

function upsertQuestion(
  runtime: TaskRuntime,
  question: AsyncQuestionRecord,
  source: "receipt" | "notification" = "receipt",
): void {
  const previous = runtime.asyncQuestionSnapshot.questions.find((item) =>
    item.questionId === question.questionId);
  // Compare the receipt with the displayed source before ordering revisions.
  if (previous && (!sameQuestionSource(previous, question) ||
      asyncQuestionCommittedStateChanged(previous, question) ||
      (previous.revision === question.revision &&
        asyncQuestionRevisionFingerprint(previous) !== asyncQuestionRevisionFingerprint(question)))) {
    const error = "The server returned a conflicting async question receipt. Refresh its status before answering.";
    publish(runtime, { error });
    throw new Error(error);
  }
  if (source === "notification" && !previous) {
    let provisional = provisionalQuestionIds.get(runtime);
    if (!provisional) {
      provisional = new Set();
      provisionalQuestionIds.set(runtime, provisional);
    }
    provisional.add(question.questionId);
  }
  if (previous && previous.revision > question.revision) return;
  const questions = runtime.asyncQuestionSnapshot.questions.filter((item) =>
    item.questionId !== question.questionId);
  questions.push(question);
  questions.sort((left, right) => left.createdAtMs - right.createdAtMs ||
    left.questionId.localeCompare(right.questionId));
  publish(runtime, { supported: true, questions });
}

function sameQuestionSource(left: AsyncQuestionRecord, right: AsyncQuestionRecord): boolean {
  return asyncQuestionSourceFingerprint(left) === asyncQuestionSourceFingerprint(right);
}

function validateAnswer(question: Pick<AsyncQuestionRecord, "questions">, answers: AsyncQuestionAnswerPayload): void {
  const itemIds = new Set(question.questions.map((item) => item.id));
  if (Object.keys(answers).length !== itemIds.size || Object.keys(answers).some((id) => !itemIds.has(id)))
    throw new Error("Provide an answer for each question.");
  for (const item of question.questions) {
    const answer = answers[item.id];
    // Validate the raw contract before defaults or text access can conceal an
    // invalid value. Rejection must precede busy publication and RPC dispatch.
    if (!isAsyncQuestionAnswerValue(answer))
      throw new Error("Select an option or enter a response for every question.");
    const optionIds = new Set(item.options.map((option) => option.id));
    const selected = answer?.selectedOptionIds ?? [];
    const text = answer?.text;
    if (selected.length > MAX_OPTIONS ||
        selected.some((id) => !optionIds.has(id)) || new Set(selected).size !== selected.length ||
        (!item.multiSelect && selected.length > 1) ||
        (selected.length === 0 && !hasAsyncQuestionText(text ?? "")))
      throw new Error("Select an option or enter a response for every question.");
  }
  // State measures the serde-serialized answer map: omitted selections become
  // an empty Vec, and null/omitted text is skipped. Count that same shape without
  // changing the submitted payload used for stable answer receipt matching.
  const persistedAnswers = Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, {
    selectedOptionIds: answer.selectedOptionIds ?? [],
    ...(answer.text == null ? {} : { text: answer.text }),
  }]));
  if (utf8ByteLength(JSON.stringify(persistedAnswers)) > MAX_ANSWER_BYTES)
    throw new Error("The response is too long. Shorten it and try again.");
}

function matchesSavedAnswer(
  candidate: AsyncQuestionAnswerPayload,
  saved: NonNullable<AsyncQuestionRecord["answer"]>["answers"],
): boolean {
  const candidateIds = Object.keys(candidate).sort();
  const savedIds = Object.keys(saved).sort();
  if (candidateIds.length !== savedIds.length ||
      candidateIds.some((id, index) => id !== savedIds[index])) return false;
  return savedIds.every((id) => {
    const candidateAnswer = object(candidate[id]);
    const savedAnswer = object(saved[id]);
    if (!candidateAnswer || !savedAnswer) return false;
    // Match Rust's defaults without changing the text or selection order that
    // contributes to the saved answer digest.
    const candidateOptions = candidateAnswer.selectedOptionIds === undefined
      ? [] : candidateAnswer.selectedOptionIds;
    const savedOptions = savedAnswer.selectedOptionIds === undefined
      ? [] : savedAnswer.selectedOptionIds;
    if (!Array.isArray(candidateOptions) || !Array.isArray(savedOptions) ||
        candidateOptions.length !== savedOptions.length ||
        candidateOptions.some((optionId, index) => optionId !== savedOptions[index])) return false;
    return (candidateAnswer.text ?? undefined) === (savedAnswer.text ?? undefined);
  });
}

interface PendingQuestionRefresh {
  owner: AsyncQuestionOwnerFence;
  again: boolean;
  notificationFingerprints: Set<string>;
  promise: Promise<void>;
}

const pendingQuestionRefreshes = new WeakMap<TaskRuntime, PendingQuestionRefresh>();

export async function refreshAsyncQuestions(this: TaskRuntime): Promise<void> {
  const owner = currentFence(this, false);
  if (!owner) return;
  const pending = pendingQuestionRefreshes.get(this);
  if (pending?.owner.current()) {
    // A change received during a read needs a later snapshot, not another
    // concurrent full-list RPC. All callers await the trailing reconciliation.
    pending.again = true;
    return pending.promise;
  }
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  const refresh: PendingQuestionRefresh = { owner, again: false, notificationFingerprints: new Set(), promise };
  pendingQuestionRefreshes.set(this, refresh);
  const release = () => {
    // An old connection must not release its replacement's in-flight read.
    if (pendingQuestionRefreshes.get(this) === refresh) {
      pendingQuestionRefreshes.delete(this);
      // Ownership fences discard stale data, but the settled read still owns
      // its local loading flag. Do not retain obsolete loading after revocation.
      if (!this.disposed && this.asyncQuestionSnapshot.loading) publish(this, { loading: false });
    }
  };
  void (async () => {
    try {
      do {
        refresh.again = false;
        await refreshAsyncQuestionsOnce(this, owner, () => refresh.again);
      } while (refresh.again && owner.current());
    } finally {
      // Close the owner slot before the Promise completion microtask. A change
      // arriving after the loop finishes must start a new read, not be lost.
      release();
    }
  })().then(resolve, reject);
  return refresh.promise;
}

async function refreshAsyncQuestionsOnce(
  runtime: TaskRuntime,
  owner: AsyncQuestionOwnerFence,
  superseded: () => boolean,
): Promise<void> {
  if (!owner.current()) return;
  if (owner.client.supportsExperimental(CAPABILITY) !== true) {
    // Capability loss does not withdraw durable questions. Retain their source
    // and answer fences for the next supported connection's full-list recovery.
    publish(runtime, { supported: false, loading: false, error: undefined,
      mutatingQuestionIds: recoveredMutationIds(runtime) });
    return;
  }
  const sequence = ++runtime.asyncQuestionListSequence;
  try {
    // Retain a failed read until an authoritative snapshot succeeds. Starting a
    // retry does not make the retained cards safe to mutate.
    publish(runtime, { supported: true, loading: true });
    const params: AsyncQuestionListParams = {
      threadId: owner.threadId,
      includeTerminal: true,
    };
    if (!isAsyncQuestionListParams(params)) throw new Error("The async question list request was invalid.");
    // Publishing loading state can synchronously reconnect or revoke the owner.
    if (!owner.current()) return;
    const result = await owner.client.request<AsyncQuestionListResult>("asyncQuestion/list", params);
    const questions = parseQuestionList(result, owner.threadId);
    if (!owner.current() || sequence !== runtime.asyncQuestionListSequence || superseded()) return;
    if (!questions) throw new Error("The server returned an invalid async question list.");
    // A mutation receipt can arrive while this list read is in flight.
    // Keep its newer revision instead of reopening an already settled card.
    const currentById = new Map(runtime.asyncQuestionSnapshot.questions.map((question) =>
      [question.questionId, question]));
    // An unconfirmed notification can be corrected by the original list.
    // A later revision still requires readback for the same question source.
    const provisional = provisionalQuestionIds.get(runtime);
    const receivedIds = new Set(questions.map(question => question.questionId));
    if ([...currentById.values()].some(question => !receivedIds.has(question.questionId) &&
        (question.revision > 1 || !provisional?.has(question.questionId))))
      throw new Error("The server returned an incomplete async question list.");
    const reconciled = questions.map((question) => {
      const current = currentById.get(question.questionId);
      if (current && provisional?.has(question.questionId)) {
        if (current.revision === 1 || !sameQuestionSource(current, question)) return question;
        if (question.revision < current.revision)
          throw new Error("The server returned an outdated async question list.");
      }
      // Revisions order one original question, never a replacement source that
      // reused its ID. Reject before the newer-revision merge can retain it.
      if (current && (asyncQuestionCommittedStateChanged(current, question) || !sameQuestionSource(current, question) ||
          (current.revision === question.revision &&
            asyncQuestionRevisionFingerprint(current) !== asyncQuestionRevisionFingerprint(question))))
        throw new Error("The server returned an invalid async question list.");
      return current && current.revision > question.revision ? current : question;
    });
    provisionalQuestionIds.delete(runtime);
    confirmedQuestionOwners.set(runtime, owner);
    publish(runtime, { supported: true, loading: false, questions: reconciled, error: undefined,
      mutatingQuestionIds: recoveredMutationIds(runtime) });
  } catch (error) {
    if (!owner.current() || sequence !== runtime.asyncQuestionListSequence || superseded()) return;
    publish(runtime, {
      supported: true,
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function answerAsyncQuestion(
  this: TaskRuntime,
  input: {
    questionId: string;
    submissionId: string;
    expectedRevision: number;
    answers: AsyncQuestionAnswerPayload;
  },
): Promise<{ accepted: boolean; duplicate: boolean; question: AsyncQuestionRecord }> {
  // Freeze the submitted payload before dispatch while preserving omitted
  // optional fields. Reject numbers that JSON would silently write as null.
  const request = {
    ...input,
    answers: JSON.parse(JSON.stringify(input.answers, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value))
        throw new Error("Select an option or enter a response for every question.");
      return value;
    })) as AsyncQuestionAnswerPayload,
  };
  const owner = currentFence(this, true);
  const question = this.asyncQuestionSnapshot.questions.find((item) =>
    item.questionId === request.questionId);
  const isNewAnswer = question?.status === "pending";
  const isSavedAnswerRetry = Boolean(
    question &&
    (question.status === "queued" || question.status === "answer_saved") &&
    question.answer &&
    question.answer.submissionId === request.submissionId &&
    matchesSavedAnswer(request.answers, question.answer.answers)
  );
  if (!owner || !canMutateAsyncQuestions.call(this, request.questionId) || !question || (!isNewAnswer && !isSavedAnswerRetry) ||
      question.revision !== request.expectedRevision || !hasAsyncQuestionText(request.submissionId))
    throw new Error("This question is no longer current. Refresh its status before answering.");
  validateAnswer(question, request.answers);
  const mutationKey = request.questionId;
  if (this.asyncQuestionMutationIds.has(mutationKey))
    throw new Error("This question already has an answer request in progress.");
  this.asyncQuestionMutationIds.set(mutationKey, owner);
  let confirmation: { accepted: boolean; duplicate: boolean; question: AsyncQuestionRecord };
  try {
    publish(this, { mutatingQuestionIds: [...this.asyncQuestionMutationIds.keys()] });
    const params: AsyncQuestionAnswerParams = {
      threadId: owner.threadId,
      questionId: request.questionId,
      submissionId: request.submissionId,
      expectedRevision: request.expectedRevision,
      answers: request.answers,
    };
    // Busy-state subscribers can synchronously receive a peer update before dispatch.
    if (!owner.current() || !canMutateAsyncQuestions.call(this, mutationKey) ||
        !this.asyncQuestionSnapshot.questions.includes(question))
      throw new Error("This question is no longer current. Refresh its status before answering.");
    const result = await owner.client.request<unknown>("asyncQuestion/answer", params);
    const receipt = object(result);
    const startedTurn = object(receipt?.startedTurn);
    // Legacy receipts may omit only the nested task ID. Bind that omission to
    // the captured owner before strict validation; explicit IDs still must match.
    const payload = startedTurn && startedTurn.threadId === undefined
      ? { ...receipt, startedTurn: { ...startedTurn, threadId: owner.threadId } }
      : result;
    if (!isAsyncQuestionAnswerResult(payload)) throw new Error("The server returned an invalid async question answer receipt.");
    // Only an accepted submission can be an exact retry or start a turn.
    if (!payload.accepted && (payload.duplicate || payload.startedTurn != null))
      throw new Error("The server returned an invalid async question answer receipt.");
    const responseQuestion = parseAsyncQuestionRecord(payload.question, owner.threadId);
    // Every successful answer RPC returns the saved winner, including a lost
    // race. A pending/withdrawn record alone cannot confirm this submission.
    if (payload.threadId !== owner.threadId || !responseQuestion?.answer ||
        responseQuestion.questionId !== request.questionId ||
        !sameQuestionSource(responseQuestion, question) ||
        // A first save advances State's revision. Exact retries can return the
        // saved winner without advancing it, regardless of expectedRevision.
        (payload.accepted && !payload.duplicate && responseQuestion.revision <= request.expectedRevision) ||
        // Admission pairs the new running turn with the saved queued snapshot.
        // Later delivery progress is reconciled separately.
        (payload.startedTurn != null && (payload.startedTurn.status !== "running" ||
          responseQuestion.status !== "queued" ||
          payload.startedTurn.id === responseQuestion.sourceTurnId ||
          !hasAsyncQuestionText(payload.startedTurn.id) ||
          (payload.startedTurn.attemptId != null && !hasAsyncQuestionText(payload.startedTurn.attemptId)) ||
          payload.startedTurn.threadId !== owner.threadId ||
          // Legacy Gateways may forward an alias that identifies a peer turn.
          (object(payload.startedTurn)?.turnId !== undefined &&
            object(payload.startedTurn)?.turnId !== payload.startedTurn.id))) ||
        // State accepts an exact saved submission, including a retry. A losing
        // receipt must identify a different submission or different answer.
        (payload.accepted !== (responseQuestion.answer.submissionId === request.submissionId &&
          matchesSavedAnswer(request.answers, responseQuestion.answer.answers))))
      throw new Error("The server returned an invalid async question answer receipt.");
    if (!owner.current()) throw new Error("The task owner changed before the answer was confirmed.");
    upsertQuestion(this, responseQuestion);
    confirmation = {
      accepted: payload.accepted,
      duplicate: payload.duplicate,
      question: responseQuestion,
    };
  } catch (error) {
    // Reconciliation owns its loading/error state; a slow read must not keep
    // the failed mutation or its local busy flag pending. Never replay it.
    if (owner.current()) {
      // Releasing busy must not reopen uncertain input before readback. A newer
      // authoritative revision already supersedes this request's failure.
      const current = this.asyncQuestionSnapshot.questions.find((item) => item.questionId === request.questionId);
      if (current && current.revision <= request.expectedRevision)
        publish(this, { error: error instanceof Error ? error.message : String(error) });
      if (owner.current()) void this.refreshAsyncQuestions();
    }
    throw error;
  } finally {
    finishMutation(this, mutationKey, owner);
  }
  // Receipt and busy-state subscribers can synchronously replace the owner.
  // Confirm input only after both publications, preserving the saved fact.
  if (!owner.current()) throw new Error("The task owner changed before the answer was confirmed.");
  return confirmation;
}

export async function cancelAsyncQuestion(
  this: TaskRuntime,
  input: { questionId: string; expectedRevision: number },
): Promise<AsyncQuestionRecord> {
  const request = { ...input };
  const owner = currentFence(this, true);
  const question = this.asyncQuestionSnapshot.questions.find((item) =>
    item.questionId === request.questionId);
  if (!owner || !canMutateAsyncQuestions.call(this, request.questionId) || !question || question.status !== "pending" ||
      question.revision !== request.expectedRevision)
    throw new Error("This question is no longer current. Refresh its status before cancelling.");
  const mutationKey = request.questionId;
  if (this.asyncQuestionMutationIds.has(mutationKey))
    throw new Error("This question already has an answer request in progress.");
  this.asyncQuestionMutationIds.set(mutationKey, owner);
  let confirmation: AsyncQuestionRecord;
  try {
    publish(this, { mutatingQuestionIds: [...this.asyncQuestionMutationIds.keys()] });
    const params: AsyncQuestionCancelParams = {
      threadId: owner.threadId,
      questionId: request.questionId,
      expectedRevision: request.expectedRevision,
    };
    if (!owner.current() || !canMutateAsyncQuestions.call(this, mutationKey) ||
        !this.asyncQuestionSnapshot.questions.includes(question))
      throw new Error("This question is no longer current. Refresh its status before cancelling.");
    const result = await owner.client.request<AsyncQuestionCancelResult>("asyncQuestion/cancel", params);
    if (!isAsyncQuestionCancelResult(result)) throw new Error("The server returned an invalid async question cancellation receipt.");
    const payload = result;
    const responseQuestion = parseAsyncQuestionRecord(payload.question, owner.threadId);
    // A bound record is not a cancellation receipt unless withdrawal committed.
    if (payload.threadId !== owner.threadId || !responseQuestion || responseQuestion.status !== "cancelled" ||
        responseQuestion.questionId !== request.questionId ||
        // The confirmed pending card predates withdrawal, including a peer's
        // idempotent cancellation. An older receipt cannot settle this revision.
        responseQuestion.revision <= request.expectedRevision ||
        !sameQuestionSource(responseQuestion, question))
      throw new Error("The server returned an invalid async question cancellation receipt.");
    if (!owner.current()) throw new Error("The task owner changed before cancellation was confirmed.");
    upsertQuestion(this, responseQuestion);
    confirmation = responseQuestion;
  } catch (error) {
    // Reconciliation owns its loading/error state; a slow read must not keep
    // the failed mutation or its local busy flag pending. Never replay it.
    if (owner.current()) {
      // Releasing busy must not reopen uncertain input before readback. A newer
      // authoritative revision already supersedes this request's failure.
      const current = this.asyncQuestionSnapshot.questions.find((item) => item.questionId === request.questionId);
      if (current && current.revision <= request.expectedRevision)
        publish(this, { error: error instanceof Error ? error.message : String(error) });
      if (owner.current()) void this.refreshAsyncQuestions();
    }
    throw error;
  } finally {
    finishMutation(this, mutationKey, owner);
  }
  if (!owner.current()) throw new Error("The task owner changed before cancellation was confirmed.");
  return confirmation;
}

export function handleAsyncQuestionChanged(
  this: TaskRuntime,
  params: Record<string, unknown>,
): boolean {
  const owner = currentFence(this, true);
  if (!owner || !owner.current() || params.threadId !== owner.threadId) return false;
  // A compact resume hint has locators and a revision, but no snapshot to
  // validate. Only a strictly older hint covered by this owner's confirmed
  // record can be ignored. Equal revisions may still conceal a conflict.
  const hint = object(params.question);
  if (hint?.threadId === owner.threadId && hint.questions === undefined && typeof hint.questionId === "string" &&
      confirmedQuestionOwners.get(this)?.current() &&
      !provisionalQuestionIds.get(this)?.has(hint.questionId)) {
    const { threadId, questionId, revision, requestId, sourceTurnId, toolCallId, ...fields } = hint;
    const previous = this.asyncQuestionSnapshot.questions.find(item => item.questionId === questionId);
    if (previous?.threadId === threadId && typeof revision === "number" &&
        Number.isSafeInteger(revision) && revision > 0 && revision < previous.revision &&
        Object.keys(fields).length === 0 &&
        (requestId === undefined || requestId === previous.requestId) &&
        (sourceTurnId === undefined || sourceTurnId === previous.sourceTurnId) &&
        (toolCallId === undefined || toolCallId === previous.toolCallId)) return true;
  }
  const question = isAsyncQuestionChangedNotification(params)
    ? parseAsyncQuestionRecord(params.question, owner.threadId) : null;
  const known = this.asyncQuestionSnapshot.questions;
  const previous = known.find((item) => item.questionId === question?.questionId);
  // The durable ledger binds a single question ID to each request and source.
  const identityAlreadyBound = question && known.some(item =>
    item.questionId !== question.questionId && (item.requestId === question.requestId ||
      (item.sourceTurnId === question.sourceTurnId && item.toolCallId === question.toolCallId)));
  // Invalid updates and source/content conflicts revoke input until the original
  // list is confirmed. Retaining the old card must not leave it actionable.
  if (!question || identityAlreadyBound || (previous && (asyncQuestionCommittedStateChanged(previous, question) || !sameQuestionSource(previous, question) ||
      (question.revision === previous.revision && asyncQuestionRevisionFingerprint(previous) !== asyncQuestionRevisionFingerprint(question))))) {
    // Keep conflict replays within the current read from invalidating every
    // trailing snapshot or hiding its failure. Distinct conflicts still reconcile.
    const pending = pendingQuestionRefreshes.get(this);
    if (pending?.owner.current()) {
      // Malformed replays also add no state. Hash their original JSON so this
      // bounded window retains neither large invalid records nor answer text.
      const fingerprint = question ? asyncQuestionRevisionFingerprint(question)
        : bytesToHex(sha256(encodePeerUtf8(JSON.stringify(params))));
      if (pending.notificationFingerprints.has(fingerprint)) return false;
      // Retain every observed version within this read's bounded window, so
      // interleaved replays cannot replace each other's deduplication identity.
      if (pending.notificationFingerprints.size < MAX_RECORDS)
        pending.notificationFingerprints.add(fingerprint);
    }
    publish(this, { error: "The server returned an invalid or conflicting async question update. Refresh its status before answering." });
    if (owner.current()) void this.refreshAsyncQuestions();
    return false;
  }
  // Older revisions and exact replays add no state and must not supersede an
  // in-flight read or erase its failure. Same-revision conflicts still reconcile.
  if (previous && (question.revision < previous.revision ||
      asyncQuestionRevisionFingerprint(previous) === asyncQuestionRevisionFingerprint(question))) return true;
  upsertQuestion(this, question, "notification");
  void this.refreshAsyncQuestions();
  return true;
}
