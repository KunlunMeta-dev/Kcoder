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

const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
const cases = [
  { method: "question/request", locator: { thread: { id: "another-task" } } },
  { method: "approval/request", locator: { turn_id: "another-turn" } },
  { method: "question/request", locator: { widget: [] } },
] as const;

for (const mode of ["live", "buffered"]) {
  test.each(cases)(`${mode}: $method rejects ambiguous locators before retaining the original card`, async ({ method, locator }) => {
    const client = new FakeClient([]);
    client.respond = vi.fn();
    client.respondError = vi.fn();
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    let buffered: ReturnType<typeof bufferNotifications> | undefined;
    if (mode === "buffered") {
      runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
      buffered = bufferNotifications(client as never);
    }
    const observed = vi.fn(); runtime.subscribeProtocol(observed);
    client.emit({ method: "turn/started", params: { ...binding,
      turn: { id: "turn", status: "running" } } });
    const question = method === "question/request";
    const params = { ...binding, appServerEpoch: "epoch",
      ...(question ? { questionId: "original", questions: [
        { id: "item", prompt: "Keep the original file?", options: [] },
      ] } : { approvalId: "original", reason: "Read the original file", action: {} }),
    };
    const invalid = { id: 41, method, params: { ...params, ...locator,
      ...(question ? { questions: [{ id: "item", prompt: "Wrong task's question", options: [] }] }
        : { reason: "Wrong turn's approval" }),
    } };
    client.emit(invalid);
    // The correct original request reuses the transport ID. The rejected frame
    // must neither reserve its replay slot nor send an error to its waiter.
    const original = { id: 41, method, params: { ...params,
      thread: { id: binding.threadId }, turn_id: binding.turnId, widget: null } };
    client.emit(original);
    if (buffered) runtime.attachBufferedClient(client as never, buffered);
    expect(runtime.pendingInteractions).toHaveLength(1);
    const pending = runtime.pendingInteractions[0]!;
    expect(runtime.isInteractionActionable(pending)).toBe(true);
    if (pending.kind === "question") {
      expect(pending.questions[0]?.prompt).toBe("Keep the original file?");
      runtime.respondQuestions({ item: ["Keep it"] }, selectorForInteraction(pending));
    } else {
      expect(pending.reason).toBe("Read the original file");
      runtime.respondApproval("accept", selectorForInteraction(pending));
    }
    expect(observed.mock.calls.some(([message]) => message === invalid)).toBe(false);
    expect(client.respondError).not.toHaveBeenCalled();
    expect(client.respond).toHaveBeenCalledTimes(1);
    expect(client.respond).toHaveBeenCalledWith(41, expect.any(Object));
    client.emit({ method: question ? "question/resolved" : "approval/resolved", params: {
      ...binding, appServerEpoch: "epoch", requestId: 41, reason: "client_response",
      ...(question ? { questionId: "original" } : { approvalId: "original", decision: "accept" }),
    } });
    expect(runtime.getSnapshot().interactionCount).toBe(0);
  });
}

test.each(["question/request", "approval/request"])("%s with conflicting task aliases cannot exhaust recovery", method => {
  const client = new FakeClient([]), buffered = bufferNotifications(client as never);
  try {
    for (let id = 0; id < 513; id++) client.emit({ id, method, params: {
      ...binding, thread_id: "another-task",
    } });
    expect(buffered.hasOverflowed()).toBe(false);
    const original = { id: 600, method, params: { ...binding } };
    client.emit(original);
    const delivered = vi.fn(); buffered.activate(delivered);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(original);
  } finally { buffered.cancel(); client.close(); }
});
