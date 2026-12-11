import { afterEach, expect, test, vi } from "vitest";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { bufferNotifications } from "./notificationBuffer";
import { selectorForInteraction } from "./interactions";
import type { JsonRecord } from "@/gateway/rpc";
import type { AsyncQuestionRecord } from "./types";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));
const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

const binding = { serverId: appServerId, threadId: "thread-1", turnId: "turn",
  appServerEpoch: "epoch", approvalId: "original" };
const approval = (availableDecisions: unknown) => ({ id: 41, method: "approval/request",
  params: { ...binding, action: { type: "command", command: "echo controlled" }, availableDecisions } });

for (const mode of ["live", "buffered"] as const) {
  test.each([[], {}, "accept", 7, false, ["approve"], ["accept", "approve"], ["accept", null]]
    .map(decisions => ({ decisions })))(
    `${mode}: invalid approval choices $decisions cannot reserve the original card or its corrected replay`,
    async ({ decisions }) => {
      const client = new FakeClient([]);
      client.respond = vi.fn(); client.respondError = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: binding.threadId,
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      client.emit({ method: "turn/started", params: { ...binding,
        turn: { id: binding.turnId, attemptId: "attempt", status: "running" } } });
      const observed = vi.fn(); runtime.subscribeProtocol(observed);
      let buffered: ReturnType<typeof bufferNotifications> | undefined;
      if (mode === "buffered") {
        runtime.unsubscribeRpc?.(); runtime.unsubscribeRpc = null;
        buffered = bufferNotifications(client as never);
      }
      client.emit(approval(decisions));
      if (buffered) runtime.attachBufferedClient(client as never, buffered);
      expect.soft(runtime.pendingInteractions).toEqual([]);
      expect.soft(observed).not.toHaveBeenCalled();
      expect(client.respond).not.toHaveBeenCalled();
      expect(client.respondError).not.toHaveBeenCalled();

      client.emit(approval(["decline"]));
      const pending = runtime.pendingInteractions[0]!;
      expect(pending).toMatchObject({ kind: "approval", requestId: 41,
        approvalId: binding.approvalId, availableDecisions: ["decline"] });
      expect(runtime.isInteractionActionable(pending)).toBe(true);
      runtime.respondApproval("decline", selectorForInteraction(pending));
      expect(client.respond).toHaveBeenCalledExactlyOnceWith(41, { decision: "decline" });
      client.emit({ method: "approval/resolved", params: { ...binding,
        requestId: 41, reason: "client_response", decision: "decline" } });
      expect(runtime.getSnapshot().interactionCount).toBe(0);
    },
  );
}

test.each([undefined, null, ["decline"], ["accept", "accept_for_session", "decline", "cancel"]]
  .map(decisions => ({ decisions })))(
  "valid or legacy omitted approval choices $decisions retain their original meaning", async ({ decisions }) => {
    const client = new FakeClient([]);
    taskRuntimeTestHelpers.setConnector(async () => client as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: binding.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    client.emit(approval(decisions));
    expect(runtime.pendingInteractions[0]).toMatchObject({ kind: "approval",
      availableDecisions: decisions ?? undefined });
  },
);

test.each(["resume", "reconnect"] as const)(
  "%s restores async questions despite invalid approval requests filling the old buffer", async mode => {
    const question: AsyncQuestionRecord = { questionId: "async-original", requestId: "request",
      threadId: binding.threadId, sourceTurnId: binding.turnId, toolCallId: "tool", revision: 1,
      createdAtMs: 1, status: "pending", questions: [{ id: "item", header: "Original",
        question: "Continue the original task?", options: [], multiSelect: false }] };
    class RecoveryClient extends FakeClient {
      calls: string[] = [];
      override respond = vi.fn();
      override respondError = vi.fn();
      override matchesRuntimeOwner(): boolean { return true; }
      override supportsExperimental(capability: string): boolean { return capability === "asyncUserQuestionsV1"; }
      override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
        this.calls.push(method);
        if (method === "asyncQuestion/list") return { threadId: binding.threadId, questions: [question] } as T;
        return super.request<T>(method, params);
      }
    }
    const events = [...Array.from({ length: 513 }, () => approval(["accept", "approve"])),
      { method: "asyncQuestion/changed", params: { threadId: binding.threadId, question } }];
    const original = new RecoveryClient([], mode === "resume" ? events : []);
    let current = original;
    taskRuntimeTestHelpers.setConnector(async () => current as never);
    const runtime = await TaskRuntime.resume({ profile, server, threadId: binding.threadId,
      profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
    runtimes.push(runtime);
    if (mode === "reconnect") {
      current = new RecoveryClient([], events);
      await runtime.reconnectNow();
    }
    await runtime.refreshAsyncQuestions();
    expect(runtime.getSnapshot()).toMatchObject({ connected: true, error: null, threadId: binding.threadId });
    expect(runtime.pendingInteractions).toEqual([]);
    expect(runtime.getAsyncQuestionSnapshot()).toMatchObject({ questions: [question], loading: false });
    expect(runtime.client).toBe(current);
    for (const client of new Set([original, current])) {
      expect(client.respond).not.toHaveBeenCalled();
      expect(client.respondError).not.toHaveBeenCalled();
      expect(client.calls.some(method => ["turn/start", "asyncQuestion/answer", "asyncQuestion/cancel"].includes(method))).toBe(false);
    }
  },
);
