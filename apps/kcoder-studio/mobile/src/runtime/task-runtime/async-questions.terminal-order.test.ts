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

function deliverySnapshot(status: AsyncQuestionRecord["status"]): AsyncQuestionRecord {
  return { ...saved, revision: status === "queued" ? 2 : 3, status,
    ...(status === "delivery_failed" || status === "delivery_unknown"
      ? { deliveryError: "Original delivery diagnostic" } : {}) };
}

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

for (const status of ["context_applied", "cancelled", "stale", "delivery_failed"] as const) {
  test(`a late ${status} receipt cannot replace a newer confirmed delivery outcome`, async () => {
    const { runtime, client } = await fixture();
    const outcome = runtime.answerAsyncQuestion({ questionId: question.questionId,
      expectedRevision: 1, submissionId: "submission", answers })
      .then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    client.record = { ...saved, revision: 4, status: "context_applied" };
    await runtime.refreshAsyncQuestions();
    client.complete!({ threadId: question.threadId, accepted: true, duplicate: true,
      question: deliverySnapshot(status) });
    expect((await outcome).error?.message).toMatch(/conflicting.*receipt/);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [client.record], mutatingQuestionIds: [] });
    expect(client.mutations).toBe(1);
  });

  for (const transport of ["list", "notification"] as const) {
    test(`an older ${status} ${transport} cannot silently replace a newer confirmed delivery outcome`, async () => {
      const { runtime, client } = await fixture();
      const latest: AsyncQuestionRecord = { ...saved, revision: 4, status: "context_applied" };
      client.record = latest;
      await runtime.refreshAsyncQuestions();
      client.record = deliverySnapshot(status);
      if (transport === "notification") client.emit({ method: "asyncQuestion/changed",
        params: { threadId: question.threadId, question: client.record } });
      await runtime.refreshAsyncQuestions();
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [latest], error: expect.any(String) });
      expect(runtime.canMutateAsyncQuestions()).toBe(false);
      client.record = latest;
      await runtime.refreshAsyncQuestions();
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [latest], error: undefined });
      expect(runtime.canMutateAsyncQuestions()).toBe(true);
      expect(client.mutations).toBe(0);
    });
  }
}

for (const transport of ["list", "notification"] as const) {
  test(`an impossible queued revision from ${transport} cannot replace the saved answer or dispatch a retry`, async () => {
    const { runtime, client } = await fixture();
    client.record = saved;
    await runtime.refreshAsyncQuestions();
    client.record = { ...saved, revision: 4 };
    if (transport === "notification") client.emit({ method: "asyncQuestion/changed",
      params: { threadId: question.threadId, question: client.record } });
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved], error: expect.any(String) });
    await expect(runtime.answerAsyncQuestion({ questionId: question.questionId,
      expectedRevision: 2, submissionId: "submission", answers })).rejects.toThrow(/no longer current/);
    expect(client.mutations).toBe(0);
    client.record = saved;
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
  });
}

test.each([
  ["delivery_unknown", "context_applied"],
  ["queued", "context_applied"],
] as const)("a late %s snapshot remains compatible with newer %s", async (older, newer) => {
  const { runtime, client } = await fixture();
  const latest = { ...saved, revision: 4, status: newer };
  client.record = latest;
  await runtime.refreshAsyncQuestions();
  client.record = deliverySnapshot(older);
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [latest], error: undefined });
  expect(client.mutations).toBe(0);
});

test.each(["context_applied", "cancelled", "stale", "delivery_failed"] as const)(
  "another %s revision cannot replace the confirmed terminal state",
  async status => {
    const { runtime, client } = await fixture();
    const confirmed = deliverySnapshot(status);
    client.record = confirmed;
    await runtime.refreshAsyncQuestions();
    client.record = { ...confirmed, revision: 4 };
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [confirmed], error: expect.any(String) });
    expect(runtime.canMutateAsyncQuestions()).toBe(false);
    client.record = confirmed;
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [confirmed], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
    expect(client.mutations).toBe(0);
  },
);

test.each([false, true])("a skipped unknown-delivery revision requires readback (applied first=%s)", async appliedFirst => {
  const { runtime, client } = await fixture();
  const unknown = deliverySnapshot("delivery_unknown");
  const applied: AsyncQuestionRecord = { ...saved, revision: 5, status: "context_applied" };
  const [first, conflicting] = appliedFirst ? [applied, unknown] : [unknown, applied];
  client.record = first;
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [first], error: undefined });

  client.record = conflicting;
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [first], error: expect.any(String) });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);

  client.record = appliedFirst ? first : { ...applied, revision: 4 };
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [client.record], error: undefined });
  expect(client.mutations).toBe(0);
});

test("a newer answer_saved snapshot cannot roll back a queued answer", async () => {
  const { runtime, client } = await fixture();
  client.record = saved;
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved], error: undefined });

  client.record = { ...saved, revision: 3, status: "answer_saved" };
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved], error: expect.any(String) });
  expect(runtime.canMutateAsyncQuestions()).toBe(false);

  client.record = saved;
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [saved], error: undefined });
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(client.mutations).toBe(0);
});
