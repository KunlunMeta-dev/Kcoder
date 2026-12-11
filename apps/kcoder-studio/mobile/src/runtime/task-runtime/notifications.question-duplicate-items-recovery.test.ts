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

for (const mode of ["live", "buffered"] as const) {
  for (const [name, ids] of [
    ["duplicate explicit items", ["item", "item"]],
    ["legacy fallback collision", [undefined, "question-1"]],
    ["empty question list", []],
    ["null question list", null],
    ["object question list", {}],
  ] as const) {
    test(`${mode}: ${name} cannot retain an ambiguous card before its corrected replay`, async () => {
      const client = new FakeClient([]);
      client.respond = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn" };
      client.emit({ method: "turn/started", params: { ...binding,
        turn: { id: "turn", attemptId: "attempt", status: "running" } } });
      const observed = vi.fn();
      runtime.subscribeProtocol(observed);
      let buffered: ReturnType<typeof bufferNotifications> | undefined;
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
        buffered = bufferNotifications(client as never);
      }
      const emit = (itemIds: readonly (string | undefined)[], questions: unknown = itemIds.map((id, index) => ({ id, prompt: `Original question ${index + 1}`, options: [] }))) => client.emit({ id: 41, method: "question/request", params: {
        ...binding, appServerEpoch: "epoch", questionId: "original",
        questions,
      } });
      if (Array.isArray(ids)) emit(ids);
      else emit([], ids);
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.pendingInteractions).toEqual([]);
      expect(client.respond).not.toHaveBeenCalled();
      expect(observed).not.toHaveBeenCalled();

      emit(["first", "second"]);
      const pending = runtime.pendingInteractions[0]!;
      expect(pending).toMatchObject({ kind: "question", requestId: 41, questionId: "original",
        questions: [{ id: "first", prompt: "Original question 1" }, { id: "second", prompt: "Original question 2" }] });
      expect(runtime.isInteractionActionable(pending)).toBe(true);
      runtime.respondQuestions({ first: ["First answer"], second: ["Second answer"] }, selectorForInteraction(pending));
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, {
        answers: { first: { answers: ["First answer"] }, second: { answers: ["Second answer"] } },
      });
      client.emit({ method: "question/resolved", params: { ...binding,
        appServerEpoch: "epoch", requestId: 41, questionId: "original", reason: "client_response" } });
      expect(runtime.getSnapshot().interactionCount).toBe(0);
    });
  }
}
