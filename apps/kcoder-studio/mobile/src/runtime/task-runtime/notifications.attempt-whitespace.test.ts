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

for (const mode of ["live", "buffered"] as const) {
  for (const kind of ["question", "approval"] as const) {
    test(`${mode} FEFF attempt completion releases the original ${kind}`, async () => {
      const client = new FakeClient([]);
      client.respond = vi.fn(); client.respondError = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      let buffered: ReturnType<typeof bufferNotifications> | undefined;
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
        buffered = bufferNotifications(client as never);
      }
      const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
      client.emit({ method: "turn/started", params: { ...binding, attemptId: "\uFEFF" } });
      client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
        appServerEpoch: "epoch", [`${kind}Id`]: "original",
        ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
          : { action: { type: "command", command: "echo fixture" } }),
      } });
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.getSnapshot()).toMatchObject({ running: true, interactionCount: 1 });
      client.emit({ method: "turn/completed", params: { ...binding, sequence: 42,
        turn: { id: "turn", attemptId: "\uFEFF", status: "completed" } } });
      expect(runtime.pendingInteractions[0]?.turnEnded).toBe(true);
      expect(runtime.getSnapshot()).toMatchObject({ running: false, interactionCount: 0 });
      expect(client.respond).not.toHaveBeenCalled();
      expect(client.respondError).not.toHaveBeenCalled();
    });
  }
}

test("Rust-whitespace attempts cannot exhaust Mobile question recovery", () => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  try {
    for (let sequence = 0; sequence < 513; sequence++) client.emit({ method: "turn/started", params: {
      serverId: appServerId, threadId: "thread-1", turnId: "turn", sequence,
      turn: { id: "turn", status: "running", attemptId: " \u0085\t" },
    } });
    expect(buffered.hasOverflowed()).toBe(false);
    const delivered = vi.fn(); buffered.activate(delivered);
    expect(delivered).not.toHaveBeenCalled();
  } finally { buffered.cancel(); client.close(); }
});
