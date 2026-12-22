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

const invalidOptions = [
  [{ label: "\u0085", value: "yes" }], [{ label: "Yes", value: "\u0085" }],
  null, {}, [null], ["Yes"], [{}],
  [{ label: 7, value: "yes" }], [{ label: " ", value: "yes" }],
  [{ label: "\ud800", value: "yes" }],
  [{ label: "Yes", value: null }], [{ label: "Yes", value: "" }],
  [{ label: "Yes", value: "\udfff" }],
];

for (const mode of ["live", "buffered"] as const) {
  test.each(invalidOptions.map(options => [options]))(
    `${mode}: unusable choices %j cannot replace the original question or block its corrected replay`,
    async options => {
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
      const emit = (choices: unknown) => client.emit({ id: 41, method: "question/request", params: {
        ...binding, appServerEpoch: "epoch", questionId: "original", questions: [
          { id: "item", prompt: "Keep the original file?", options: choices, allowsFreeform: false },
        ],
      } });
      emit(options);
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect(runtime.pendingInteractions).toEqual([]);
      expect(observed).not.toHaveBeenCalled();
      expect(client.respond).not.toHaveBeenCalled();

      emit([{ label: "Keep", value: "keep" }]);
      const pending = runtime.pendingInteractions[0]!;
      expect(observed).toHaveBeenCalledOnce();
      expect(pending).toMatchObject({ kind: "question", requestId: 41, questionId: "original",
        questions: [{ id: "item", options: [{ label: "Keep", value: "keep" }], allowsFreeform: false }] });
      expect(runtime.isInteractionActionable(pending)).toBe(true);
      runtime.respondQuestions({ item: ["keep"] }, selectorForInteraction(pending));
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, {
        answers: { item: { answers: ["keep"] } },
      });
      client.emit({ method: "question/resolved", params: { ...binding,
        appServerEpoch: "epoch", requestId: 41, questionId: "original", reason: "client_response" } });
      expect(runtime.getSnapshot().interactionCount).toBe(0);
    },
  );
}

test.each([
  [undefined, []], [[], []],
  [[{ label: "\uFEFF", value: "\uFEFF" }], [{ label: "\uFEFF", value: "\uFEFF" }]],
  [[{ label: "Keep" }], [{ label: "Keep", value: "Keep" }]],
  [[{ value: "keep" }], [{ label: "keep", value: "keep" }]],
  [[{ label: "Keep", value: "keep" }], [{ label: "Keep", value: "keep" }]],
])("retains usable legacy choices %j", async (options, expected) => {
  const client = new FakeClient([]);
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  client.emit({ id: 41, method: "question/request", params: {
    serverId: appServerId, threadId: "thread-1", turnId: "turn",
    appServerEpoch: "epoch", questionId: "original", questions: [
      { id: "item", prompt: "Keep the original file?", options },
    ],
  } });
  expect(runtime.pendingInteractions[0]).toMatchObject({
    kind: "question", questions: [{ id: "item", options: expected }],
  });
});

test.each([{ id: "\u0085" }, { prompt: "\u0085" }, { question: "\u0085" }])(
  "Unicode blank question data %j cannot retain the original waiter", async fields => {
    const client = new FakeClient([]);
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    const emit = (fields: Record<string, unknown>) => client.emit({ id: 41, method: "question/request", params: {
      serverId: appServerId, threadId: "thread-1", turnId: "turn", appServerEpoch: "epoch",
      questionId: "original", questions: [{ id: "item", prompt: "Which mode?", options: [], ...fields }],
    } });
    emit(fields);
    expect(runtime.pendingInteractions).toEqual([]);
    emit({});
    expect(runtime.pendingInteractions).toHaveLength(1);
  },
);

test("valid Unicode item, prompt and value retain their exact answer binding", async () => {
  const client = new FakeClient([]);
  client.respond = vi.fn();
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
  runtimes.push(runtime);
  client.emit({ id: 41, method: "question/request", params: {
    serverId: appServerId, threadId: "thread-1", turnId: "turn", appServerEpoch: "epoch", questionId: "original",
    questions: [{ id: "\uFEFF", prompt: "\uFEFF", options: [{ label: "\uFEFF", value: "\uFEFF" }] }],
  } });
  const pending = runtime.pendingInteractions[0]!;
  expect(pending).toMatchObject({ questions: [{ id: "\uFEFF", prompt: "\uFEFF",
    options: [{ label: "\uFEFF", value: "\uFEFF" }] }] });
  runtime.respondQuestions({ "\uFEFF": ["\uFEFF"] }, selectorForInteraction(pending));
  expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, { answers: { "\uFEFF": { answers: ["\uFEFF"] } } });
});
