import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
  questions: [{ id: "item", header: "Mode", question: "Which mode?", multiSelect: false, options: [] }],
};
const peer = { ...question, questionId: "peer-question", requestId: "peer-request", toolCallId: "peer-tool", createdAtMs: 2 };
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});
class QuestionClient extends FakeClient {
  calls: string[] = [];
  questions: AsyncQuestionRecord[] = [];
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === "asyncQuestion/list") {
      expect(params.includeTerminal).toBe(true);
      return { threadId: question.threadId, questions: this.questions } as T;
    }
    return super.request<T>(method, params);
  }
}
async function fixture(questions: AsyncQuestionRecord[]) {
  const client = new QuestionClient();
  client.questions = questions;
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await runtime.refreshAsyncQuestions();
  client.calls = [];
  return { runtime, client };
}
for (const status of ["pending", "queued", "context_applied"] as const) {
  test.each(["empty", "partial"])(`${status}: a %s full list cannot forget a confirmed original question`, async shape => {
    const original: AsyncQuestionRecord = { ...question, status,
      ...(status === "pending" ? {} : { revision: status === "queued" ? 2 : 3,
        answer: { submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "Exact saved answer" } } } }),
    };
    const { runtime, client } = await fixture([original, peer]);
    client.questions = shape === "empty" ? [] : [peer];
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false,
      questions: [original, peer], error: expect.any(String), mutatingQuestionIds: [] });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    client.questions = [original, peer];
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [original, peer], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
    expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
  });
}
test("an initially empty full list can discover the first question", async () => {
  const { runtime, client } = await fixture([]);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [], error: undefined });
  client.questions = [question];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
});

test("a full list cannot publish two questions from the same tool call", async () => {
  const { runtime, client } = await fixture([question]);
  client.questions = [question, { ...peer, toolCallId: question.toolCallId }];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    loading: false, questions: [question], error: expect.any(String),
  });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);

  client.questions = [question, peer, {
    ...peer, questionId: "later-question", requestId: "later-request",
    sourceTurnId: "later-turn", toolCallId: question.toolCallId, createdAtMs: 3,
  }];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    loading: false, questions: client.questions, error: undefined,
  });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
});

test("an unconfirmed notification cannot make the original question list permanently incomplete", async () => {
  const { runtime, client } = await fixture([question]);
  client.emit({ method: "asyncQuestion/changed", params: { threadId: question.threadId, question: peer } });
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
  expect(client.calls).toEqual(["asyncQuestion/list"]);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);

  client.questions = [question, peer];
  client.emit({ method: "asyncQuestion/changed", params: { threadId: question.threadId, question: peer } });
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([question, peer]));
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);

  client.questions = [question];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question, peer],
    error: "The server returned an incomplete async question list." });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);
});

test("a notification cannot expose a second card for a bound request ID", async () => {
  const { runtime, client } = await fixture([question]);
  const conflicting = { ...peer, requestId: question.requestId };
  client.emit({ method: "asyncQuestion/changed",
    params: { threadId: question.threadId, question: conflicting } });

  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question], loading: true, error: expect.stringContaining("conflicting async question update"),
  });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);

  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question], loading: false, error: undefined,
  }));
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list"]);
});

test("the original task list replaces a conflicting unconfirmed card", async () => {
  const { runtime, client } = await fixture([question]);
  const unconfirmed = { ...peer, questions: [{ ...peer.questions[0], question: "Wrong prompt" }] };
  client.questions = [question, peer];
  client.emit({ method: "asyncQuestion/changed",
    params: { threadId: question.threadId, question: unconfirmed } });

  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question, unconfirmed], loading: true,
  });
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question, peer], error: undefined,
  });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);

  // Once confirmed, a conflicting subsequent list must fail closed.
  client.questions = [question, unconfirmed];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question, peer], error: expect.any(String),
  });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
});

test.each(["missing", "pending"] as const)(
  "a %s read cannot reopen an unseen question withdrawn on another client",
  async shape => {
    const { runtime, client } = await fixture([question]);
    const withdrawn: AsyncQuestionRecord = { ...peer, revision: 2, status: "cancelled" };
    client.questions = shape === "missing" ? [question] : [question, peer];
    client.emit({ method: "asyncQuestion/changed",
      params: { threadId: question.threadId, question: withdrawn } });

    await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
      questions: [question, withdrawn], error: expect.any(String),
    });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);

    client.questions = [question, withdrawn];
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
      questions: [question, withdrawn], error: undefined,
    });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
    expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
  },
);

test("a higher revision from a different unconfirmed source cannot block original-task readback", async () => {
  const { runtime, client } = await fixture([question]);
  const conflicting: AsyncQuestionRecord = {
    ...peer, sourceTurnId: "different-turn", status: "cancelled", revision: 2,
  };
  client.emit({ method: "asyncQuestion/changed",
    params: { threadId: question.threadId, question: conflicting } });
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question, conflicting], error: expect.any(String),
  });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);

  client.questions = [question, peer];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question, peer], loading: false, error: undefined,
  });
  expect(runtime.canMutateAsyncQuestions(peer.questionId)).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
});
