import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { appServerId, FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: " Mode ", question: "Which mode?",
    options: [], multiSelect: false }],
};


class QuestionClient extends FakeClient {
  calls: string[] = [];
  records: AsyncQuestionRecord[] = [];
  read = async (): Promise<unknown> => ({ threadId: question.threadId, questions: this.records });
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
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

const invalidRecords: Array<[string, AsyncQuestionRecord]> = [
  ["UTF-8 source identity", { ...question, sourceTurnId: "界".repeat(86) }],
  ["UTF-8 header", { ...question, questions: [{ ...question.questions[0], header: "界".repeat(86) }] }],
  ["prompt", { ...question, questions: [{ ...question.questions[0], question: "x".repeat(16385) }] }],
  ["description", { ...question, questions: [{ ...question.questions[0], options: [
    { id: "option", label: "Choice", description: "界".repeat(683) },
  ] }] }],
  ["escaped request", { ...question, questions: [{ ...question.questions[0], question: "\u0001".repeat(12000) }] }],
  ["escaped delivery error", { ...question, deliveryError: "\u0001".repeat(342) }],
];

test.each(invalidRecords)("a cold list with oversized %s cannot poison original-question recovery", async (_name, invalid) => {
  const { runtime, client } = await fixture([invalid]);
  expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [], loading: false,
    error: "The server returned an invalid async question list." });
  expect.soft(runtime.canMutateAsyncQuestions()).toBe(false);
  client.records = [question];
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], loading: false, error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list"]);
});

test("an oversized source update leaves the same sequence available for a corrected original notification", async () => {
  const { runtime, client } = await fixture();
  client.read = async () => { throw new Error("Original task temporarily unavailable"); };
  const params = { serverId: appServerId, sequence: 42, threadId: question.threadId };
  client.emit({ method: "asyncQuestion/changed", params: { ...params, question: invalidRecords[0][1] } });
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
  expect.soft(runtime.getAsyncQuestionSnapshot().questions).toEqual([]);
  client.read = async () => ({ threadId: question.threadId, questions: [question] });
  client.emit({ method: "asyncQuestion/changed", params: { ...params, question } });
  await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({
    questions: [question], loading: false, error: undefined,
  }));
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
});
