import { afterEach, expect, test, vi } from "vitest";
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
  test.each([
    { thread_id: "peer-thread" }, { turn: { id: "peer-turn" } }, { thread_id: "\u0085" },
  ])(`${kind}: ambiguous terminal %j cannot settle original input or spend its replay`, async alias => {
    const client = new FakeClient([]);
    client.respond = vi.fn(); client.respondError = vi.fn();
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const binding = { serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn",
      appServerEpoch: "epoch", [`${kind}Id`]: "original" };
    client.emit({ method: "turn/started", params: { threadId: "thread-1", turnId: "turn" } });
    client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
      ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
        : { action: { type: "command", command: "echo controlled" } }),
    } });
    const original = runtime.pendingInteractions[0]!;
    expect(original).toBeDefined();
    const observed = vi.fn(); runtime.subscribeProtocol(observed);
    const terminal = { ...binding, requestId: 41, sequence: 42, reason: "client_response",
      ...(kind === "approval" ? { decision: "accept" } : {}) };
    client.emit({ method: `${kind}/resolved`, params: { ...terminal, ...alias } });
    expect(observed).not.toHaveBeenCalled();
    expect(runtime.pendingInteractions).toEqual([original]);
    expect(runtime.isInteractionActionable(original)).toBe(true);
    client.emit({ method: `${kind}/resolved`, params: terminal });
    expect(observed).toHaveBeenCalledOnce();
    expect(runtime.pendingInteractions).toEqual([]);
    expect(client.respond).not.toHaveBeenCalled();
    expect(client.respondError).not.toHaveBeenCalled();
  });

  test(`${kind}: conflicting terminal aliases cannot exhaust recovery before the original question`, () => {
    const client = new FakeClient([]);
    const buffered = bufferNotifications(client as never);
    try {
      for (let sequence = 0; sequence < 513; sequence++) client.emit({ method: `${kind}/resolved`, params: {
        threadId: "thread-1", thread_id: "peer-thread", turnId: "turn", requestId: 41,
        [`${kind}Id`]: "original", reason: "client_response", sequence,
      } });
      expect(buffered.hasOverflowed()).toBe(false);
      const question = { id: 41, method: "question/request", params: {
        threadId: "thread-1", turnId: "turn", questionId: "original",
        questions: [{ id: "item", prompt: "Continue?", options: [] }],
      } };
      client.emit(question);
      const delivered = vi.fn(); buffered.activate(delivered);
      expect(delivered).toHaveBeenCalledExactlyOnceWith(question);
    } finally { buffered.cancel(); client.close(); }
  });
}
