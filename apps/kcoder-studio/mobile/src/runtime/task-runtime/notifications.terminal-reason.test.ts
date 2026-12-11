import { afterEach, expect, test, vi } from "vitest";
import type { RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const kind of ["question", "approval"] as const) {
  for (const reason of [undefined, null, 7, "", " \t\n", " \u0085\t", "\ud800", "\udfff", "confirmed \ud800 later"]) {
    test(`${kind}: unusable reason ${JSON.stringify(reason)} preserves the original card and real receipt`, async () => {
      const client = new FakeClient([]);
      client.respond = vi.fn();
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
      const original = runtime.pendingInteractions[0];
      expect(original).toBeDefined();
      const observed = vi.fn();
      runtime.subscribeProtocol(observed);
      const receipt: RpcMessage = { method: `${kind}/resolved`, params: { ...binding, requestId: 41,
        sequence: 42, reason: "client_response", ...(kind === "approval" ? { decision: "accept" } : {}) } };
      client.emit({ ...receipt, params: { ...receipt.params, reason } });
      expect(runtime.pendingInteractions[0]).toBe(original);
      expect(observed).not.toHaveBeenCalled();
      client.emit(receipt);
      expect(runtime.pendingInteractions).toEqual([]);
      expect(observed).toHaveBeenCalledExactlyOnceWith(receipt);
      expect(client.respond).not.toHaveBeenCalled();
    });

    test(`${kind}: unusable reason ${JSON.stringify(reason)} cannot exhaust recovery or reach its live observer`, () => {
      const client = new FakeClient([]);
      const buffered = bufferNotifications(client as never);
      try {
        const invalid: RpcMessage = { method: `${kind}/resolved`, params: { threadId: "thread-1",
          turnId: "turn", [`${kind}Id`]: "original", requestId: 41, reason } };
        for (let sequence = 0; sequence < 513; sequence++)
          client.emit({ ...invalid, params: { ...invalid.params, sequence } });
        expect(buffered.hasOverflowed()).toBe(false);
        const valid = { ...invalid, params: { ...invalid.params, reason: "client_response" } };
        client.emit(valid);
        const receive = vi.fn();
        buffered.activate(receive);
        expect(receive).toHaveBeenCalledExactlyOnceWith(valid);
        client.emit(invalid);
        expect(receive).toHaveBeenCalledTimes(1);
      } finally {
        buffered.cancel();
        client.close();
      }
    });
  }
}
