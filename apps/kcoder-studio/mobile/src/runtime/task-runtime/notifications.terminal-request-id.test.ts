import { afterEach, expect, test, vi } from "vitest";
import type { RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const invalidIds = [undefined, null, "", " \t", false, {}, [], -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const kind of ["question", "approval"] as const) {
  test.each(invalidIds.map(id => [id]))(`${kind}: invalid terminal requestId=%j cannot reach observers or prevent original settlement`, async requestId => {
    const client = new FakeClient([]);
    client.respond = vi.fn();
    client.respondError = vi.fn();
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const binding = { serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn",
      appServerEpoch: "epoch", [`${kind}Id`]: "original" };
    client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
      ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
        : { action: { type: "command", command: "echo fixture" } }),
    } });
    expect(runtime.getSnapshot().interaction).toMatchObject({ requestId: 41 });
    const observed = vi.fn();
    runtime.subscribeProtocol(observed);
    const receipt: RpcMessage = { method: `${kind}/resolved`, params: {
      ...binding, requestId: 41, sequence: 42, reason: "client_response",
    } };
    client.emit({ ...receipt, params: { ...receipt.params, requestId } });
    expect(runtime.getSnapshot().interaction).toMatchObject({ requestId: 41 });
    client.emit(receipt);
    expect(runtime.pendingInteractions).toEqual([]);
    expect(observed).toHaveBeenCalledExactlyOnceWith(receipt);
    expect(runtime.getSnapshot()).toMatchObject({ interaction: null, interactionCount: 0 });
    expect(client.respond).not.toHaveBeenCalled();
    expect(client.respondError).not.toHaveBeenCalled();
  });

  test.each(invalidIds.map(id => [id]))(`${kind}: invalid terminal requestId=%j cannot exhaust task recovery`, requestId => {
    const client = new FakeClient([]);
    const buffered = bufferNotifications(client as never);
    try {
      for (let sequence = 0; sequence < 513; sequence++) client.emit({ method: `${kind}/resolved`, params: {
        threadId: "thread-1", turnId: "turn", [`${kind}Id`]: "original", reason: "client_response",
        requestId, sequence,
      } });
      expect(buffered.hasOverflowed()).toBe(false);
      const valid: RpcMessage = { method: `${kind}/resolved`, params: {
        threadId: "thread-1", turnId: "turn", [`${kind}Id`]: "original", reason: "client_response",
        requestId: " 41 ", sequence: 514,
      } };
      const progress: RpcMessage = { method: "item/delta", params: { text: "following progress" } };
      client.emit(valid);
      client.emit(progress);
      const delivered = vi.fn();
      buffered.activate(delivered);
      expect(delivered.mock.calls.map(([message]) => message)).toEqual([valid, progress]);
      client.emit({ ...valid, params: { ...valid.params, requestId } });
      expect(delivered).toHaveBeenCalledTimes(2);
    } finally {
      buffered.cancel();
      client.close();
    }
  });

  test.each(["resume", "reconnect"])(`${kind}: %s recovers the original card after invalid terminal traffic`, async mode => {
    const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn",
      appServerEpoch: "epoch", [`${kind}Id`]: "original" };
    const events: RpcMessage[] = Array.from({ length: 513 }, (_, sequence) => ({
      method: `${kind}/resolved`, params: { threadId: "thread-1", turnId: "turn",
        [`${kind}Id`]: "original", reason: "client_response", requestId: null, sequence },
    }));
    events.push({ id: "41", method: `${kind}/request`, params: { ...binding,
      ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
        : { action: { type: "command", command: "echo fixture" } }),
    } });
    const original = new FakeClient([], mode === "resume" ? events : []);
    let current = original;
    taskRuntimeTestHelpers.setConnector(async () => current as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    if (mode === "reconnect") {
      current = new FakeClient([], events);
      await runtime.reconnectNow();
    }
    expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: "thread-1" });
    expect(current.closed).toBe(false);
    current.respond = vi.fn();
    expect(runtime.getSnapshot().interaction).toMatchObject({ requestId: "41" });
    if (kind === "question") runtime.respondQuestions({ item: ["yes"] });
    else runtime.respondApproval("accept");
    expect(current.respond).toHaveBeenCalledExactlyOnceWith("41", kind === "question"
      ? { answers: { item: { answers: ["yes"] } } } : { decision: "accept" });
    current.emit({ method: `${kind}/resolved`, params: {
      ...binding, requestId: "41", sequence: 514, reason: "client_response",
    } });
    expect(runtime.pendingInteractions).toEqual([]);
  });
}
