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

for (const mode of ["live", "buffered"]) {
  test.each([
    { name: "legacy", fields: { question: "Which original file should be retained?" }, expected: "Which original file should be retained?" },
    { name: "canonical", fields: { prompt: "Which original file?" }, expected: "Which original file?" },
    { name: "canonical precedence", fields: { prompt: "Canonical question", question: "Legacy question" }, expected: "Canonical question" },
    { name: "omitted legacy content", fields: {}, expected: "请选择" },
  ])(`${mode}: $name preserves the original prompt and answer binding`, async ({ fields, expected }) => {
    const client = new FakeClient([]);
    client.respond = vi.fn();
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
    client.emit({ method: "turn/started", params: { ...binding,
      turn: { id: "turn", attemptId: "attempt", status: "running" } } });
    client.emit({ id: 41, method: "question/request", params: { ...binding,
      appServerEpoch: "epoch", questionId: "original", questions: [
        { id: "item", header: "Original", ...fields, options: [] },
      ] } });
    if (buffered) runtime.attachBufferedClient(client as never, buffered);
    const pending = runtime.pendingInteractions[0];
    expect(pending).toMatchObject({ kind: "question", requestId: 41, questionId: "original",
      questions: [{ id: "item", prompt: expected }] });
    expect(runtime.isInteractionActionable(pending!)).toBe(true);
    runtime.respondQuestions({ item: ["Keep the original"] }, selectorForInteraction(pending!));
    expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, {
      answers: { item: { answers: ["Keep the original"] } },
    });
    client.emit({ method: "question/resolved", params: { ...binding,
      appServerEpoch: "epoch", requestId: 41, questionId: "original", reason: "client_response" } });
    expect(runtime.getSnapshot().interactionCount).toBe(0);

    // Restoring the same answered question must not change its displayed prompt
    // when an older producer retained both canonical and legacy fields.
    runtime.close();
    const restoredClient = new FakeClient([{ id: "answered-message", turnId: "turn", role: "assistant",
      content: "", timestampMs: 1, blocks: [{ id: "answered-question", type: "tool",
        tool_name: "request_user_input", status: "done", render_payload: {
          kind: "request_user_input", questions: [{ id: "item", header: "Original", ...fields }],
          response: { answers: { item: { answers: ["Keep the original"] } } },
        } }] }]);
    taskRuntimeTestHelpers.setConnector(async () => restoredClient as never);
    const restored = await TaskRuntime.resume({ profile, server, threadId: "thread-1" });
    runtimes.push(restored);
    const summary = restored.getSnapshot().messages[0]?.interactionSummaries?.[0];
    expect(summary).toMatchObject({ id: "item", answers: ["Keep the original"] });
    // Missing historical content remains absent; it is not an active prompt.
    expect(summary?.prompt).toBe(Object.keys(fields).length ? expected : undefined);
  });
}
