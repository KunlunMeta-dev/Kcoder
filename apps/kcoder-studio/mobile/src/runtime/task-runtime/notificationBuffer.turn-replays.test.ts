import { afterEach, expect, test, vi } from "vitest";
import type { RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const question: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 2, createdAtMs: 1,
  status: "cancelled", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    multiSelect: false, options: [] }],
};
const changed: RpcMessage = { method: "asyncQuestion/changed", params: {
  serverId: appServerId, threadId: question.threadId, question,
} };
function turnEvent(status: "running" | "completed" | "failed" | "interrupted"): RpcMessage {
  return { method: status === "running" ? "turn/started" : "turn/completed", params: {
    serverId: appServerId, threadId: question.threadId, turnId: "source", sequence: 42,
    turn: { id: "source", attemptId: "original-attempt", status },
  } };
}

class QuestionClient extends FakeClient {
  calls: string[] = [];
  constructor(events: RpcMessage[] = []) { super([], events); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params = {}): Promise<T> {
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

for (const mode of ["resume", "reconnect"] as const) {
  test.each(["running", "completed", "failed", "interrupted"] as const)(
    `${mode}: repeated %s turn notifications cannot block original-question recovery`, async status => {
      const events = Array.from({ length: 513 }, () => structuredClone(turnEvent(status)));
      events.push(changed);
      let client = new QuestionClient(mode === "resume" ? events : []);
      taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: question.threadId,
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      if (mode === "reconnect") {
        client = new QuestionClient(events);
        await runtime.reconnectNow();
      }
      await runtime.refreshAsyncQuestions();
      expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null });
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ loading: false, questions: [question] });
      expect(client.calls.some(method => method === "asyncQuestion/answer" || method === "asyncQuestion/cancel")).toBe(false);
    },
  );
}

test("turn replay compaction keeps first position, distinct content and live events", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  try {
    const original = turnEvent("completed");
    const distinct = { ...original, params: { ...original.params, sequence: 43 } };
    client.emit(original);
    client.emit(changed);
    for (let index = 0; index < 513; index++) client.emit(structuredClone(original));
    client.emit(distinct);
    const receive = vi.fn();
    buffered.activate(receive);
    expect(receive.mock.calls.map(([message]) => message)).toEqual([original, changed, distinct]);
    client.emit(original);
    expect(receive).toHaveBeenCalledTimes(4);
  } finally { buffered.cancel(); }
  expect(client.listeners.size).toBe(0);
});

test("repeated turn receipts consume their byte budget only once", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  try {
    const event = turnEvent("failed");
    event.params!.diagnostic = "x".repeat(12 * 1024);
    for (let index = 0; index < 100; index++) client.emit(structuredClone(event));
    client.emit(changed);
    expect(buffered.hasOverflowed()).toBe(false);
    const receive = vi.fn();
    buffered.activate(receive);
    expect(receive.mock.calls.map(([message]) => message)).toEqual([event, changed]);
  } finally { buffered.cancel(); }
});

test.each(["sequence", "attempt", "thread", "content", "legacy"] as const)(
  "distinct or unsequenced %s events retain the recovery capacity limit", kind => {
    const client = new FakeClient([]);
    const buffered = bufferNotifications(client as never);
    try {
      for (let index = 0; index < 513; index++) {
        const event = turnEvent("completed");
        if (kind === "sequence") event.params!.sequence = index;
        if (kind === "attempt") event.params!.turn = { id: "source", attemptId: `attempt-${index}`, status: "completed" };
        if (kind === "thread") event.params!.threadId = `thread-${index}`;
        if (kind === "content") event.params!.diagnostic = `message-${index}`;
        if (kind === "legacy") delete event.params!.sequence;
        client.emit(event);
      }
      expect(buffered.hasOverflowed()).toBe(true);
      expect(() => buffered.activate(vi.fn())).toThrow("会话更新超过缓存上限");
    } finally { buffered.cancel(); }
    expect(client.listeners.size).toBe(0);
  },
);
