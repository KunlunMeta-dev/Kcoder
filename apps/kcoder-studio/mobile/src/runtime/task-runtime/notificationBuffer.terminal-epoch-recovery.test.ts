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
  status: "pending", questions: [{ id: "item", header: "Note", question: "Any details?",
    multiSelect: false, options: [] }],
};
const changed: RpcMessage = { method: "asyncQuestion/changed", params: { threadId: question.threadId, question } };
const resolved = (kind: "question" | "approval", epoch: unknown, sequence = 1): RpcMessage => ({
  method: `${kind}/resolved`, params: { threadId: question.threadId, turnId: "source",
    requestId: 7, [`${kind}Id`]: "original", reason: "client_response", appServerEpoch: epoch, sequence },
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

for (const kind of ["question", "approval"] as const) {
  test.each(["resume", "reconnect"] as const)(
    `${kind}: invalid terminal epochs cannot prevent original-task %s`, async mode => {
      const invalid = ["", " \u0085\ufeff", 7, false, {}, [], "epoch\ud800"];
      const events = [...Array.from({ length: 513 }, (_, index) =>
        resolved(kind, invalid[index % invalid.length], index)), changed];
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

  test(`${kind}: invalid epochs reach neither buffered nor live protocol observers`, () => {
    const client = new FakeClient([]), buffered = bufferNotifications(client as never);
    for (const epoch of ["", "\u0085", "\ufeff", 7, false, {}, [], "\ud800"])
      client.emit(resolved(kind, epoch));
    client.emit(changed);
    const receive = vi.fn(), stop = buffered.activate(receive);
    expect(receive.mock.calls.map(([message]) => message)).toEqual([changed]);
    client.emit(resolved(kind, "\ud800"));
    expect(receive).toHaveBeenCalledTimes(1);
    stop();
    expect(client.listeners.size).toBe(0);
  });

  test.each([undefined, null, "original-epoch", " 实例-😀 "])(
    `${kind}: valid and legacy epoch %s preserves ordering and the real capacity limit`, epoch => {
      const client = new FakeClient([]), buffered = bufferNotifications(client as never);
      const receipt = resolved(kind, epoch);
      client.emit(receipt); client.emit(changed);
      const receive = vi.fn(), stop = buffered.activate(receive);
      expect(receive.mock.calls.map(([message]) => message)).toEqual([receipt, changed]);
      client.emit(receipt);
      expect(receive).toHaveBeenLastCalledWith(receipt);
      stop();
      const bounded = bufferNotifications(client as never);
      for (let sequence = 0; sequence < 513; sequence++) client.emit(resolved(kind, epoch, sequence));
      expect(bounded.hasOverflowed()).toBe(true);
      expect(() => bounded.activate(vi.fn())).toThrow("会话更新超过缓存上限");
      expect(client.listeners.size).toBe(0);
    },
  );
}
