import { initLocale } from "@/i18n";
import { gatewaySessionExpired } from "@/gateway/http";
import type { JsonRecord } from "@/gateway/rpc";
import { MobileRpcError } from "@/gateway/rpc";
import type { ThreadMessage } from "@/gateway/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTaskRuntimeAsyncStorage } from "@/test/task-runtime-async-storage-fixture";
import { TaskRuntime, taskRuntimeTestHelpers } from "./task-runtime";
import {
  FakeClient,
  appServerId,
  profile,
  server,
} from "./task-runtime/fixture.test-support";
vi.mock("@/gateway/http", () => ({
  ensureGatewayAuthorization: vi.fn(async () => {}),
  gatewaySessionExpired: vi.fn(async () => false),
}));
vi.mock("@react-native-async-storage/async-storage", async () => {
  const { taskRuntimeAsyncStorage } = await import("@/test/task-runtime-async-storage-fixture");
  return { default: taskRuntimeAsyncStorage };
});
beforeEach(() => {
  initLocale("zh-CN");
  resetTaskRuntimeAsyncStorage();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.mocked(gatewaySessionExpired).mockResolvedValue(false);
});
afterEach(() => {
  vi.restoreAllMocks();
  taskRuntimeTestHelpers.resetConnector();
  vi.useRealTimers();
});
describe("TaskRuntime failed-attempt continuation", () => {
  const providerFailure = { category: "network_error", recovery_action: "diagnose_only", retryable: true, resume_safe: true } as const;
  const initial = (): ThreadMessage[] => [
    {
      id: "user-original",
      role: "user",
      turnId: "turn-1",
      content: "Original request",
      timestampMs: 1,
    },
    {
      id: "failure-original",
      role: "assistant",
      turnId: "turn-1",
      attemptId: "turn-1",
      status: "failed",
      content: "original partial",
      error: "fixture outage",
      providerFailure,
      timestampMs: 2,
    },
  ];
  const modern = (client: FakeClient) =>
    Object.assign(client, {
      supportsExperimental: (name: string) =>
        [
          "failedTurnContinuationV1",
          "turnRetryOperationV1",
          "turnAttemptRetryV1",
          "turnReceiptsV1",
        ].includes(name),
    });
  it("does not start a new turn after a retryable automatic peer failure", async () => {
    const rows = initial();
    rows[1] = { ...rows[1]!, turnId: "peer-2-12345678-1234-1234-1234-123456789abc", attemptId: "opaque",
      providerFailure: { ...providerFailure, resume_safe: false } };
    const client = modern(new FakeClient(rows));
    const request = vi.spyOn(client, "request");
    taskRuntimeTestHelpers.setConnector(vi.fn(async () => client as never) as never);
    const task = await TaskRuntime.resume({ profile, server, threadId: "thread-1", cwd: "/workspace" });
    try {
      expect(task.continuationState("failure-original").allowed).toBe(false);
      await expect(task.continueFailed("failure-original")).rejects.toThrow(/其他会话/);
      await expect(task.continueFailed("failure-original", true)).rejects.toThrow(/其他会话/);
      expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
    } finally { task.close(); }
  });
  it("rejects runtime-only failures before dispatching a provider continuation", async () => {
    const rows = initial();
    rows[1] = { ...rows[1]!, providerFailure: undefined, errorType: "local_runtime_error" };
    const client = modern(new FakeClient(rows));
    const request = vi.spyOn(client, "request");
    taskRuntimeTestHelpers.setConnector(vi.fn(async () => client as never) as never);
    const task = await TaskRuntime.resume({ profile, server, threadId: "thread-1", cwd: "/workspace" });
    expect(task.continuationState("failure-original").allowed).toBe(false);
    await expect(task.continueFailed("failure-original")).rejects.toThrow();
    expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
    task.close();
  });
  it.each(["kcoder", "kworker"] as const)("continues a %s desktop attempt without pretending to support its renderer", async studioWorkMode => {
    const rows = initial();
    rows[1] = { ...rows[1]!, continuation: { allowed: true, requiredPresentation: { version: 1, studioWorkMode, inlineWidgets: true } } };
    const client = modern(new FakeClient(rows));
    const original = client.request.bind(client);
    client.request = async <T>(method: string, params: JsonRecord = {}): Promise<T> =>
      method === "turn/start" ? { turn: { id: "turn-1", attemptId: "continued", status: "running" } } as T : original<T>(method, params);
    const request = vi.spyOn(client, "request");
    taskRuntimeTestHelpers.setConnector(vi.fn(async () => client as never) as never);
    const task = await TaskRuntime.resume({ profile, server, threadId: "thread-1", cwd: "/workspace" });
    expect(task.continuationState("failure-original")).toMatchObject({ allowed: true, unknown: false });
    await task.continueFailed("failure-original");
    const starts = request.mock.calls.filter(([method]) => method === "turn/start");
    expect(starts).toHaveLength(1);
    expect(starts[0]?.[1]).toMatchObject({ input: [], retryFromTurnId: "turn-1", retryFromAttemptId: "turn-1" });
    expect(starts[0]?.[1]).not.toHaveProperty("clientPresentation");
    expect(task.getSnapshot().error).toBeNull();
    task.close();
  });
  it("honors a legacy server's refusal without writing a global error", async () => {
    const rows = initial();
    rows[1] = { ...rows[1]!, continuation: { allowed: false, requiredPresentation: { version: 1, studioWorkMode: "kcoder", inlineWidgets: true } } };
    const client = modern(new FakeClient(rows));
    const request = vi.spyOn(client, "request");
    taskRuntimeTestHelpers.setConnector(vi.fn(async () => client as never) as never);
    const task = await TaskRuntime.resume({ profile, server, threadId: "thread-1", cwd: "/workspace" });
    expect(task.continuationState("failure-original").allowed).toBe(false);
    await expect(task.continueFailed("failure-original")).rejects.toThrow(/服务器/);
    expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
    expect(task.getSnapshot().error).toBeNull();
    task.close();
  });
  it("reads missing live recovery requirements and keeps rejection on the original card", async () => {
    const client = modern(new FakeClient(initial()));
    const original = client.request.bind(client);
    let reads = 0;
    client.request = async <T>(method: string, params: JsonRecord = {}): Promise<T> => {
      const result = await original<T>(method, params);
      if (method === "thread/read" && ++reads > 1) {
        const page = result as { messages: ThreadMessage[] };
        page.messages = page.messages.map(row => row.attemptId ? { ...row, continuation: { allowed: false,
          requiredPresentation: { version: 1, studioWorkMode: "kworker", inlineWidgets: false } } } : row);
      }
      return result;
    };
    const request = vi.spyOn(client, "request");
    taskRuntimeTestHelpers.setConnector(vi.fn(async () => client as never) as never);
    const task = await TaskRuntime.resume({ profile, server, threadId: "thread-1", cwd: "/workspace" });
    await expect(task.continueFailed("failure-original")).rejects.toThrow("FAILED_TURN_PRESENTATION_MISMATCH");
    expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
    expect(task.getSnapshot().error).toBeNull();
    expect(task.getSnapshot().messages.find(row => row.id === "failure-original")?.continuationError).toBe("FAILED_TURN_PRESENTATION_MISMATCH");
    expect(task.continuationState("failure-original").allowed).toBe(false);
    task.close();
  });
  it("does not resend input and preserves separate failures across repeated continuations and late acknowledgements", async () => {
    const client = modern(new FakeClient(initial()));
    const original = client.request.bind(client);
    let count = 0;
    const requests: JsonRecord[] = [];
    client.request = async <T>(
      method: string,
      params: JsonRecord = {},
    ): Promise<T> => {
      if (method !== "turn/start") return original<T>(method, params);
      requests.push(params);
      count++;
      const attemptId = `continued-${count}`;
      const context = {
        serverId: appServerId,
        threadId: "thread-1",
        turnId: "turn-1",
      };
      client.emit({
        method: "turn/started",
        params: {
          ...context,
          sequence: count * 3,
          attemptId,
          turn: { id: "turn-1", attemptId },
        },
      });
      client.emit({
        method: "item/delta",
        params: {
          ...context,
          sequence: count * 3 + 1,
          delta: { text: `attempt ${count} text` },
        },
      });
      client.emit({
        method: "turn/completed",
        params: {
          ...context,
          sequence: count * 3 + 2,
          turn: {
            id: "turn-1",
            attemptId,
            status: count === 1 ? "failed" : "completed",
          },
          ...(count === 1 ? { error: { message: "second outage", details: providerFailure } } : {}),
        },
      });
      return { turn: { id: "turn-1", attemptId, status: "running" } } as T;
    };
    taskRuntimeTestHelpers.setConnector(
      vi.fn(async () => client as never) as never,
    );
    const task = await TaskRuntime.resume({
      profile,
      server,
      threadId: "thread-1",
      cwd: "/workspace",
    });
    await task.continueFailed("failure-original");
    expect(task.getSnapshot().running).toBe(false);
    const nextFailure = task
      .getSnapshot()
      .messages.find((item) => item.attemptId === "continued-1")!;
    expect(nextFailure.status).toBe("failed");
    await task.continueFailed(nextFailure.id);
    expect(requests).toHaveLength(2);
    expect(
      requests.every(
        (request) =>
          Array.isArray(request.input) &&
          request.input.length === 0 &&
          !("model" in request),
      ),
    ).toBe(true);
    expect(requests[1]).toMatchObject({
      retryFromTurnId: "turn-1",
      retryFromAttemptId: "continued-1",
    });
    expect(
      task.getSnapshot().messages.filter((item) => item.role === "user"),
    ).toHaveLength(1);
    expect(
      task.getSnapshot().messages.find((item) => item.id === "failure-original")
        ?.content,
    ).toBe("original partial");
    expect(
      task.getSnapshot().messages.filter((item) => item.status === "failed"),
    ).toHaveLength(2);
    expect(task.getSnapshot().running).toBe(false);
    task.close();
  });

  it("refuses old servers without executing any mutation", async () => {
    const client = new FakeClient(initial());
    const request = vi.spyOn(client, "request");
    taskRuntimeTestHelpers.setConnector(
      vi.fn(async () => client as never) as never,
    );
    const task = await TaskRuntime.resume({
      profile,
      server,
      threadId: "thread-1",
    });
    request.mockClear();
    await expect(task.continueFailed("failure-original")).rejects.toThrow(
      "升级",
    );
    expect(request).not.toHaveBeenCalled();
    task.close();
  });

  it("queries ambiguous acceptance and keeps uncertainty read-only", async () => {
    const history = initial();
    const client = modern(new FakeClient(history));
    const original = client.request.bind(client);
    let starts = 0,
      queries = 0;
    client.request = async <T>(
      method: string,
      params: JsonRecord = {},
    ): Promise<T> => {
      if (method === "turn/start") {
        starts++;
        throw new MobileRpcError("lost response");
      }
      if (method === "turn/receipt/read") {
        queries++;
        if (queries === 1) return { receipt: null } as T;
        history[1].continuedByAttemptId = "recovered";
        history.push({
          id: "done",
          role: "assistant",
          turnId: "turn-1",
          content: "restored completion",
          status: "completed",
          timestampMs: 3,
        });
        return {
          receipt: {
            threadId: "thread-1",
            turnId: "turn-1",
            attemptId: "recovered",
            status: "completed",
          },
        } as T;
      }
      return original<T>(method, params);
    };
    taskRuntimeTestHelpers.setConnector(
      vi.fn(async () => client as never) as never,
    );
    const task = await TaskRuntime.resume({
      profile,
      server,
      threadId: "thread-1",
    });
    await expect(task.continueFailed("failure-original")).rejects.toThrow(
      "未知",
    );
    expect(task.continuationState("failure-original").unknown).toBe(true);
    const pending = task.getSnapshot().messages.find(item => item.id === "failure-original")!;
    pending.continuation = { allowed: false, requiredPresentation: { version: 1, studioWorkMode: "kworker", inlineWidgets: true } };
    expect(task.continuationState("failure-original").allowed).toBe(true);
    await expect(task.send("new work")).rejects.toThrow("先核对执行状态");
    expect(starts).toBe(1);
    await task.continueFailed("failure-original");
    expect(starts).toBe(1);
    expect(queries).toBe(2);
    expect(task.getSnapshot().running).toBe(false);
    expect(
      task
        .getSnapshot()
        .messages.some((item) => item.content === "restored completion"),
    ).toBe(true);
    task.close();
  });
});
