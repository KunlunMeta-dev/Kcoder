import { afterEach, expect, test, vi } from "vitest";
import type { RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [{ id: "fast", label: "Fast", description: "" }] }],
};
const changed = (record = question): RpcMessage => ({
  method: "asyncQuestion/changed", params: { threadId: record.threadId, question: record },
});
const latest: AsyncQuestionRecord = { ...question, revision: 2, status: "cancelled" };

class QuestionClient extends FakeClient {
  reads = 0;
  constructor(events: RpcMessage[] = [], private readonly questions = [latest]) { super([], events); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params = {}): Promise<T> {
    if (method === "asyncQuestion/list") {
      this.reads++;
      return { threadId: question.threadId, questions: this.questions } as T;
    }
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

test("resume keeps a successful question read started by replay", async () => {
  class SingleReadClient extends QuestionClient {
    override async request<T>(method: string, params = {}): Promise<T> {
      if (method === "asyncQuestion/list" && this.reads > 0) {
        this.reads++;
        throw new Error("Redundant recovery read failed");
      }
      return super.request<T>(method, params);
    }
  }
  const client = new SingleReadClient([changed()], [question]);
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));

  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.reads).toBe(1);
});

test.each(["resume", "reconnect"].flatMap(mode =>
  [false, true].map(sequenced => ({ mode, sequenced }))))(
  "$mode survives question replays while history is loading (sequenced=$sequenced)", async ({ mode, sequenced }) => {
  const replay: RpcMessage[] = Array.from({ length: 513 }, (_, sequence) => ({
    ...changed(), params: { ...changed().params, ...(sequenced ? { sequence } : {}) },
  }));
  replay.push(changed(latest));
  const client = new QuestionClient(mode === "resume" ? replay : []);
  let current = client;
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new QuestionClient(replay);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null });
  expect(runtime.client).toBe(current);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [latest] });
});

test.each(["resume", "reconnect"] as const)("%s reads the original task when valid question snapshots fill the byte buffer", async mode => {
  const questions: AsyncQuestionRecord[] = Array.from({ length: 20 }, (_, index) => ({
    ...question, questionId: `question-${index}`, requestId: `request-${index}`, toolCallId: `tool-${index}`,
    createdAtMs: index + 1,
    questions: Array.from({ length: 4 }, (_, item) => ({
      ...question.questions[0], id: `item-${item}`, question: "x".repeat(15_000),
    })),
  }));
  const events = questions.map(record => changed(record));
  let current = mode === "resume" ? new QuestionClient(events, questions) : new QuestionClient([], []);
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new QuestionClient(events, questions);
    await runtime.reconnectNow();
  }
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, threadId: question.threadId, error: null });
  await vi.waitFor(() => {
    const snapshot = runtime.getAsyncQuestionSnapshot();
    expect(snapshot.questions.map(record => record.questionId)).toEqual(questions.map(record => record.questionId));
    expect(snapshot).toMatchObject({ loading: false, error: undefined });
  });
  expect(runtime.getAsyncQuestionSnapshot().questions).toEqual(questions);
  expect(current.closed).toBe(false);
  expect(current.reads).toBeGreaterThan(0);
});

test.each(["resume", "reconnect"] as const)("%s keeps foreign async questions out of the original task's recovery buffer", async mode => {
  const foreign = Array.from({ length: 513 }, (_, index) => changed({
    ...question, threadId: "peer-thread", revision: index + 1,
  }));
  const events = [...foreign, changed(latest)];
  let current = new QuestionClient(mode === "resume" ? events : []);
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new QuestionClient(events);
    await runtime.reconnectNow();
  }
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, threadId: question.threadId, error: null });
  expect(runtime.client).toBe(current);
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [latest] });
});

test("question replay compaction retains original event order and forwards later live events", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  const turn: RpcMessage = { method: "turn/completed", params: { threadId: question.threadId, turnId: "source" } };
  client.emit(changed());
  client.emit(turn);
  for (let index = 0; index < 513; index++) client.emit(structuredClone(changed()));
  client.emit(changed(latest));
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([changed(), turn, changed(latest)]);
  client.emit(changed(latest));
  expect(receive).toHaveBeenCalledTimes(4);
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each(["resume", "reconnect"] as const)(
  "%s keeps a late sparse hint for a deduplicated question from overflowing the buffer",
  async mode => {
    const { threadId, questionId, revision } = question;
    const first: RpcMessage = { ...changed(), params: { ...changed().params, sequence: 0 } };
    const progress: RpcMessage[] = Array.from({ length: 511 }, (_, index) => ({
      method: "item/delta", params: { threadId, delta: String(index) },
    }));
    const replay: RpcMessage = { ...first, params: { ...first.params, sequence: 512 } };
    const hint: RpcMessage = { method: first.method,
      params: { sequence: 512, threadId, question: { threadId, questionId, revision } } };
    const events = [first, ...progress, replay, hint];
    let client = new QuestionClient(mode === "resume" ? events : []);
    taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    if (mode === "reconnect") {
      client = new QuestionClient(events);
      await runtime.reconnectNow();
    }
    await runtime.refreshAsyncQuestions();
    expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null });
    expect(runtime.client).toBe(client);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [latest], error: undefined });
    expect(client.closed).toBe(false);
  },
);

test("a deduplicated question replay does not cover a conflicting locator or revision", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never, question.threadId);
  const { threadId, questionId, revision } = question;
  const first: RpcMessage = { ...changed(), params: { ...changed().params, sequence: 0 } };
  const replay: RpcMessage = { ...first, params: { ...first.params, sequence: 1 } };
  const conflictingSource: RpcMessage = { method: first.method, params: {
    sequence: 1, threadId, question: { threadId, questionId, revision, sourceTurnId: "different-turn" },
  } };
  const conflictingRevision: RpcMessage = { method: first.method, params: {
    sequence: 1, threadId, question: { threadId, questionId, revision: revision + 1 },
  } };
  [first, replay, conflictingSource, conflictingRevision].forEach(message => client.emit(message));
  const receive = vi.fn();
  buffered.activate(receive)();
  expect(receive.mock.calls.map(([message]) => message)).toEqual([first, conflictingSource, conflictingRevision]);
});

test.each([false, true])("question replays do not consume the byte budget repeatedly (sequenced=%s)", sequenced => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  const large = changed({ ...question, questions: [{ ...question.questions[0], question: "x".repeat(12 * 1024) }] });
  if (sequenced) large.params = { ...large.params, sequence: 0 };
  for (let sequence = 0; sequence < 100; sequence++)
    client.emit({ ...large, params: { ...large.params, ...(sequenced ? { sequence } : {}) } });
  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([large]);
  stop();
});

test.each(["revision", "content", "thread", "ordinary event"] as const)(
  "distinct %s frames still enforce the original frame limit", kind => {
    const client = new FakeClient([]);
    const buffered = bufferNotifications(client as never);
    for (let index = 0; index < 513; index++) {
      const record = structuredClone(question);
      if (kind === "revision") {
        record.status = "cancelled";
        record.revision = index + 2;
      }
      if (kind === "content") record.questions[0].question = `Prompt ${index}`;
      if (kind === "thread") record.threadId = `thread-${index}`;
      client.emit(kind === "ordinary event" ? { method: "item/delta", params: { text: "same" } } : changed(record));
    }
    expect(buffered.hasOverflowed()).toBe(true);
    expect(() => buffered.activate(vi.fn())).toThrow("会话更新超过缓存上限");
    expect(client.listeners.size).toBe(0);
  },
);

test("a unique oversized question still fails closed at the byte limit", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  client.emit(changed({ ...question, deliveryError: "x".repeat(1024 * 1024) }));
  expect(buffered.hasOverflowed()).toBe(true);
  expect(() => buffered.activate(vi.fn())).toThrow("会话更新超过缓存上限");
  expect(client.listeners.size).toBe(0);
});

// Object member order has no meaning in JSON, including saved answer maps.
const reorderedChanged = (): RpcMessage => ({
  params: { question: Object.fromEntries(Object.entries(question).reverse()), threadId: question.threadId },
  method: "asyncQuestion/changed",
});

test("a reordered question replay cannot overflow a full recovery queue", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  const progress: RpcMessage[] = Array.from({ length: 511 }, (_, index) => ({
    method: "item/delta", params: { threadId: question.threadId, delta: String(index) },
  }));
  progress.forEach(message => client.emit(message));
  client.emit(changed());
  client.emit(reorderedChanged());
  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([...progress, changed()]);
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each(["resume", "reconnect"].flatMap(mode => ["snapshot", "locator"].map(replayKind => ({ mode, replayKind }))))(
  "$mode preserves the original task when a full queue receives a redundant $replayKind", async ({ mode, replayKind }) => {
  const progress: RpcMessage[] = Array.from({ length: 511 }, (_, index) => ({
    method: "item/delta", params: { threadId: question.threadId, delta: String(index) },
  }));
  const { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } = question;
  const equivalent = replayKind === "locator" ? {
    method: "asyncQuestion/changed", jsonrpc: "2.0",
    params: { threadId, sequence: 513, question: { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } },
  } : {
    ...changed({ ...question, answer: null, deliveryError: null }), jsonrpc: "2.0",
  };
  const replay = [...progress, changed(), equivalent];
  const client = new QuestionClient(mode === "resume" ? replay : []);
  let current = client;
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new QuestionClient(replay);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: question.threadId });
  expect(runtime.client).toBe(current);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [latest] });
});

test.each(["source", "revision", "status"] as const)(
  "a locator with distinct %s still consumes recovery capacity", distinct => {
    const client = new FakeClient([]);
    const buffered = bufferNotifications(client as never, question.threadId);
    // Compare two individually valid states at the same revision.
    const baseline = distinct === "status" ? latest : question;
    const { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } = baseline;
    client.emit(changed(baseline));
    for (let index = 0; index < 511; index++)
      client.emit({ method: "item/delta", params: { threadId, delta: String(index) } });
    client.emit({ method: "asyncQuestion/changed", params: { threadId, question: {
      threadId, questionId, requestId, sourceTurnId, toolCallId, revision,
      ...(distinct === "source" ? { toolCallId: "other-tool" } :
        distinct === "revision" ? { revision: revision + 1 } : { status: "stale" }),
    } } });
    expect(buffered.hasOverflowed()).toBe(true);
    expect(() => buffered.activate(vi.fn())).toThrow("会话更新超过缓存上限");
  },
);

test("buffered answer replays share State defaults and keep distinct answer text", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  const saved = { ...question, revision: 2, status: "queued" as const,
    answer: { submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "Original" } } } };
  const first = changed(saved);
  const equivalent = changed({ ...saved,
    answer: { ...saved.answer, answers: { item: { selectedOptionIds: [], text: "Original" } } } });
  const conflict = changed({ ...saved,
    answer: { ...saved.answer, answers: { item: { text: "Original " } } } });
  client.emit(first);
  client.emit(equivalent);
  client.emit(conflict);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([first, conflict]);
  stop();
});

const invalidThreadIds = ["\u0085", "thread\ud800", "x".repeat(257), "题".repeat(86)];

const uncorrelatableChanges = [
  ...invalidThreadIds.map(threadId => ({
    name: `task ID ${JSON.stringify(threadId)}`, params: { threadId, question: { ...question, threadId } },
  })),
  { name: "missing task", params: { question } },
  { name: "blank task", params: { threadId: " ", question: { ...question, threadId: " " } } },
  { name: "foreign task", params: { threadId: question.threadId, question: { ...question, threadId: "peer" } } },
  ...[undefined, "", " ", " \u0085\t", "question\ud800", 7, "题".repeat(86)].map(questionId => ({
    name: `question ID ${String(questionId)}`, params: { threadId: question.threadId, question: { ...question, questionId } },
  })),
  ...[undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(revision => ({
    name: `revision ${String(revision)}`, params: { threadId: question.threadId, question: { ...question, revision } },
  })),
];

test.each(uncorrelatableChanges)("uncorrelatable $name cannot consume task recovery capacity", ({ params }) => {
  const client = new QuestionClient();
  const buffered = bufferNotifications(client as never);
  const progress: RpcMessage[] = Array.from({ length: 511 }, (_, index) => ({
    method: "item/delta", params: { text: String(index) },
  }));
  progress.forEach(message => client.emit(message));
  client.emit(changed());
  client.emit({ method: "asyncQuestion/changed", params });
  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([...progress, changed()]);
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each(["resume", "reconnect"].flatMap(mode =>
  [undefined, " \u0085\t", "question\ud800"].map(questionId => ({ mode, questionId }))))(
  "$mode reads original questions despite uncorrelatable notification bursts ($questionId)", async ({ mode, questionId }) => {
  const invalid: RpcMessage[] = Array.from({ length: 513 }, (_, index) => ({
    method: "asyncQuestion/changed", params: {
      ...(questionId === undefined ? uncorrelatableChanges[index % uncorrelatableChanges.length]!.params
        : { threadId: question.threadId, question: { ...question, questionId } }), sequence: index,
    },
  }));
  const replay = [...invalid, changed(latest)];
  const client = new QuestionClient(mode === "resume" ? replay : []);
  let current = client;
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new QuestionClient(replay);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: question.threadId });
  expect(runtime.client).toBe(current);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [latest] });
  expect(current.closed).toBe(false);
});

test("correlatable malformed content remains visible to reconciliation and live delivery", () => {
  const client = new QuestionClient();
  const buffered = bufferNotifications(client as never);
  const malformed: RpcMessage = { method: "asyncQuestion/changed", params: {
    threadId: question.threadId, question: { threadId: question.threadId, questionId: "question", revision: 1 },
  } };
  client.emit(malformed);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive).toHaveBeenCalledExactlyOnceWith(malformed);
  const invalid: RpcMessage = { method: "asyncQuestion/changed", params: uncorrelatableChanges[0]!.params };
  client.emit(invalid);
  expect(receive).toHaveBeenLastCalledWith(invalid);
  stop();
});

test.each(["x".repeat(256), "题".repeat(85) + "x", "\ufeff", " \u0085Original\u0085 "])("a valid question ID remains deliverable without normalization (%s)", questionId => {
  const client = new QuestionClient();
  const buffered = bufferNotifications(client as never);
  const message = changed({ ...question, questionId, revision: Number.MAX_SAFE_INTEGER });
  client.emit(message);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive).toHaveBeenCalledExactlyOnceWith(message);
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each(["resume", "reconnect"].flatMap(mode =>
  invalidThreadIds.map(threadId => ({ mode, threadId }))))(
  "$mode preserves the original task despite invalid task notification bursts ($threadId)", async ({ mode, threadId }) => {
  const replay: RpcMessage[] = Array.from({ length: 513 }, (_, index) => changed({
    ...question, threadId, revision: index + 1,
  }));
  replay.push(changed(latest));
  const client = new QuestionClient(mode === "resume" ? replay : []);
  let current = client;
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new QuestionClient(replay);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: question.threadId });
  expect(runtime.client).toBe(current);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [latest] });
  expect(current.closed).toBe(false);
});

test.each(["x".repeat(256), "题".repeat(85) + "x", "task\ufeff", " \u0085Original\u0085 "])(
  "a valid task ID remains buffered without normalization (%s)", threadId => {
  const client = new QuestionClient();
  const buffered = bufferNotifications(client as never);
  const message = changed({ ...question, threadId });
  client.emit(message);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive).toHaveBeenCalledExactlyOnceWith(message);
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each(["hint", "snapshot"])("recovery keeps the newest question %s in wire order at the frame limit", kind => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never, question.threadId);
  const hint = (revision: number, sequence: number): RpcMessage => ({
    method: "asyncQuestion/changed",
    params: { threadId: question.threadId, sequence, question: {
      threadId: question.threadId, questionId: question.questionId, requestId: question.requestId,
      sourceTurnId: question.sourceTurnId, toolCallId: question.toolCallId, revision,
    } },
  });
  const progress: RpcMessage[] = Array.from({ length: 511 }, (_, index) => ({
    method: "item/delta", params: { threadId: question.threadId, delta: String(index) },
  }));
  const newest = hint(3, 512);
  const withdrawn: AsyncQuestionRecord = { ...latest, revision: 3,
    answer: { submissionId: "submission", acceptedAtMs: 2, answers: { item: { selectedOptionIds: ["fast"] } } },
  };
  client.emit(hint(1, 0));
  progress.forEach(message => client.emit(message));
  client.emit(kind === "snapshot"
    ? { ...newest, params: { ...newest.params, question: withdrawn } }
    : newest);
  client.emit(hint(2, 513));
  client.emit(hint(3, 514));

  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([...progress, newest]);
  stop();
});

test("byte-pressure compaction keeps the latest question locator for readback", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never, question.threadId);
  const { threadId, questionId, requestId, sourceTurnId, toolCallId } = question;
  const locator = { threadId, questionId, requestId, sourceTurnId, toolCallId };
  const progress: RpcMessage = {
    method: "item/delta", params: { threadId, delta: "x".repeat(1024 * 1024 - 1024) },
  };
  client.emit({ method: "asyncQuestion/changed", params: { threadId, question: { ...locator, revision: 1 } } });
  client.emit(progress);
  client.emit(changed({ ...latest, questions: [{ ...question.questions[0], question: "x".repeat(4096) }] }));

  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([progress, {
    method: "asyncQuestion/changed", params: { threadId, question: { ...locator, revision: latest.revision } },
  }]);
  stop();
});

test.each(["resume", "reconnect"] as const)("%s accepts a full question after its same-revision locator at capacity", async mode => {
  const { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } = question;
  const hint: RpcMessage = {
    method: "asyncQuestion/changed", params: { threadId, sequence: 0,
      question: { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } },
  };
  const progress: RpcMessage[] = Array.from({ length: 511 }, (_, index) => ({
    method: "item/delta", params: { threadId, delta: String(index) },
  }));
  const snapshot = changed(question);
  snapshot.params = { ...snapshot.params, sequence: 512 };
  const events = [hint, ...progress, snapshot];
  let client = new QuestionClient(mode === "resume" ? events : [], [question]);
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    client = new QuestionClient(events, [question]);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, threadId, error: null });
  expect(runtime.client).toBe(client);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, error: undefined, questions: [question] });
  expect(client.closed).toBe(false);
});

test.each(["requestId", "sourceTurnId", "toolCallId"] as const)(
  "recovery preserves a conflicting question locator (%s) for readback", field => {
    const client = new FakeClient([]);
    const buffered = bufferNotifications(client as never, question.threadId);
    const { threadId, questionId, requestId, sourceTurnId, toolCallId, revision } = question;
    const locator = { threadId, questionId, requestId, sourceTurnId, toolCallId, revision };
    const hint = (value: typeof locator): RpcMessage => ({
      method: "asyncQuestion/changed", params: { threadId, question: value },
    });
    const original = hint(locator);
    const conflicting = hint({ ...locator, [field]: "other-source" });
    const newest = hint({ ...locator, revision: revision + 1 });
    client.emit(original);
    client.emit(conflicting);
    client.emit(newest);

    const receive = vi.fn();
    const stop = buffered.activate(receive);
    expect(receive.mock.calls.map(([message]) => message)).toEqual([conflicting, newest]);
    stop();
  },
);
