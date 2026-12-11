import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord, RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const original: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [] }],
};
const cancelled: AsyncQuestionRecord = { ...original, revision: 2, status: "cancelled" };
const valid: RpcMessage = { method: "asyncQuestion/changed", params: {
  serverId: appServerId, sequence: 42, threadId: original.threadId, question: cancelled,
} };

class QuestionClient extends FakeClient {
  record = original;
  calls: string[] = [];
  constructor(events: RpcMessage[] = []) { super([], events); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    if (method === "asyncQuestion/list") return { threadId: original.threadId, questions: [this.record] } as T;
    return super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const mode of ["live", "buffered"] as const) {
  test(`${mode}: unknown async envelope fields cannot revoke input or consume the corrected notification`, async () => {
    const client = new QuestionClient();
    taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    await runtime.refreshAsyncQuestions();
    const observer = vi.fn();
    runtime.subscribeProtocol(observer);
    const invalid = ["thread_id", "obsoleteDelivery"].map(field => ({ ...valid,
      params: { ...valid.params, [field]: null },
    }));
    if (mode === "buffered") {
      runtime.unsubscribeRpc?.();
      runtime.unsubscribeRpc = null;
      const buffered = bufferNotifications(client as never);
      invalid.forEach(message => client.emit(message));
      runtime.attachBufferedClient(client as never, buffered);
      await runtime.refreshAsyncQuestions();
    }
    client.calls.length = 0;
    if (mode === "live") invalid.forEach(message => client.emit(message));
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original], error: undefined });
    expect(runtime.canMutateAsyncQuestions()).toBe(true);
    expect(client.calls).toEqual([]);
    expect(observer).not.toHaveBeenCalled();

    client.record = cancelled;
    client.emit(valid);
    expect(observer).toHaveBeenCalledExactlyOnceWith(valid);
    await runtime.refreshAsyncQuestions();
    expect(runtime.getAsyncQuestionSnapshot().questions).toEqual([cancelled]);
    expect(client.calls.every(method => method === "asyncQuestion/list")).toBe(true);
  });
}

test.each(["resume", "reconnect"] as const)(
  "%s ignores unknown async envelope bursts before reading the original questions",
  async mode => {
    // Distinct malformed envelopes formerly exhausted the 512-frame handoff
    // queue before the runtime could reject them and read the original task.
    const invalid = Array.from({ length: 513 }, (_, index) => ({ ...valid,
      params: { ...valid.params, obsoleteDelivery: index },
    }));
    let client = new QuestionClient(mode === "resume" ? [...invalid, valid] : []);
    client.record = cancelled;
    taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    if (mode === "reconnect") {
      client = new QuestionClient([...invalid, valid]);
      client.record = cancelled;
      await runtime.reconnectNow();
    }
    await runtime.refreshAsyncQuestions();
    expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: original.threadId });
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [cancelled] });
    expect(client.closed).toBe(false);
    expect(client.calls.every(method => ["thread/resume", "thread/read", "asyncQuestion/list"].includes(method))).toBe(true);
  },
);
