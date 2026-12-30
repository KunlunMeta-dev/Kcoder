import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1", sourceTurnId: "source",
  toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
  questions: [{ id: "item", header: "Mode", question: "Continue?", multiSelect: false,
    options: [{ id: "yes", label: "Yes", description: "" }] }],
};
class QuestionClient extends FakeClient {
  records: AsyncQuestionRecord[] = [];
  calls: string[] = [];
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    return method === "asyncQuestion/list"
      ? { threadId: question.threadId, questions: this.records } as T
      : super.request<T>(method, params);
  }
}
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

const cases = ["header", "question", "label", "answer"].flatMap(field =>
  ([[" \u0085\t", false], ["\ufeff", true], [" \u0085Original\u0085 ", true]] as const)
    .map(([text, valid]) => ({ field, text, valid })));

test.each(cases)("Mobile reads $field = $text with State whitespace semantics", async ({ field, text, valid }) => {
  const client = new QuestionClient();
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const record = structuredClone(question);
  if (field === "answer") {
    record.revision = 2;
    record.status = "queued";
    record.answer = { submissionId: "submission", acceptedAtMs: 2,
      answers: { item: { selectedOptionIds: [], text } } };
  } else if (field === "label") record.questions[0].options[0].label = text;
  else if (field === "header") record.questions[0].header = text;
  else record.questions[0].question = text;
  client.records = [record];
  client.calls = [];
  await runtime.refreshAsyncQuestions();
  const snapshot = runtime.getAsyncQuestionSnapshot();
  expect(snapshot.error).toBe(valid ? undefined : "The server returned an invalid async question list.");
  expect(snapshot.questions).toEqual(valid ? [record] : []);
  expect(runtime.canMutateAsyncQuestions()).toBe(valid);
  expect(client.calls).toEqual(["asyncQuestion/list"]);
  if (!valid) {
    // A rejected source must not claim the question identity or poison repair.
    client.records = [question];
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
    expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
  }
});
