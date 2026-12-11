import { afterEach, expect, test, vi } from "vitest";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import { selectorForInteraction } from "./interactions";
import type { RpcMessage } from "@/gateway/rpc";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const buffered of [false, true]) {
  for (const kind of ["question", "approval"] as const) {
    test.each([" legacy-id ", "41", 41, 0])(`${kind} keeps exact request ID %j (buffered=${buffered})`, async id => {
      const client = new FakeClient([]);
      client.respond = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      let recovery: ReturnType<typeof bufferNotifications> | undefined;
      if (buffered) {
        runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
        recovery = bufferNotifications(client as never);
      }
      const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn", appServerEpoch: "epoch" };
      client.emit({ method: "turn/started", params: { ...binding,
        turn: { id: "turn", attemptId: "attempt", status: "running" } } });
      client.emit({ id, method: `${kind}/request`, params: { ...binding,
        ...(kind === "question" ? { questionId: "original", questions: [{ id: "item", prompt: "Keep which file?" }] }
          : { approvalId: "original", action: { type: "command" } }),
      } } as RpcMessage);
      if (recovery) runtime.attachBufferedClient(client as never, recovery);
      const pending = runtime.pendingInteractions[0];
      expect(pending?.requestId).toBe(id);
      expect(runtime.isInteractionActionable(pending!)).toBe(true);
      if (kind === "question") runtime.respondQuestions({ item: ["Original"] }, selectorForInteraction(pending!));
      else runtime.respondApproval("accept", selectorForInteraction(pending!));
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(id, kind === "question"
        ? { answers: { item: { answers: ["Original"] } } } : { decision: "accept" });
      client.emit({ method: "gateway/interaction/replyRejected", params: { ...binding, requestId: id,
        ...(kind === "question" ? { questionId: "original" } : { approvalId: "original" }), reason: "invalid_response" } });
      expect(runtime.pendingInteractions[0]?.responding).toBe(false);
      const receipt = { ...binding, requestId: id,
        ...(kind === "question" ? { questionId: "original" } : { approvalId: "original" }), reason: "client_response" };
      // Numeric-looking strings cannot settle numeric waiters, or vice versa.
      client.emit({ method: `${kind}/resolved`, params: { ...receipt,
        requestId: typeof id === "number" ? String(id) : 41 } });
      expect(runtime.pendingInteractions).toHaveLength(1);
      client.emit({ method: `${kind}/resolved`, params: receipt });
      expect(runtime.pendingInteractions).toHaveLength(0);
      expect(runtime.getSnapshot().interactionCount).toBe(0);
    });
  }
}

test("legacy string IDs stay read-only after disconnect without a numeric status query or replay", async () => {
  const client = new FakeClient([]);
  client.respond = vi.fn();
  vi.spyOn(client, "request");
  client.supportsExperimental = capability => capability === "interactionStatusReadV1";
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  client.emit({ id: "41", method: "question/request", params: {
    serverId: appServerId, threadId: "thread-1", turnId: "turn", appServerEpoch: "epoch",
    questionId: "original", questions: [{ id: "item", prompt: "Keep which file?" }],
  } } as RpcMessage);
  runtime.markInteractionsDisconnected();
  await runtime.reconcilePendingInteractions(true);
  expect(runtime.pendingInteractions[0]).toMatchObject({ requestId: "41", owner: { status: "unsupported" } });
  expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(false);
  expect(client.request).not.toHaveBeenCalledWith("interaction/status/read", expect.anything());
  expect(client.respond).not.toHaveBeenCalled();
});
