import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const kind of ["question", "approval"] as const) {
  test.each(["pending", "unknown", "failed"] as const)(
    `${kind}: an older receipt read cannot replace the latest %s recovery`, async latestStatus => {
      const client = new FakeClient([]);
      const originalRequest = client.request.bind(client);
      const reads: Array<{ resolve(status: string): void; reject(error: Error): void }> = [];
      client.supportsExperimental = capability => capability === "interactionStatusReadV1";
      client.respond = vi.fn();
      client.request = async <T,>(method: string, params: JsonRecord = {}): Promise<T> => {
        if (method !== "interaction/status/read") return originalRequest<T>(method, params);
        return new Promise<T>((resolve, reject) => {
          reads.push({ resolve: status => resolve({ ...params, status } as T), reject });
        });
      };
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      client.emit({ id: 41, method: `${kind}/request`, params: {
        serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn-1", appServerEpoch: "epoch-1",
        ...(kind === "question"
          ? { questionId: "question-41", questions: [{ id: "item", prompt: "Continue?", options: [] }] }
          : { approvalId: "approval-41", action: { type: "command", command: "echo fixture" } }),
      } });
      const older = runtime.reconcilePendingInteractions(true);
      const newer = runtime.reconcilePendingInteractions(true);
      expect(reads).toHaveLength(2);
      if (latestStatus === "failed") reads[1]!.reject(new Error("Latest read failed"));
      else reads[1]!.resolve(latestStatus);
      await newer;
      if (latestStatus === "pending") reads[0]!.reject(new Error("Older read lost its receipt"));
      else reads[0]!.resolve("pending");
      await older;
      const interaction = runtime.pendingInteractions[0]!;
      expect(interaction.owner.status).toBe(latestStatus === "failed" ? "unknown" : latestStatus);
      expect(runtime.isInteractionActionable(interaction)).toBe(latestStatus === "pending");
      expect(client.respond).not.toHaveBeenCalled();
    },
  );
}
