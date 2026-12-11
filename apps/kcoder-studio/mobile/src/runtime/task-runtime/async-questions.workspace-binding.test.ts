import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import type { GatewayProfile, KCoderServer } from "@/gateway/types";
import { profileAuthorizationScopeKey } from "@/state/profile-coordinator";
import { interactionServerIdentity } from "@/gateway/target-identity";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [] }],
};
const answers = { item: { text: "Original workspace answer" } };

class QuestionClient extends FakeClient {
  calls: string[] = [];
  hold?: string;
  complete?: (value: unknown) => void;
  constructor() { super([]); }
  override matchesRuntimeOwner(candidateProfile?: GatewayProfile, candidateServer?: KCoderServer, cwd?: string): boolean {
    return candidateProfile !== undefined && candidateServer !== undefined &&
      profileAuthorizationScopeKey(candidateProfile) === profileAuthorizationScopeKey(profile) &&
      interactionServerIdentity(candidateServer) === interactionServerIdentity(server) && cwd === "/workspace";
  }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === this.hold) return new Promise<T>(resolve => { this.complete = value => resolve(value as T); });
    if (method === "asyncQuestion/list") return { threadId: question.threadId, questions: [question] } as T;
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
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  await runtime.refreshAsyncQuestions();
  client.calls.length = 0;
  return { runtime, client };
}

function mutate(runtime: TaskRuntime, operation: "answer" | "cancel") {
  const input = { questionId: question.questionId, expectedRevision: 1 };
  return operation === "answer"
    ? runtime.answerAsyncQuestion({ ...input, submissionId: "submission", answers })
    : runtime.cancelAsyncQuestion(input);
}

for (const locator of ["snapshot", "reconnect context"] as const) {
  test.each(["list", "answer", "cancel"] as const)(
    `%s discards its old workspace receipt after the ${locator} changes in place`, async operation => {
      const { runtime, client } = await fixture();
      client.hold = `asyncQuestion/${operation}`;
      const pending = operation === "list" ? runtime.refreshAsyncQuestions() : mutate(runtime, operation);
      const outcome = pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
      expect(client.calls).toEqual([`asyncQuestion/${operation}`]);
      if (locator === "snapshot") runtime.patch({ cwd: "/replacement" });
      else runtime.reconnectContext!.threadCwd = "/replacement";
      const settled: AsyncQuestionRecord = { ...question, revision: 2, status: operation === "answer" ? "queued" : "cancelled",
        ...(operation === "answer" ? { answer: { submissionId: "submission", acceptedAtMs: 2, answers } } : {}) };
      client.complete!(operation === "list" ? { threadId: question.threadId, questions: [settled] }
        : { threadId: question.threadId, question: settled,
          ...(operation === "answer" ? { accepted: true, duplicate: false } : {}) });
      const result = await outcome;
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], loading: false, mutatingQuestionIds: [] });
      expect(runtime.canMutateAsyncQuestions()).toBe(false);
      if (operation !== "list") expect(result.error?.message).toContain("task owner changed");
      expect(client.calls).toEqual([`asyncQuestion/${operation}`]);
    },
  );
}

test("a workspace address split blocks new operations and old-client notifications", async () => {
  const { runtime, client } = await fixture();
  runtime.patch({ cwd: "/replacement" });
  await runtime.refreshAsyncQuestions();
  for (const operation of ["answer", "cancel"] as const)
    await expect(mutate(runtime, operation)).rejects.toThrow("no longer current");
  client.emit({ method: "asyncQuestion/changed", params: { threadId: question.threadId,
    question: { ...question, revision: 2, status: "cancelled" } } });
  expect(client.calls).toEqual([]);
  expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([question]);
  expect(runtime.canMutateAsyncQuestions()).toBe(false);
});

test("an equivalent workspace spelling keeps the original confirmed question owner", async () => {
  const { runtime, client } = await fixture();
  runtime.patch({ cwd: "/workspace/" });
  await runtime.refreshAsyncQuestions();
  expect(client.calls).toEqual(["asyncQuestion/list"]);
  expect(runtime.canMutateAsyncQuestions()).toBe(true);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], error: undefined });
});
