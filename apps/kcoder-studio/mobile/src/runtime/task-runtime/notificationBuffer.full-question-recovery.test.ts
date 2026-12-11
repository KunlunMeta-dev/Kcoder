import { afterEach, expect, test, vi } from "vitest";
import type { RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [] }],
};
const changed = (record: unknown): RpcMessage => ({
  method: "asyncQuestion/changed", params: { threadId: question.threadId, question: record },
});
const invalidRecords = [
  { ...question, requestId: undefined },
  { ...question, questions: [{ ...question.questions[0], header: " " }] },
  { ...question, status: "queued" },
  { ...question, status: "queued", answer: { submissionId: "saved", acceptedAtMs: 2,
    answers: { foreignItem: { text: "Wrong question" } } } },
];

class QuestionClient extends FakeClient {
  constructor(events: RpcMessage[] = []) { super([], events); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params = {}): Promise<T> {
    if (method === "asyncQuestion/list") return { threadId: question.threadId, questions: [question] } as T;
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

test.each(["resume", "reconnect"].flatMap(mode =>
  ["invalid full snapshots", "legacy hints"].map(kind => ({ mode, kind }))))(
  "$mode reads the original question after a burst of $kind", async ({ mode, kind }) => {
  const burst = Array.from({ length: 513 }, (_, index) => changed({
    ...(kind === "legacy hints"
      ? { threadId: question.threadId, questionId: question.questionId }
      : invalidRecords[index % invalidRecords.length]),
    revision: index + 1,
  }));
  burst.push(changed(question));
  let client = new QuestionClient(mode === "resume" ? burst : []);
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    client = new QuestionClient(burst);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: question.threadId });
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question] });
  expect(client.closed).toBe(false);
});

test("invalid full snapshots retain one error without displacing progress, legacy hints or live errors", () => {
  const client = new QuestionClient();
  const buffered = bufferNotifications(client as never);
  const progress: RpcMessage[] = Array.from({ length: 509 }, (_, index) => ({
    method: "item/delta", params: { text: String(index) },
  }));
  progress.forEach(message => client.emit(message));
  invalidRecords.forEach(record => client.emit(changed(record)));
  const legacy = changed({ threadId: question.threadId, questionId: "question", revision: 1 });
  client.emit(legacy);
  const updatedHint = changed({ threadId: question.threadId, questionId: question.questionId, revision: 2 });
  client.emit(updatedHint);
  client.emit(changed(question));
  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([
    ...progress, changed(invalidRecords[0]), updatedHint, changed(question),
  ]);
  // Once active, invalid updates must still reach the runtime's error/readback path.
  const invalid = changed(invalidRecords[0]);
  client.emit(invalid);
  expect(receive).toHaveBeenLastCalledWith(invalid);
  stop();
});
