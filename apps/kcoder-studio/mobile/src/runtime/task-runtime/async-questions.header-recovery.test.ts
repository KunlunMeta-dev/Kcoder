import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { appServerId, FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: " Mode ", question: "Which mode?",
    options: [], multiSelect: false }],
};
const withHeader = (header: string): AsyncQuestionRecord => ({
  ...question, questions: [{ ...question.questions[0], header }],
});

class QuestionClient extends FakeClient {
  calls: string[] = [];
  records: AsyncQuestionRecord[] = [];
  read = async (): Promise<unknown> => ({ threadId: question.threadId, questions: this.records });
  mutate?: () => Promise<unknown>;
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (this.mutate && ["asyncQuestion/answer", "asyncQuestion/cancel"].includes(method))
      return await this.mutate() as T;
    return method === "asyncQuestion/list" ? await this.read() as T : super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

async function fixture(records: AsyncQuestionRecord[] = []) {
  const client = new QuestionClient();
  client.records = records;
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await runtime.refreshAsyncQuestions();
  client.calls = [];
  return { runtime, client };
}

test.each(["", " \t\n "])("an initial list with invalid header %j cannot establish the original prompt", async header => {
  const { runtime, client } = await fixture([withHeader(header)]);
  expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [], loading: false,
    error: "The server returned an invalid async question list." });
  expect.soft(runtime.canMutateAsyncQuestions()).toBe(false);
  client.records = [question];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], loading: false, error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list"]);
});

for (const mode of ["live", "buffered"] as const) {
  test.each(["", " \t\n "])(`${mode}: an invalid header %j cannot consume a corrected notification's replay identity`, async header => {
    const { runtime, client } = await fixture();
    client.read = async () => { throw new Error("Original task temporarily unavailable"); };
    const params = { serverId: appServerId, sequence: 42, threadId: question.threadId };
    const invalid = { method: "asyncQuestion/changed", params: { ...params, question: withHeader(header) } };
    if (mode === "buffered") {
      runtime.unsubscribeRpc?.();
      runtime.unsubscribeRpc = null;
      const buffered = bufferNotifications(client as never);
      client.emit(invalid);
      runtime.attachBufferedClient(client as never, buffered);
    } else client.emit(invalid);
    await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
    expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [],
      error: "Original task temporarily unavailable" });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);

    let finish: ((value: unknown) => void) | undefined;
    client.read = () => new Promise(resolve => { finish = resolve; });
    const corrected = { method: "asyncQuestion/changed", params: { ...params, question } };
    client.emit(corrected);
    try {
      // A rejected copy must leave the same sequence available for recovery,
      // including when the original question has never been seen before.
      expect.soft(runtime.getAsyncQuestionSnapshot().questions).toEqual([question]);
      client.emit(corrected);
      expect.soft(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
    } finally {
      finish?.({ threadId: question.threadId, questions: [question] });
      await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
    }
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
  });
}

test("a usable header preserves its exact whitespace and prompt identity", async () => {
  const { runtime, client } = await fixture([question]);
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list"]);
});

test.each(["answer", "cancel"] as const)("an empty-header %s receipt cannot match an original header equal to its item ID", async operation => {
  const original = withHeader("item");
  const { runtime, client } = await fixture([original]);
  const answers = { item: { text: "Keep my draft" } };
  const settled: AsyncQuestionRecord = { ...original, revision: 2,
    status: operation === "answer" ? "answer_saved" : "cancelled",
    ...(operation === "answer" ? { answer: { submissionId: "this-device", acceptedAtMs: 2, answers } } : {}),
  };
  client.mutate = async () => ({ threadId: question.threadId,
    question: { ...settled, questions: withHeader("").questions },
    ...(operation === "answer" ? { accepted: true, duplicate: false } : {}),
  });
  client.read = async () => { throw new Error("Original task temporarily unavailable"); };
  const mutation = operation === "answer"
    ? runtime.answerAsyncQuestion({ questionId: original.questionId, expectedRevision: 1,
      submissionId: "this-device", answers })
    : runtime.cancelAsyncQuestion({ questionId: original.questionId, expectedRevision: 1 });
  await expect(mutation).rejects.toThrow(/invalid.*receipt/i);
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original], mutatingQuestionIds: [],
    error: "Original task temporarily unavailable" });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);
  client.read = async () => ({ threadId: original.threadId, questions: [settled] });
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [settled], error: undefined });
  expect(client.calls).toEqual([`asyncQuestion/${operation}`, "asyncQuestion/list", "asyncQuestion/list"]);
});
