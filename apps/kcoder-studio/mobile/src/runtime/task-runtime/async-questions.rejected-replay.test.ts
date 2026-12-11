import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { appServerId, FakeClient, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const original: AsyncQuestionRecord = {
  questionId: "question", requestId: "request", threadId: "thread-1",
  sourceTurnId: "source", toolCallId: "tool", revision: 1, createdAtMs: 1,
  status: "pending", questions: [{ id: "item", header: "Mode", question: "Which mode?",
    options: [], multiSelect: false }],
};
const settled: AsyncQuestionRecord = { ...original, revision: 2, status: "cancelled" };

class QuestionClient extends FakeClient {
  calls: string[] = [];
  read = async (): Promise<unknown> => ({ threadId: original.threadId, questions: [original] });
  constructor() { super([]); }
  override matchesRuntimeOwner(): boolean { return true; }
  override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push(method);
    return method === "asyncQuestion/list" ? await this.read() as T : super.request<T>(method, params);
  }
}

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const mode of ["live", "buffered"] as const) {
  test.each(["malformed", "conflicting source", "unknown question field"])(
    `${mode}: a %s update cannot consume a corrected recovery replay after readback fails`, async kind => {
      const client = new QuestionClient();
      taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: original.threadId,
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      await runtime.refreshAsyncQuestions();
      client.calls = [];
      client.read = async () => { throw new Error("Original task temporarily unavailable"); };
      const params = { serverId: appServerId, sequence: 42, threadId: original.threadId };
      const invalid = { method: "asyncQuestion/changed", params: { ...params,
        question: { ...settled, sourceTurnId: kind === "malformed" ? undefined
          : kind === "conflicting source" ? "foreign-source" : settled.sourceTurnId,
          ...(kind === "unknown question field" ? { unexpected: true } : {}) },
      } };
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.();
        runtime.unsubscribeRpc = null;
        const buffered = bufferNotifications(client as never);
        client.emit(invalid);
        runtime.attachBufferedClient(client as never, buffered);
      } else client.emit(invalid);
      await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [original],
        error: "Original task temporarily unavailable" });
      expect(runtime.canMutateAsyncQuestions()).toBe(false);

      let finish!: (value: unknown) => void;
      client.read = () => new Promise(resolve => { finish = resolve; });
      const valid = { method: "asyncQuestion/changed", params: { ...params, question: settled } };
      client.emit(valid);
      // The corrected event must be projected immediately, before its list read
      // settles. A failed earlier copy cannot permanently claim this sequence.
      expect.soft(runtime.getAsyncQuestionSnapshot().questions).toEqual([settled]);
      expect.soft(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
      client.emit(valid);
      expect.soft(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
      finish?.({ threadId: original.threadId, questions: [settled] });
      await vi.waitFor(() => expect(runtime.getAsyncQuestionSnapshot().loading).toBe(false));
      expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [settled], error: undefined });
      expect(runtime.canMutateAsyncQuestions()).toBe(true);
      client.emit(valid);
      expect(client.calls).toEqual(["asyncQuestion/list", "asyncQuestion/list"]);
    },
  );
}
