import { afterEach, expect, test, vi } from "vitest";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import { selectorForInteraction } from "./interactions";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

const invalidOptions = [
  [{ label: "Keep", value: "same" }, { label: "Delete", value: "same" }],
  [{ label: "same" }, { label: "Delete", value: "same" }],
  [{ value: "same" }, { label: "same" }],
];

for (const mode of ["live", "buffered"] as const) {
  test.each(invalidOptions.map(options => [options]))(
    `${mode}: duplicate answer values %j settle the bad request without creating a question`,
    async options => {
      const client = new FakeClient([]);
      client.respond = vi.fn();
      client.respondError = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
      client.emit({ method: "turn/started", params: { ...binding,
        turn: { id: "turn", attemptId: "attempt", status: "running" } } });
      const observed = vi.fn();
      runtime.subscribeProtocol(observed);
      let buffered: ReturnType<typeof bufferNotifications> | undefined;
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
        buffered = bufferNotifications(client as never);
      }
      const emit = (choices: unknown, requestId = 41) => client.emit({ jsonrpc: "2.0", id: requestId, method: "question/request", params: {
        ...binding, appServerEpoch: "epoch", questionId: "original", questions: [
          { id: "item", prompt: "Keep the original file?", options: choices, allowsFreeform: false },
        ],
      } });
      emit(options);
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.pendingInteractions).toEqual([]);
      expect(observed).not.toHaveBeenCalled();
      expect(client.respond).not.toHaveBeenCalled();
      expect(client.respondError).toHaveBeenCalledExactlyOnceWith(41, -32602, "Invalid question/request payload");

      emit([{ label: "Original", value: "keep" }, { label: "Original", value: "delete" }], 42);
      const pending = runtime.pendingInteractions[0]!;
      expect(observed).toHaveBeenCalledOnce();
      expect(pending).toMatchObject({ kind: "question", requestId: 42, questionId: "original",
        questions: [{ id: "item", options: [{ label: "Original", value: "keep" }, { label: "Original", value: "delete" }], allowsFreeform: false }] });
      expect(runtime.isInteractionActionable(pending)).toBe(true);
      runtime.respondQuestions({ item: ["delete"] }, selectorForInteraction(pending));
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(42, {
        answers: { item: { answers: ["delete"] } },
      });
      client.emit({ method: "question/resolved", params: { ...binding,
        appServerEpoch: "epoch", requestId: 42, questionId: "original", reason: "client_response" } });
      expect(runtime.getSnapshot().interactionCount).toBe(0);
    },
  );
}

test("a malformed same-ID replay cannot settle the current valid Mobile waiter", async () => {
  const client = new FakeClient([]);
  client.respond = vi.fn();
  client.respondError = vi.fn();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
  client.emit({ method: "turn/started", params: { ...binding,
    turn: { id: "turn", attemptId: "attempt", status: "running" } } });
  const valid = { jsonrpc: "2.0", id: 41, method: "question/request", params: {
    ...binding, appServerEpoch: "epoch", questionId: "original", questions: [
      { id: "item", prompt: "Keep the original file?", options: [{ label: "Keep", value: "keep" }] },
    ],
  } };
  client.emit(valid);
  const pending = runtime.pendingInteractions[0]!;
  client.emit({ ...valid, params: { ...valid.params, questions: [{ id: "item", prompt: "bad", options: [
    { label: "Keep", value: "same" }, { label: "Delete", value: "same" },
  ] }] } });
  expect(client.respondError).not.toHaveBeenCalled();
  expect(runtime.pendingInteractions).toEqual([pending]);
  runtime.respondQuestions({ item: ["keep"] }, selectorForInteraction(pending));
  expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, {
    answers: { item: { answers: ["keep"] } },
  });
});

test("a malformed question with conflicting task identity is dropped without a protocol response", async () => {
  const client = new FakeClient([]);
  client.respondError = vi.fn();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
  client.emit({ method: "turn/started", params: { ...binding,
    turn: { id: "turn", attemptId: "attempt", status: "running" } } });
  client.emit({ id: 41, method: "question/request", params: { ...binding, turn_id: "other-turn",
    appServerEpoch: "epoch", questionId: "bad", questions: [{ id: "item", prompt: "bad", options: null }] } });
  expect(client.respondError).not.toHaveBeenCalled();
  expect(runtime.pendingInteractions).toEqual([]);
});

test("a settled request ID can be reused by a distinct active Mobile turn", async () => {
  const client = new FakeClient([]);
  client.respondError = vi.fn();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const binding = { serverId: appServerId, threadId: "thread-1" };
  client.emit({ method: "turn/started", params: { ...binding, turnId: "turn",
    turn: { id: "turn", attemptId: "attempt-1", status: "running" } } });
  client.emit({ jsonrpc: "2.0", id: 41, method: "question/request", params: { ...binding, turnId: "turn",
    appServerEpoch: "epoch", questionId: "bad", questions: [{ id: "item", prompt: "bad", options: null }] } });
  expect(client.respondError).toHaveBeenCalledOnce();

  client.emit({ method: "turn/completed", params: { ...binding, turnId: "turn",
    turn: { id: "turn", attemptId: "attempt-1", status: "completed" } } });
  client.emit({ method: "turn/started", params: { ...binding, turnId: "next-turn",
    turn: { id: "next-turn", attemptId: "attempt-2", status: "running" } } });
  client.emit({ jsonrpc: "2.0", id: 41, method: "question/request", params: { ...binding, turnId: "next-turn",
    appServerEpoch: "epoch", questionId: "next", questions: [{ id: "item", prompt: "Continue?", options: [] }] } });
  expect(runtime.pendingInteractions).toHaveLength(1);
  expect(runtime.pendingInteractions[0]).toMatchObject({ requestId: 41, owner: { turnId: "next-turn" } });
});

test.each([
  ["question/request", { questionId: "question", approvalId: "approval", questions: [{ id: "item" }] }],
  ["question/request", { questionId: "question", approvalId: "approval", questions: [] }],
  ["approval/request", { approvalId: "approval", questionId: "question" }],
] as const)("mixed identity in %s cannot claim a Mobile request ID (%j)", async (method, mixed) => {
  const client = new FakeClient([]);
  client.respondError = vi.fn();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
  client.emit({ method: "turn/started", params: { ...binding,
    turn: { id: "turn", attemptId: "attempt", status: "running" } } });
  const observed = vi.fn();
  runtime.subscribeProtocol(observed);
  const envelope = { jsonrpc: "2.0", id: 41, method };
  const owner = { ...binding, appServerEpoch: "epoch" };

  client.emit({ ...envelope, params: { ...owner, ...mixed } });
  expect({ observed: observed.mock.calls.length, replies: vi.mocked(client.respondError).mock.calls.length,
    cards: runtime.pendingInteractions.length }).toEqual({ observed: 0, replies: 0, cards: 0 });

  const original = method === "question/request"
    ? { questionId: "original", approvalId: null, questions: [{ id: "item", prompt: "Continue?" }] }
    : { approvalId: "original", questionId: null };
  client.emit({ ...envelope, params: { ...owner, ...original } });
  expect(runtime.pendingInteractions).toHaveLength(1);
  expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(true);
  expect(observed).toHaveBeenCalledOnce();
});
