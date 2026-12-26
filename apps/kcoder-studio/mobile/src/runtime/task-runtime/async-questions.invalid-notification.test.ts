import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [{ id: "fast", label: "Fast", description: "" }] }],
};
const answers = { item: { selectedOptionIds: ["fast"] } };

class QuestionClient extends FakeClient {
  calls: string[] = [];
  read?: () => Promise<unknown>;
  constructor(public original: AsyncQuestionRecord) { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === "asyncQuestion/list") return (this.read ? await this.read()
      : { threadId: question.threadId, questions: [this.original] }) as T;
    if (method === "asyncQuestion/answer" && this.original.status === "queued") return {
      threadId: question.threadId, question: this.original, accepted: true, duplicate: true,
    } as T;
    if (method === "asyncQuestion/answer" || method === "asyncQuestion/cancel") return {
      threadId: question.threadId,
      question: { ...this.original, revision: this.original.revision + 1,
        status: method === "asyncQuestion/cancel" ? "cancelled" : "queued",
        ...(method === "asyncQuestion/answer" ? { answer: {
          submissionId: params.submissionId, acceptedAtMs: 2, answers,
        } } : {}),
      },
      ...(method === "asyncQuestion/answer" ? { accepted: true, duplicate: false } : {}),
    } as T;
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

async function fixture(original = question) {
  const client = new QuestionClient(original);
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await runtime.refreshAsyncQuestions();
  client.calls = [];
  return { runtime, client };
}

const invalidUpdates = [
  { name: "missing source identity", record: { ...question, sourceTurnId: undefined } },
  { name: "incomplete saved answer", record: { ...question, revision: 2, status: "queued",
    answer: { submissionId: "other-device", acceptedAtMs: 2, answers: {} } } },
];

for (const invalid of invalidUpdates) {
  test.each(["answer", "cancel", "continue"] as const)(
    `%s waits for original-task readback after an update with ${invalid.name}`,
    async operation => {
      const original: AsyncQuestionRecord = operation === "continue" ? {
        ...question, revision: 2, status: "queued", answer: { submissionId: "original", acceptedAtMs: 2, answers },
      } : question;
      const { runtime, client } = await fixture(original);
      let fail: ((error: Error) => void) | undefined;
      client.read = () => new Promise((_, reject) => { fail = reject; });
      const invoke = () => operation === "cancel"
        ? runtime.cancelAsyncQuestion({ questionId: original.questionId, expectedRevision: original.revision })
        : runtime.answerAsyncQuestion({ questionId: original.questionId, expectedRevision: original.revision,
          submissionId: "original", answers });
      client.emit({ method: "asyncQuestion/changed", params: {
        threadId: question.threadId, question: invalid.record,
      } });
      try {
        const duringRead = runtime.getAsyncQuestionSnapshot();
        await expect(invoke()).rejects.toThrow("Refresh its status");
        expect(duringRead).toMatchObject({ loading: true, questions: [original],
          error: expect.stringContaining("Refresh its status"), mutatingQuestionIds: [] });
        expect(client.calls).toEqual(["asyncQuestion/list"]);
      } finally {
        fail?.(new Error("Original list unavailable"));
        await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
      }
      // A failed read keeps the retained card closed; explicit recovery permits
      // one user action and never replays the blocked mutation automatically.
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original], error: "Original list unavailable" });
      await expect(invoke()).rejects.toThrow("Refresh its status");
      client.read = undefined;
      await runtime.refreshAsyncQuestions();
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original], error: undefined });
      expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
      await invoke();
      expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list",
        operation === "cancel" ? "asyncQuestion/cancel" : "asyncQuestion/answer"]);
    },
  );
}

test("malformed updates routed to a different task do not block the original card or start reads", async () => {
  const { runtime, client } = await fixture();
  const listener = vi.fn();
  runtime.subscribe(listener);
  client.emit({ method: "asyncQuestion/changed", params: {
    threadId: "another-thread", question: { ...question, sourceTurnId: undefined },
  } });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(client.calls).toEqual([]);
  expect(listener).not.toHaveBeenCalled();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], loading: false, error: undefined });
});

test.each([
  { questionId: undefined }, { questionId: " \u0085" }, { questionId: "question\ud800" },
  { questionId: "题".repeat(86) },
])("an uncorrelatable live update leaves the original card actionable (%j)", async fields => {
  const { runtime, client } = await fixture();
  const listener = vi.fn();
  runtime.subscribe(listener);
  client.emit({ method: "asyncQuestion/changed", params: {
    threadId: question.threadId, question: { ...question, ...fields },
  } });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question], loading: false, error: undefined,
  });
  expect(listener).not.toHaveBeenCalled();
  expect(client.calls).toEqual([]);
});

test.each([
  { readFails: false, interleaved: false }, { readFails: true, interleaved: false },
  { readFails: false, interleaved: true }, { readFails: true, interleaved: true },
])("malformed replays cannot starve original-task readback (read fails = $readFails, interleaved = $interleaved)", async ({ readFails, interleaved }) => {
  const { runtime, client } = await fixture();
  const reads: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
  client.read = () => new Promise((resolve, reject) => reads.push({ resolve, reject }));
  const refreshing = runtime.refreshAsyncQuestions();
  const updates = interleaved ? invalidUpdates : invalidUpdates.slice(0, 1);
  const replay = () => updates.forEach(update => client.emit({ method: "asyncQuestion/changed",
    params: { threadId: question.threadId, question: structuredClone(update.record) } }));
  for (let index = 0; index < 20; index++) replay();
  expect(runtime.canMutateAsyncQuestions()).toBe(false);
  expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([question]);
  reads[0].resolve({ threadId: question.threadId, questions: [question] });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(reads).toHaveLength(2);
  for (let index = 0; index < 20; index++) replay();
  if (readFails) reads[1].reject(new Error("Original list unavailable"));
  else reads[1].resolve({ threadId: question.threadId, questions: [question] });
  await new Promise<void>(resolve => setImmediate(resolve));
  // Settle unexpected trailing work before asserting on the unfixed source.
  for (const read of reads.slice(2)) read.resolve({ threadId: question.threadId, questions: [question] });
  await refreshing;
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question],
    error: readFails ? "Original list unavailable" : undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(!readFails);
  // A later recovery window must observe the same malformed update again.
  client.read = undefined;
  replay();
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
  expect(runtime.getAsyncQuestionSnapshot().error).toBeUndefined();
  expect(client.calls.every(method => method === "asyncQuestion/list")).toBe(true);
});

test("a distinct malformed update still supersedes a trailing read", async () => {
  const { runtime, client } = await fixture();
  const reads: ((value: unknown) => void)[] = [];
  client.read = () => new Promise(resolve => reads.push(resolve));
  const notify = (index: number) => client.emit({ method: "asyncQuestion/changed",
    params: { threadId: question.threadId, question: structuredClone(invalidUpdates[index].record) } });
  const refreshing = runtime.refreshAsyncQuestions();
  notify(0);
  reads[0]({ threadId: question.threadId, questions: [question] });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(reads).toHaveLength(2);
  notify(0);
  for (let index = 0; index < 20; index++) notify(1);
  reads[1]({ threadId: question.threadId, questions: [question] });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(reads).toHaveLength(3);
  for (let index = 0; index < 20; index++) notify(1);
  reads[2]({ threadId: question.threadId, questions: [question] });
  await new Promise<void>(resolve => setImmediate(resolve));
  for (const finish of reads.slice(3)) finish({ threadId: question.threadId, questions: [question] });
  await refreshing;
  expect(client.calls).toEqual(Array(3).fill("asyncQuestion/list"));
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question], error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
});

test("malformed replay recovery works without Hermes TextEncoder", async () => {
  const { runtime, client } = await fixture();
  let finish!: (value: unknown) => void;
  client.read = () => new Promise(resolve => { finish = resolve; });
  const refreshing = runtime.refreshAsyncQuestions();
  vi.stubGlobal("TextEncoder", undefined);
  try {
    const update = { method: "asyncQuestion/changed", params: {
      threadId: question.threadId, question: { ...question, sourceTurnId: undefined, deliveryError: "问题😀" },
    } };
    for (let index = 0; index < 20; index++) client.emit(structuredClone(update));
  } finally {
    vi.unstubAllGlobals();
    finish({ threadId: question.threadId, questions: [question] });
    await new Promise<void>(resolve => setImmediate(resolve));
    finish({ threadId: question.threadId, questions: [question] });
    await refreshing;
  }
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question], error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
});
