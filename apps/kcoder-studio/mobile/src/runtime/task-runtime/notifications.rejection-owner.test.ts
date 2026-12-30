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
  for (const reason of ["invalid_response", "turn_ended"]) {
    test.each(["snapshot", "route", "authorization"] as const)(
      `${kind}: ${reason} rejection cannot consume a stale %s owner or its recovery sequence`, async scope => {
        const client = new FakeClient([]);
        client.respond = vi.fn();
        let authorized = true;
        taskRuntimeTestHelpers.setConnector(async () => client as never);
        const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
          profileActivationEpoch: 1, isCurrentInteractionOwner: () => authorized });
        runtimes.push(runtime);
        const binding = { serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn-1",
          appServerEpoch: "epoch", ...(kind === "question"
            ? { questionId: "question" } : { approvalId: "approval" }) };
        client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
          ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?" }] }
            : { action: { type: "command", command: "echo fixture" } }),
        } });
        if (kind === "question") runtime.respondQuestions({ item: ["Original answer"] });
        else runtime.respondApproval("accept");
        expect(runtime.pendingInteractions[0]?.responding).toBe(true);
        const setScope = (current: boolean) => {
          if (scope === "snapshot") runtime.patch({ cwd: current ? "/workspace/" : "/replacement" });
          else if (scope === "route") runtime.reconnectContext!.threadCwd = current ? "/workspace/" : "/replacement";
          else authorized = current;
        };
        const rejected = { method: "gateway/interaction/replyRejected", params: {
          ...binding, requestId: 41, sequence: 42, reason,
        } };
        setScope(false);
        client.emit(rejected);
        expect(runtime.pendingInteractions[0]?.responding).toBe(true);
        expect(runtime.pendingInteractions[0]?.turnEnded).not.toBe(true);

        // Restoring the original scope permits this same receipt; no input is replayed.
        setScope(true);
        client.emit(rejected);
        expect(runtime.pendingInteractions[0]?.responding).toBe(false);
        expect(runtime.pendingInteractions[0]?.turnEnded === true).toBe(reason === "turn_ended");
        expect(client.respond).toHaveBeenCalledTimes(1);
        client.emit({ method: `${kind}/resolved`, params: {
          ...binding, requestId: 41, reason: "client_response",
        } });
        expect(runtime.pendingInteractions).toEqual([]);
      },
    );
  }
}

test.each([
  { id: null },
  { jsonrpc: "1.0" },
  { params: { serverId: "foreign-app-server" } },
])("invalid refusal envelope %j cannot reach observers or exhaust recovery", async envelope => {
  const client = new FakeClient([]);
  client.respond = vi.fn();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const binding = { serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn",
    appServerEpoch: "epoch", questionId: "question" };
  client.emit({ id: 41, method: "question/request", params: { ...binding,
    questions: [{ id: "item", prompt: "Continue?" }],
  } });
  runtime.respondQuestions({ item: ["Answer"] });
  const refusal = { method: "gateway/interaction/replyRejected", params: {
    ...binding, requestId: 41, sequence: 42, reason: "turn_ended",
  } };
  // Parsed transport JSON can violate the static RPC type (including id: null).
  const invalid = { ...refusal, ...envelope, params: { ...refusal.params, ...envelope.params } } as unknown as RpcMessage;
  const observer = vi.fn();
  runtime.subscribeProtocol(observer);
  client.emit(invalid);
  expect(observer).not.toHaveBeenCalled();
  expect(runtime.pendingInteractions[0]?.responding).toBe(true);
  expect(runtime.pendingInteractions[0]?.turnEnded).not.toBe(true);

  const recoveryClient = new FakeClient([]);
  const buffered = bufferNotifications(recoveryClient as never);
  for (let index = 0; index < 513; index++) recoveryClient.emit(invalid);
  expect(buffered.hasOverflowed()).toBe(false);
  recoveryClient.emit(refusal);
  const delivered = vi.fn();
  const stop = buffered.activate(delivered);
  expect(delivered).toHaveBeenCalledExactlyOnceWith(refusal);
  stop();

  client.emit(refusal);
  expect(runtime.pendingInteractions[0]).toMatchObject({ responding: false, turnEnded: true });
  expect(client.respond).toHaveBeenCalledTimes(1);
});

test("replayed valid refusals retain their first position without blocking recovery", () => {
  const client = new FakeClient([]);
  const buffered = bufferNotifications(client as never);
  const refusal = { method: "gateway/interaction/replyRejected", params: {
    threadId: "thread-1", turnId: "turn", appServerEpoch: "epoch", questionId: "question",
    requestId: 41, reason: "turn_ended",
  } };
  const progress = { method: "turn/started", params: { threadId: "thread-1", turnId: "next-turn" } };
  client.emit(refusal);
  client.emit(progress);
  for (let index = 0; index < 513; index++) client.emit(structuredClone(refusal));
  expect(buffered.hasOverflowed()).toBe(false);
  const delivered = vi.fn();
  const stop = buffered.activate(delivered);
  expect(delivered.mock.calls.map(([message]) => message)).toEqual([refusal, progress]);
  stop();
});
