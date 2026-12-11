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
  test.each(["live", "buffered"])(`%s ${kind}: an outer-only old attempt cannot end current input`, async mode => {
    const client = new FakeClient([]);
    client.respond = vi.fn();
    client.respondError = vi.fn();
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
    client.emit({ method: "turn/started", params: { ...binding, attemptId: "old" } });
    client.emit({ method: "turn/completed", params: { ...binding,
      turn: { id: "turn", attemptId: "old", status: "failed" } } });
    let buffered: ReturnType<typeof bufferNotifications> | undefined;
    if (mode === "buffered") {
      runtime.unsubscribeRpc?.();
      runtime.unsubscribeRpc = null;
      buffered = bufferNotifications(client as never);
    }
    client.emit({ method: "turn/started", params: { ...binding, attemptId: "current" } });
    client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
      appServerEpoch: "epoch", [`${kind}Id`]: "original",
      ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
        : { action: { type: "command", command: "echo fixture" } }),
    } });
    // A valid compatibility event has one explicit attempt, without a nested alias.
    client.emit({ method: "turn/completed", params: { ...binding, sequence: 42,
      attemptId: "old", turn: { id: "turn", status: "failed" } } });
    if (buffered) runtime.attachBufferedClient(client as never, buffered);
    expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(true);
    expect(runtime.getSnapshot()).toMatchObject({ running: true, interactionCount: 1 });
    expect(runtime.attemptByTurn.get("turn")).toBe("current");
    expect(runtime.finishedAttempts.has("current")).toBe(false);

    // The same compatibility shape still settles its actual current execution.
    client.emit({ method: "turn/completed", params: { ...binding, sequence: 43,
      attemptId: "current", turn: { id: "turn", status: "completed" } } });
    expect(runtime.pendingInteractions[0]?.turnEnded).toBe(true);
    expect(runtime.getSnapshot()).toMatchObject({ running: false, interaction: null, interactionCount: 0 });
    expect(runtime.finishedAttempts.has("current")).toBe(true);
    expect(client.respond).not.toHaveBeenCalled();
    expect(client.respondError).not.toHaveBeenCalled();
  });
}
