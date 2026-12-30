import { beforeEach, expect, test, vi } from "vitest";
import type { TaskRuntime } from "./core";
import { inspectTeamReview, submitTeamReview, checkTeamReview } from "./team-review";
import { verifyTeamDevice } from "@/gateway/http";
import { MobileRpcError } from "@/gateway/rpc";

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => storage.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: async (k: string) => {
      storage.delete(k);
    },
  },
}));
vi.mock("@/gateway/http", async (original) => ({
  ...(await original<object>()),
  verifyTeamDevice: vi.fn(),
}));
const ref = { threadId: "root", workId: "work", graphId: "graph" };
const view = { ...ref, graphRevision: 3, resultId: "a".repeat(64) };
const graph = {
  ...view,
  title: "Member review",
  state: "waiting_review",
  nodes: [{ nodeId: "n", workId: "member", sourceThreadId: "leaf", dependsOn: [] }],
  attempts: [{ nodeId: "n", attemptId: "first", state: "verified", generation: 1 }],
};
const result = { graph, outputs: [{ nodeId: "n", attemptId: "first", text: "Private evidence" }] };
const challenge = "a49aad3d-30b0-4540-a794-a9b235a121f2";
const requestId = "c69aad3d-30b0-4540-a794-a9b235a121f2";
const operation = { method: "team/review/record", requestId, graphId: ref.graphId, state: "accepted" };
function fixture() {
  const request = vi.fn();
  const data = {
    client: {
      request,
      supportsExperimental: () => true,
      getAppServerId: () => "server",
      isTransportOpen: () => true,
      matchesRuntimeOwner: () => true,
    },
    clientGeneration: 1,
    snapshot: { threadId: ref.threadId, connected: true, cwd: "/private/path" },
    reconnectContext: {
      profile: {
        id: "p",
        baseUrl: "https://test.invalid",
        authMode: "device",
        refreshToken: "private-credential",
        deviceId: "test-device",
        authorizationGeneration: "grant-a",
      },
      server: { id: "server", transport: "local" },
      profileActivationEpoch: 1,
      isCurrentInteractionOwner: () => true,
    },
  };
  const task = data as unknown as TaskRuntime;
  return { data, request, task, inspect: () => inspectTeamReview(task, view, () => true) };
}
beforeEach(() => {
  storage.clear();
  vi.resetAllMocks();
});
test("only an inspected, current approval is sent and acknowledgement clears the durable selector", async () => {
  const f = fixture();
  f.request
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ reviewChallenge: challenge })
    .mockImplementationOnce(async () => {
      expect([...storage.values()]).toEqual([requestId]);
      expect(JSON.stringify([...storage.entries()])).not.toContain("private");
      return { operation, graph: { ...graph, graphRevision: 4, state: "completed" } };
    });
  vi.mocked(verifyTeamDevice).mockResolvedValue(requestId);
  const approved = await f.inspect();
  expect(approved.outputs[0].text).toBe("Private evidence");
  await submitTeamReview(approved, "approve");
  expect(f.request.mock.calls.map((c) => c[0])).toEqual([
    "team/result/read",
    "team/review/challenge",
    "team/review/record",
  ]);
  expect(f.request.mock.calls.at(-1)?.[1]).toEqual({ ...view, action: "approve", requestId });
  expect(JSON.stringify(f.request.mock.calls)).not.toContain("private-credential");
  expect(storage.size).toBe(0);
  await expect(submitTeamReview(approved, "approve")).rejects.toThrow();
  expect(verifyTeamDevice).toHaveBeenCalledTimes(1);
});
test("a lost result reopens by operation id only and an unrelated completion cannot clear it", async () => {
  const f = fixture();
  f.request
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ reviewChallenge: challenge })
    .mockRejectedValueOnce(new MobileRpcError("lost"));
  vi.mocked(verifyTeamDevice).mockResolvedValue(requestId);
  await expect(submitTeamReview(await f.inspect(), "reject")).rejects.toThrow();
  expect(storage.size).toBe(1);
  const restored = fixture();
  restored.request
    .mockResolvedValueOnce({ operation: { ...operation, graphId: "different" } })
    .mockResolvedValueOnce({ operation });
  await expect(checkTeamReview(restored.task, ref, () => true)).rejects.toThrow();
  expect(storage.size).toBe(1);
  expect(await checkTeamReview(restored.task, ref, () => true)).toBe("confirmed");
  expect(storage.size).toBe(0);
  expect(restored.request.mock.calls.map((c) => c[0])).toEqual([
    "team/operation/read",
    "team/operation/read",
  ]);
});
test("review reads a complete 64 KiB UTF-8 report and rejects the next byte", async () => {
  const f = fixture();
  const report = "测".repeat(21845) + "!";
  const read = (text: string) => {
    f.request.mockResolvedValueOnce({ ...result, outputs: [{ ...result.outputs[0], text }] });
    return f.inspect();
  };
  expect((await read(report)).outputs[0].text).toBe(report);
  await expect(read(report + "!")).rejects.toThrow("TEAM_REPLY_INVALID");
  expect(verifyTeamDevice).not.toHaveBeenCalled();
});
test("partial, changed and foreign reviews cannot submit", async () => {
  for (const bad of [
    { ...result, outputs: [] },
    { ...result, graph: { ...graph, graphRevision: 4 } },
    { ...result, outputs: [{ ...result.outputs[0], attemptId: "other" }] },
    { ...result, operation: { ...operation, method: "team/integration/check" } },
  ]) {
    const f = fixture();
    f.request.mockResolvedValueOnce(bad);
    await expect(f.inspect()).rejects.toThrow();
    expect(f.request).toHaveBeenCalledTimes(1);
  }
  const f = fixture();
  f.request.mockResolvedValueOnce(result).mockResolvedValueOnce({ reviewChallenge: challenge });
  vi.mocked(verifyTeamDevice).mockImplementationOnce(async () => {
    f.data.clientGeneration++;
    return requestId;
  });
  await expect(submitTeamReview(await f.inspect(), "approve")).rejects.toThrow();
  expect(storage.size).toBe(0);
  expect(f.request).toHaveBeenCalledTimes(2);
});
