import { afterEach, expect, test, vi } from "vitest";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const kind of ["question", "approval"] as const) {
  for (const mode of ["live", "buffered"] as const) {
    test.each(["outer", "nested"])(`${mode} ${kind}: a delayed %s start cannot replace a finished attempt's retry`, async locator => {
      const client = new FakeClient([]);
      client.respond = vi.fn();
      client.respondError = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      const observed = vi.fn();
      runtime.protocolListeners.add(observed);
      const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
      // Recovery can observe the terminal before an older start is replayed.
      client.emit({ method: "turn/completed", params: { ...binding, sequence: 2,
        turn: { id: "turn", attemptId: "old", status: "failed" } } });
      let buffered: ReturnType<typeof bufferNotifications> | undefined;
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.();
        runtime.unsubscribeRpc = null;
        buffered = bufferNotifications(client as never);
      }
      client.emit({ method: "turn/started", params: { ...binding, sequence: 3,
        turn: { id: "turn", attemptId: "current", status: "running" } } });
      client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
        appServerEpoch: "epoch", [`${kind}Id`]: "original",
        ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
          : { action: { type: "command", command: "echo fixture" } }),
      } });
      // This is the first copy of the start, so exact-frame deduplication cannot help.
      client.emit({ method: "turn/started", params: { ...binding, sequence: 1,
        ...(locator === "outer" ? { attemptId: "old" } : {}),
        turn: { id: "turn", status: "running", ...(locator === "nested" ? { attemptId: "old" } : {}) } } });
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.attemptByTurn.get("turn")).toBe("current");
      expect(runtime.attemptSequence.get("turn")).toBe(3);
      expect(observed.mock.calls.some(([message]) => message.method === "turn/started" &&
        (message.params.attemptId ?? message.params.turn?.attemptId) === "old")).toBe(false);
      expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(true);

      client.emit({ method: "turn/completed", params: { ...binding, sequence: 4,
        turn: { id: "turn", attemptId: "current", status: "completed" } } });
      expect(runtime.pendingInteractions[0]?.turnEnded).toBe(true);
      expect(runtime.getSnapshot()).toMatchObject({ running: false, interaction: null, interactionCount: 0 });
      expect(runtime.finishedAttempts.has("current")).toBe(true);
      // A delayed start cannot reopen an idle, authoritatively completed task either.
      client.emit({ method: "turn/started", params: { ...binding, attemptId: "current" } });
      expect(runtime.getSnapshot()).toMatchObject({ running: false, activeTurnId: null, interactionCount: 0 });
      expect(client.respond).not.toHaveBeenCalled();
      expect(client.respondError).not.toHaveBeenCalled();
    });
  }
}

test("a legacy start with no explicit attempt keeps its existing retry behavior", async () => {
  const client = new FakeClient([]);
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  const params = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
  client.emit({ method: "turn/completed", params });
  client.emit({ method: "turn/started", params });
  expect(runtime.getSnapshot()).toMatchObject({ running: true, activeTurnId: "turn" });
});
