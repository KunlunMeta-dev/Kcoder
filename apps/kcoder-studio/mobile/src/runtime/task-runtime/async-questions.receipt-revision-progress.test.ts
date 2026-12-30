import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [
    { id: "item", header: "Note", question: "Any details?", multiSelect: false, options: [] },
  ],
};
const answers = { item: { selectedOptionIds: [], text: "Keep my draft" } };
const input = { questionId: question.questionId, expectedRevision: question.revision, submissionId: "original", answers };
const saved = (revision: number, submissionId = input.submissionId): AsyncQuestionRecord => ({
  ...question, revision, status: revision > 2 ? "context_applied" : "queued", answer: { submissionId, acceptedAtMs: 2, answers },
});

class QuestionClient extends FakeClient {
  calls: string[] = [];
  listed: AsyncQuestionRecord = question;
  receipt = { threadId: question.threadId, accepted: true, duplicate: false, question: saved(4) };
  cancelReceipt: AsyncQuestionRecord = { ...question, revision: 4, status: "cancelled" };
  holdRead = false;
  completeRead?: (value: unknown) => void;
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === "asyncQuestion/list") return (this.holdRead
      ? await new Promise<unknown>(resolve => { this.completeRead = resolve; })
      : { threadId: question.threadId, questions: [this.listed] }) as T;
    if (method === "asyncQuestion/answer") return this.receipt as T;
    if (method === "asyncQuestion/cancel") return { threadId: question.threadId, question: this.cancelReceipt } as T;
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

async function fixture(listed = question) {
  const client = new QuestionClient();
  client.listed = listed;
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await runtime.refreshAsyncQuestions();
  client.calls = [];
  return { runtime, client };
}

test.each([0, 1])("a first answer receipt at revision %s cannot confirm the revision-1 submission", async revision => {
  const { runtime, client } = await fixture();
  client.holdRead = true;
  client.receipt.question = saved(revision);
  try {
    await expect(runtime.answerAsyncQuestion(input)).rejects.toThrow(/(?:invalid|conflicting).*receipt/i);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], mutatingQuestionIds: [] });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    expect(client.calls).toEqual(["asyncQuestion/answer", "asyncQuestion/list"]);
  } finally {
    client.holdRead = false;
    client.listed = saved(4);
    const recovery = runtime.refreshAsyncQuestions();
    client.completeRead?.({ threadId: question.threadId, questions: [client.listed] });
    await recovery;
  }
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved(4)], error: undefined, loading: false });
  expect(client.calls.filter(method => method === "asyncQuestion/answer")).toHaveLength(1);
});

test.each([4, 6])("a first answer may advance to revision %s", async revision => {
  const { runtime, client } = await fixture();
  client.receipt.question = saved(revision);
  await expect(runtime.answerAsyncQuestion(input)).resolves.toMatchObject({ accepted: true, duplicate: false });
  expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([saved(revision)]);
});

test.each([
  { ...saved(3), status: "delivery_failed", deliveryError: "Admission rejected" },
  { ...saved(2), status: "answer_saved" },
  saved(3),
  { ...saved(3), status: "delivery_unknown", deliveryError: "Delivery unconfirmed" },
] satisfies AsyncQuestionRecord[])("a $status receipt cannot confirm a newly started turn", async settled => {
  const { runtime, client } = await fixture();
  const contradictoryReceipt = {
    ...client.receipt, question: settled,
    startedTurn: { threadId: question.threadId, id: "answer-turn", status: "running" },
  };
  client.receipt = contradictoryReceipt;
  client.holdRead = true;
  try {
    await expect(runtime.answerAsyncQuestion(input)).rejects.toThrow(/invalid.*receipt/i);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], mutatingQuestionIds: [] });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    expect(client.calls).toEqual(["asyncQuestion/answer", "asyncQuestion/list"]);
  } finally {
    client.holdRead = false;
    client.listed = settled;
    const recovery = runtime.refreshAsyncQuestions();
    client.completeRead?.({ threadId: question.threadId, questions: [settled] });
    await recovery;
  }
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [settled], error: undefined, loading: false });
  expect(client.calls.filter(method => method === "asyncQuestion/answer")).toHaveLength(1);
});

test("a saved answer without a started turn still confirms the submission", async () => {
  const { runtime, client } = await fixture();
  const question: AsyncQuestionRecord = { ...saved(2), status: "answer_saved" };
  client.receipt.question = question;
  await expect(runtime.answerAsyncQuestion(input)).resolves.toMatchObject({ accepted: true, question });
  expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([question]);
  expect(client.calls).toEqual(["asyncQuestion/answer"]);
});

test("an exact saved-answer retry need not advance its revision again", async () => {
  const { runtime, client } = await fixture(saved(2));
  client.receipt = { ...client.receipt, duplicate: true, question: saved(2) };
  await expect(runtime.answerAsyncQuestion({ ...input, expectedRevision: 2 })).resolves.toMatchObject({ accepted: true, duplicate: true });
  expect(client.calls).toEqual(["asyncQuestion/answer"]);
});

test("a losing device receives the saved winner", async () => {
  const { runtime, client } = await fixture();
  client.receipt = { ...client.receipt, accepted: false, question: saved(4, "another-device") };
  await expect(runtime.answerAsyncQuestion(input)).resolves.toMatchObject({ accepted: false,
    question: { answer: { submissionId: "another-device" } } });
});

test("a refused exact submission is reconciled with the original task before settling the card", async () => {
  const { runtime, client } = await fixture();
  client.receipt = { ...client.receipt, accepted: false };
  client.holdRead = true;
  try {
    await expect(runtime.answerAsyncQuestion(input)).rejects.toThrow(/invalid.*receipt/i);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], mutatingQuestionIds: [] });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    expect(client.calls).toEqual(["asyncQuestion/answer", "asyncQuestion/list"]);
  } finally {
    client.holdRead = false;
    client.listed = saved(4);
    const recovery = runtime.refreshAsyncQuestions();
    client.completeRead?.({ threadId: question.threadId, questions: [client.listed] });
    await recovery;
  }
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved(4)], error: undefined, loading: false });
  expect(client.calls.filter(method => method === "asyncQuestion/answer")).toHaveLength(1);
});

test("a reused submission ID with different answer text still receives the saved winner", async () => {
  const { runtime, client } = await fixture();
  const winner = saved(4);
  winner.answer!.answers = { item: { text: " Keep my draft " } };
  client.receipt = { ...client.receipt, accepted: false, question: winner };

  await expect(runtime.answerAsyncQuestion(input)).resolves.toMatchObject({ accepted: false, question: winner });
  expect(runtime.getAsyncQuestionSnapshot().questions).toMatchObject([winner]);
  expect(client.calls).toEqual(["asyncQuestion/answer"]);
});

// A pending revision is already confirmed by a full read. An older/equal
// cancellation cannot certify that this retained card was withdrawn.
test.each([
  { ...question, revision: 0, status: "cancelled" },
  { ...question, revision: 1, status: "cancelled" },
  { ...saved(2), status: "cancelled" },
] satisfies AsyncQuestionRecord[])("withdrawal cannot settle with an impossible revision ($revision)", async receipt => {
  const { runtime, client } = await fixture();
  client.holdRead = true;
  client.cancelReceipt = receipt;
  try {
    await expect(runtime.cancelAsyncQuestion({ questionId: question.questionId, expectedRevision: question.revision }))
      .rejects.toThrow(/(?:invalid|conflicting).*receipt/i);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], mutatingQuestionIds: [] });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    expect(client.calls).toEqual(["asyncQuestion/cancel", "asyncQuestion/list"]);
  } finally {
    client.holdRead = false;
    client.listed = { ...receipt, revision: receipt.answer ? 3 : 2 };
    const recovery = runtime.refreshAsyncQuestions();
    client.completeRead?.({ threadId: question.threadId, questions: [client.listed] });
    await recovery;
  }
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [client.listed], error: undefined, loading: false });
  expect(client.calls.filter(method => method === "asyncQuestion/cancel")).toHaveLength(1);
});

test.each([2, 4])("a cancellation may advance to revision %s, including a peer's already committed withdrawal", async revision => {
  const { runtime, client } = await fixture();
  client.cancelReceipt = { ...question, revision, status: "cancelled" };
  await expect(runtime.cancelAsyncQuestion({ questionId: question.questionId, expectedRevision: question.revision }))
    .resolves.toEqual(client.cancelReceipt);
  expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([client.cancelReceipt]);
  expect(client.calls).toEqual(["asyncQuestion/cancel"]);
});

test.each(["cancelled", "stale"] as const)("an answered revision-2 %s list record cannot replace the original card", async status => {
  const { runtime, client } = await fixture();
  client.listed = { ...saved(2), status };
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question],
    error: expect.stringContaining("invalid async question list") });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);

  client.listed = { ...saved(3), status };
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [client.listed], error: undefined });
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
});
