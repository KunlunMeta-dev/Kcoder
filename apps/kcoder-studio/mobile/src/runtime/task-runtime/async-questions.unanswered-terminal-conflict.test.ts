import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1, status: "pending",
  questions: [{ id: "item", header: "Note", question: "Any details?", multiSelect: false, options: [] }],
};
const answers = { item: { text: "My original answer" } };
const saved: AsyncQuestionRecord = { ...question, revision: 2, status: "queued",
  answer: { submissionId: "submission", acceptedAtMs: 2, answers } };

class QuestionClient extends FakeClient {
  record = question;
  mutations = 0;
  complete?: (receipt: unknown) => void;
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    if (method === "asyncQuestion/list") return { threadId: question.threadId, questions: [this.record] } as T;
    if (method === "asyncQuestion/answer") {
      this.mutations++;
      return new Promise<T>(resolve => { this.complete = receipt => resolve(receipt as T); });
    }
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

async function fixture() {
  const client = new QuestionClient();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await runtime.refreshAsyncQuestions();
  return { runtime, client };
}

for (const status of ["cancelled", "stale"] as const) {
  test(`an older successful answer cannot confirm an unanswered ${status} card`, async () => {
    const { runtime, client } = await fixture();
    const outcome = runtime.answerAsyncQuestion({ questionId: question.questionId,
      expectedRevision: 1, submissionId: "submission", answers })
      .then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    const terminal = { ...question, revision: 3, status };
    client.record = terminal;
    await runtime.refreshAsyncQuestions();
    client.complete!({ threadId: question.threadId, accepted: true, duplicate: false, question: saved });
    expect((await outcome).error?.message).toMatch(/conflicting.*receipt/);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [terminal], mutatingQuestionIds: [] });
    expect(client.mutations).toBe(1);
  });

  for (const transport of ["list", "notification"] as const) {
    test(`an older ${transport} cannot add an answer to an unanswered ${status} card`, async () => {
      const { runtime, client } = await fixture();
      const terminal = { ...question, revision: 3, status };
      client.record = terminal;
      await runtime.refreshAsyncQuestions();
      client.record = saved;
      if (transport === "notification") client.emit({ method: "asyncQuestion/changed",
        params: { threadId: question.threadId, question: saved } });
      await runtime.refreshAsyncQuestions();
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [terminal], error: expect.any(String) });
      client.record = terminal;
      await runtime.refreshAsyncQuestions();
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [terminal], error: undefined });
      expect(client.mutations).toBe(0);
    });
  }

  test(`an older unanswered ${status} snapshot conflicts with a saved winner`, async () => {
    const { runtime, client } = await fixture();
    const winner: AsyncQuestionRecord = { ...saved, revision: 3, status: "delivery_unknown", deliveryError: "Unconfirmed delivery" };
    client.record = winner;
    await runtime.refreshAsyncQuestions();
    client.record = { ...question, revision: 2, status };
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [winner], error: expect.any(String) });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    // A terminal snapshot may legitimately retain a previously saved answer.
    const reconciled: AsyncQuestionRecord = { ...saved, revision: 4, status: "context_applied" };
    client.record = reconciled;
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [reconciled], error: undefined });
    expect(client.mutations).toBe(0);
  });
}
