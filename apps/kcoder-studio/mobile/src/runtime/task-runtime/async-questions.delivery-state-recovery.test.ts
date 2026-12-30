import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { appServerId, FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const original: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    options: [], multiSelect: false }],
};
const settled: AsyncQuestionRecord = { ...original, revision: 2, status: "cancelled" };

class QuestionClient extends FakeClient {
  calls: string[] = [];
  read = async (): Promise<unknown> => ({ threadId: original.threadId, questions: [original] });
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

test("an inflated delivery revision cannot hide the original answer's reconciliation", async () => {
  const client = new QuestionClient();
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const unknown: AsyncQuestionRecord = { ...original, revision: 3, status: "delivery_unknown",
    deliveryError: "Delivery outcome unknown", answer: { submissionId: "winner", acceptedAtMs: 2,
      answers: { item: { selectedOptionIds: [], text: "Saved answer" } } } };
  const applied: AsyncQuestionRecord = { ...original, revision: 4, status: "context_applied", answer: unknown.answer };
  const list = (question: AsyncQuestionRecord) => ({ threadId: original.threadId, questions: [question] });
  client.read = async () => list(unknown);
  await runtime.refreshAsyncQuestions();
  client.calls = [];

  client.read = async () => list({ ...unknown, revision: 5 });
  await runtime.refreshAsyncQuestions();
  expect.soft(runtime.getAsyncQuestionSnapshot().questions).toEqual([unknown]);
  expect.soft(runtime.canMutateAsyncQuestions()).toBe(false);
  client.read = async () => list(applied);
  await runtime.refreshAsyncQuestions();
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [applied], error: undefined });
  expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
});

for (const mode of ["live", "buffered"] as const) {
  test.each(["unexpected pending error", "unexpected cancellation error", "missing failure diagnostic",
    "null unknown-delivery diagnostic"])(
    `${mode}: a %s update cannot consume a corrected recovery replay after readback fails`, async kind => {
      const client = new QuestionClient();
      taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      await runtime.refreshAsyncQuestions();
      client.calls = [];
      client.read = async () => { throw new Error("Original task temporarily unavailable"); };
      const params = { serverId: appServerId, sequence: 42, threadId: original.threadId };
      const unconfirmed = kind === "missing failure diagnostic" || kind === "null unknown-delivery diagnostic";
      const corrected: AsyncQuestionRecord = unconfirmed ? {
        ...original, revision: 3, status: kind === "missing failure diagnostic" ? "delivery_failed" : "delivery_unknown",
        deliveryError: "Original delivery diagnostic", answer: { submissionId: "winner", acceptedAtMs: 2,
          answers: { item: { selectedOptionIds: [], text: "Saved answer" } } },
      } : settled;
      const invalid = { method: "asyncQuestion/changed", params: { ...params,
        question: unconfirmed ? { ...corrected, deliveryError: kind === "missing failure diagnostic" ? undefined : null }
          : { ...settled, status: kind === "unexpected pending error" ? "pending" : "cancelled",
            deliveryError: "Old delivery failure" },
      } };
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.();
        runtime.unsubscribeRpc = null;
        const buffered = bufferNotifications(client as never);
        client.emit(invalid);
        runtime.attachBufferedClient(client as never, buffered);
      } else client.emit(invalid);
      await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original],
        error: "Original task temporarily unavailable" });
      expect(runtime.canMutateAsyncQuestions()).toBe(false);

      let finish!: (value: unknown) => void;
      client.read = () => new Promise(resolve => { finish = resolve; });
      const valid = { method: "asyncQuestion/changed", params: { ...params, question: corrected } };
      client.emit(valid);
      // The corrected event must be projected immediately, before its list read
      // settles. A failed earlier copy cannot permanently claim this sequence.
      expect.soft(runtime.getAsyncQuestionSnapshot().questions).toEqual([corrected]);
      expect.soft(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
      client.emit(valid);
      expect.soft(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
      finish?.({ threadId: original.threadId, questions: [corrected] });
      await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [corrected], error: undefined });
      expect(runtime.canMutateAsyncQuestions()).toBe(true);
      client.emit(valid);
      expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
    },
  );
}

test.each([
  ["context_applied", 2, 3],
  ["delivery_failed", 2, 3],
  ["delivery_unknown", 2, 3],
  ["queued", 3, 2],
] as const)(
  "a %s list snapshot rejects revision %i and recovers at revision %i", async (status, invalidRevision, validRevision) => {
    const client = new QuestionClient();
    taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const record: AsyncQuestionRecord = { ...original, revision: invalidRevision, status,
      ...(status === "delivery_failed" || status === "delivery_unknown" ? { deliveryError: "原投递失败\n😀" } : {}),
      answer: { submissionId: "winner", acceptedAtMs: 2,
        answers: { item: { text: "Original answer" } } } };
    await runtime.refreshAsyncQuestions();
    client.calls = [];
    client.read = async () => ({ threadId: original.threadId, questions: [record] });
    await runtime.refreshAsyncQuestions();
    expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original],
      error: "The server returned an invalid async question list." });
    expect.soft(runtime.canMutateAsyncQuestions()).toBe(false);

    client.read = async () => ({ threadId: original.threadId, questions: [{ ...record, revision: validRevision }] });
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, error: undefined,
      questions: [{ ...record, revision: validRevision }] });
    expect(client.calls.every(method => method === "asyncQuestion/list")).toBe(true);
  },
);

test.each(["list", "notification"] as const)(
  "a %s cannot replace a confirmed delivery failure with staleness", async source => {
    const client = new QuestionClient();
    taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const failed: AsyncQuestionRecord = { ...original, revision: 3, status: "delivery_failed",
      deliveryError: "Answer was not admitted", answer: { submissionId: "winner", acceptedAtMs: 2,
        answers: { item: { selectedOptionIds: [], text: "Saved answer" } } } };
    const stale: AsyncQuestionRecord = { ...original, answer: failed.answer, revision: 4, status: "stale" };
    const list = (question: AsyncQuestionRecord) => ({ threadId: original.threadId, questions: [question] });
    client.read = async () => list(failed);
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [failed], error: undefined });
    client.calls = [];

    client.read = async () => list(stale);
    if (source === "notification") {
      client.emit({ method: "asyncQuestion/changed", params: { threadId: original.threadId,
        serverId: appServerId, sequence: 42, question: stale } });
      expect.soft(runtime.getAsyncQuestionSnapshot().questions).toEqual([failed]);
      await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
    } else {
      await runtime.refreshAsyncQuestions();
    }
    expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [failed],
      error: "The server returned an invalid async question list." });
    expect.soft(runtime.canMutateAsyncQuestions()).toBe(false);

    client.read = async () => list(failed);
    await runtime.refreshAsyncQuestions();
    expect.soft(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [failed], error: undefined });
    expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
  },
);
