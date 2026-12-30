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
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [] }],
};
const changed: RpcMessage = { method: "asyncQuestion/changed", params: {
  threadId: question.threadId, question,
} };
const resolved = (decision: unknown, sequence = 1): RpcMessage => ({
  method: "approval/resolved", params: { threadId: question.threadId, turnId: "source",
    requestId: 7, approvalId: "approval", reason: "client_response", decision, sequence },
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

test.each(["resume", "reconnect"] as const)(
  "%s retains original async questions despite invalid approval decision receipts", async mode => {
    const invalid = [null, "approve", 7, false, {}, []];
    const events = [...Array.from({ length: 513 }, (_, index) =>
      resolved(invalid[index % invalid.length], index)), changed];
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
    expect(current.closed).toBe(false);
    for (const client of new Set([original, current])) {
      expect(client.respond).not.toHaveBeenCalled();
      expect(client.respondError).not.toHaveBeenCalled();
      expect(client.calls.some(method => ["turn/start", "asyncQuestion/answer", "asyncQuestion/cancel"].includes(method))).toBe(false);
    }
  },
);

test("invalid approval decisions reach neither recovery nor live protocol observers", () => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  client.emit(resolved("approve"));
  client.emit(changed);
  const receive = vi.fn(), stop = buffered.activate(receive);
  expect(receive.mock.calls.map(([message]) => message)).toEqual([changed]);
  client.emit(resolved(null));
  expect(receive).toHaveBeenCalledTimes(1);
  stop();
  expect(client.listeners.size).toBe(0);
});

test.each([undefined, "accept", "accept_for_session", "decline", "cancel"])(
  "valid or legacy omitted decision %s retains wire order and the real frame cap", decision => {
    const client = new FakeClient([]), buffered = bufferNotifications(client as never);
    const receipt = resolved(decision);
    client.emit(receipt);
    client.emit(changed);
    const receive = vi.fn(), stop = buffered.activate(receive);
    expect(receive.mock.calls.map(([message]) => message)).toEqual([receipt, changed]);
    client.emit(receipt);
    expect(receive).toHaveBeenLastCalledWith(receipt);
    stop();

    const bounded = bufferNotifications(client as never);
    for (let sequence = 0; sequence < 513; sequence++) client.emit(resolved(decision, sequence));
    expect(bounded.hasOverflowed()).toBe(true);
    expect(() => bounded.activate(vi.fn())).toThrow("会话更新超过缓存上限");
    expect(client.listeners.size).toBe(0);
  },
);
