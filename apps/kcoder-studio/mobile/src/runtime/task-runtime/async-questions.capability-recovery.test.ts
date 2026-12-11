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

class QuestionClient extends FakeClient {
  calls: string[] = [];
  constructor(readonly supported: boolean, public questions: AsyncQuestionRecord[]) { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean {
    return this.supported && capability === "asyncUserQuestionsV1";
  }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === "asyncQuestion/list") return { threadId: question.threadId, questions: this.questions } as T;
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

test.each(["omitted", "rebound"] as const)(
  "a capability downgrade cannot erase the original question fence before a %s recovery list",
  async recovery => {
    const original: AsyncQuestionRecord = recovery === "omitted" ? {
      ...question, revision: 2, status: "queued",
      answer: { submissionId: "saved", acceptedAtMs: 2, answers: { item: { text: "Exact saved answer" } } },
    } : question;
    let client = new QuestionClient(true, [original]);
    taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    await runtime.refreshAsyncQuestions();

    client = new QuestionClient(false, []);
    await runtime.reconnectNow();
    await runtime.refreshAsyncQuestions();
    expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({
      supported: false, loading: false, questions: [original],
    });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    expect(client.calls.some(method => method.startsWith("asyncQuestion/"))).toBe(false);

    client = new QuestionClient(true, recovery === "omitted" ? [] : [{
      ...original, revision: 2, sourceTurnId: "another-source", toolCallId: "another-tool",
    }]);
    await runtime.reconnectNow();
    await runtime.refreshAsyncQuestions();
    expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({
      supported: true, loading: false, questions: [original], error: expect.any(String),
    });
    expect.soft(runtime.canMutateAsyncQuestions()).toBe(false);
    await expect(runtime.answerAsyncQuestion({ questionId: question.questionId,
      expectedRevision: original.revision, submissionId: "retained-draft", answers: { item: { text: "Original answer" } },
    })).rejects.toThrow("Refresh its status");

    client.questions = [original];
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
    expect(client.calls.some(method => method === "asyncQuestion/answer" || method === "asyncQuestion/cancel")).toBe(false);
  },
);
