import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord, RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Note", question: "Continue?",
    multiSelect: false, options: [] }],
};
const changed = (sequence: unknown, index?: number): RpcMessage => ({
  method: "asyncQuestion/changed", params: { threadId: question.threadId,
    question: index === undefined ? question : { ...question,
      questionId: `question-${index}`, requestId: `request-${index}`, toolCallId: `tool-${index}`,
    }, ...(sequence === undefined ? {} : { sequence }) },
});

class RecoveryClient extends FakeClient {
  calls: string[] = [];
  override respond = vi.fn();
  override respondError = vi.fn();
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === "asyncQuestion/list") return { threadId: question.threadId, questions: [question] } as T;
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const sequence of [-1, null, "1", 0.5, Number.MAX_SAFE_INTEGER + 1]) {
  test.each(["resume", "reconnect"])(
    `original-task %s rejects sequence ${JSON.stringify(sequence)} before recovery capacity`, async mode => {
      // Distinct original questions prove rejection happens before replay compaction.
      const events = [...Array.from({ length: 513 }, (_, index) => changed(sequence, index + 1)), changed(42)];
      const original = new RecoveryClient([], mode === "resume" ? events : []);
      let current = original;
      taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      if (mode === "reconnect") {
        current = new RecoveryClient([], events);
        await runtime.reconnectNow();
      }
      await runtime.refreshAsyncQuestions();
      expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: question.threadId });
      expect(runtime.client).toBe(current);
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question] });
      for (const client of new Set([original, current])) {
        expect(client.respond).not.toHaveBeenCalled();
        expect(client.respondError).not.toHaveBeenCalled();
        expect(client.calls.some(method => ["turn/start", "asyncQuestion/answer", "asyncQuestion/cancel"].includes(method))).toBe(false);
      }
    },
  );
}

test("invalid question ordering reaches neither buffered nor live observers, and a corrected replay remains eligible", () => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  const invalid = [-1, null, "42", 0.5, Number.MAX_SAFE_INTEGER + 1].map(sequence => changed(sequence));
  invalid.forEach(frame => client.emit(frame));
  const valid = [undefined, 0, Number.MAX_SAFE_INTEGER].map(sequence => changed(sequence));
  valid.forEach(frame => client.emit(frame));
  const receive = vi.fn(), stop = buffered.activate(receive);
  // Valid transport sequence changes retain the first complete wire snapshot.
  expect(receive.mock.calls.map(([message]) => message)).toEqual([valid[0]]);
  invalid.forEach(frame => client.emit(frame));
  expect(receive).toHaveBeenCalledTimes(1);
  client.emit(changed(42));
  expect(receive).toHaveBeenLastCalledWith(changed(42));
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each([
  { status: "pending", revision: 2 },
  { status: "queued", revision: 1 },
  { status: "delivery_unknown", revision: 2 },
])("impossible legacy question lifecycle $status at revision $revision cannot exhaust recovery", lifecycle => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never, question.threadId);
  for (let index = 0; index < 513; index++) {
    const frame = changed(index, index || undefined);
    const { questions: _questions, ...hint } = frame.params!.question as AsyncQuestionRecord;
    client.emit({ ...frame, params: { ...frame.params, question: { ...hint, ...lifecycle } } });
  }
  const { questions: _questions, ...locator } = question;
  const validHint = { ...changed(0), params: { threadId: question.threadId, sequence: 0,
    question: { ...locator, status: "queued", revision: 2 } } };
  client.emit(validHint);
  expect(buffered.hasOverflowed()).toBe(false);
  const receive = vi.fn();
  const stop = buffered.activate(receive);
  expect(receive.mock.calls).toEqual([[validHint]]);
  stop();
});

test("distinct valid question snapshots still report real recovery overflow", () => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  for (let index = 0; index < 513; index++) client.emit(changed(index, index + 1));
  expect(buffered.hasOverflowed()).toBe(true);
  expect(() => buffered.activate(vi.fn())).toThrow("会话更新超过缓存上限");
  expect(client.listeners.size).toBe(0);
});

test.each([
  ["resume", false], ["reconnect", false], ["resume", true], ["reconnect", true],
] as const)("original-task %s survives a full replay that corrects a stale locator (sparse=%s)", async (mode, sparse) => {
  const first = changed(1);
  const { threadId, questionId, requestId, sourceTurnId, toolCallId } = question;
  const staleLocator = { ...changed(2), params: { threadId, sequence: 2,
    question: { threadId, questionId, ...(sparse ? {} : { requestId, sourceTurnId, toolCallId }), revision: 9 } } };
  const events = [first, staleLocator,
    ...Array.from({ length: 510 }, (_, index) => changed(index + 10, index + 1)),
    changed(2), changed(520, 511)];
  const original = new RecoveryClient([], mode === "resume" ? events : []);
  let current = original;
  taskRuntimeTestHelpers.setConnector((async () => current as never) as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId,
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  if (mode === "reconnect") {
    current = new RecoveryClient([], events);
    await runtime.reconnectNow();
  }
  await runtime.refreshAsyncQuestions();
  expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId });
  expect(runtime.client).toBe(current);
  expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question] });
  expect(current.calls.filter(method => method.startsWith("asyncQuestion/"))).toContain("asyncQuestion/list");
  expect(current.calls.every(method => !["turn/start", "asyncQuestion/answer", "asyncQuestion/cancel"].includes(method))).toBe(true);
});

test.each([false, true])("a late sparse locator only fits a full buffer if its source agrees (conflict=%s)", conflict => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never, question.threadId);
  const full = changed(1);
  client.emit(full);
  for (let index = 1; index < 512; index++) client.emit(changed(index + 1, index));
  const { threadId, questionId } = question;
  client.emit({ ...full, params: { threadId, sequence: 1, question: {
    threadId, questionId, revision: 9, ...(conflict ? { toolCallId: "another-tool" } : {}),
  } } });
  expect(buffered.hasOverflowed()).toBe(conflict);
  if (conflict) {
    buffered.cancel();
    return;
  }
  const receive = vi.fn(), stop = buffered.activate(receive);
  expect(receive).toHaveBeenCalledTimes(512);
  expect(receive).toHaveBeenNthCalledWith(1, full);
  stop();
});
