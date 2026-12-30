import { afterEach, expect, test, vi } from "vitest";
import type { RpcMessage } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

const invalidParams = [undefined, null, [], ["legacy"], "legacy", 7, false];
const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
const question: RpcMessage = { id: 41, method: "question/request", params: { ...binding,
  appServerEpoch: "epoch", questionId: "original",
  questions: [{ id: "item", prompt: "Continue the original task?", options: [] }],
} };

test.each(["turn/started", "turn/completed"])("%s malformed params cannot exhaust original-question recovery", method => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  try {
    for (let index = 0; index < 513; index++) client.emit({ method,
      params: invalidParams[index % invalidParams.length] } as RpcMessage);
    expect(buffered.hasOverflowed()).toBe(false);
    client.emit(question);
    const delivered = vi.fn();
    buffered.activate(delivered);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(question);
  } finally { buffered.cancel(); client.close(); }
});

test.each(invalidParams.map((params, index) => ({ params, index })))(
  "malformed lifecycle params $index cannot retire the original question or reserve its sequence",
  async ({ params }) => {
    const client = new FakeClient([]);
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    client.emit({ method: "turn/started", params: binding });
    client.emit(question);
    const original = runtime.pendingInteractions[0]!;
    const observed = vi.fn();
    runtime.subscribeProtocol(observed);
    client.emit({ method: "turn/completed", params } as RpcMessage);
    expect(runtime.isInteractionActionable(original)).toBe(true);
    expect(runtime.getSnapshot()).toMatchObject({ running: true, interactionCount: 1 });
    expect(observed).not.toHaveBeenCalled();
    const terminal: RpcMessage = { method: "turn/completed", params: { ...binding, sequence: 42,
      turn: { id: "turn", status: "completed" } } };
    client.emit(terminal);
    expect(runtime.pendingInteractions[0]?.turnEnded).toBe(true);
    expect(runtime.getSnapshot()).toMatchObject({ running: false, interactionCount: 0 });
    expect(observed).toHaveBeenCalledExactlyOnceWith(terminal);
  },
);
