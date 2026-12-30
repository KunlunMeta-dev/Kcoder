import { afterEach, expect, test, vi } from "vitest";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

for (const kind of ["question", "approval"] as const) {
  for (const locator of ["snapshot", "route"] as const) {
    test(`${kind}: a ${locator} workspace change cannot consume the original terminal receipt`, async () => {
      const client = new FakeClient([]);
      client.respond = vi.fn();
      taskRuntimeTestHelpers.setConnector(async () => client as never);
      const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
        profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
      runtimes.push(runtime);
      const binding = { serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn-1",
        appServerEpoch: "epoch-1", ...(kind === "question"
          ? { questionId: "question-41" } : { approvalId: "approval-41" }) };
      client.emit({ id: 41, method: `${kind}/request`, params: { ...binding,
        ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?" }] }
          : { action: { type: "command", command: "echo fixture" } }),
      } });
      const original = runtime.pendingInteractions[0]!;
      expect(original.owner.workspacePath).toBe("/workspace");
      const resolved = vi.fn();
      runtime.setInteractionLedgerObserver({ ownerFor: () => undefined, wasResolved: () => false,
        changed: vi.fn(), resolved });
      const setWorkspace = (path: string) => {
        if (locator === "snapshot") runtime.patch({ cwd: path });
        else runtime.reconnectContext!.threadCwd = path;
      };
      const receipt = { method: `${kind}/resolved`, params: { ...binding,
        requestId: 41, sequence: 42, reason: "client_response" } };
      setWorkspace("/replacement");

      client.emit(receipt);

      expect(runtime.pendingInteractions).toEqual([original]);
      expect(resolved).not.toHaveBeenCalled();
      expect(runtime.isInteractionActionable(original)).toBe(false);
      // Rejected scope must not reserve the real recovery receipt's sequence.
      // Equivalent spelling still identifies the original workspace.
      setWorkspace("/workspace/");
      client.emit(receipt);
      expect(runtime.pendingInteractions).toEqual([]);
      expect(runtime.getSnapshot()).toMatchObject({ interaction: null, interactionCount: 0 });
      expect(resolved).toHaveBeenCalledExactlyOnceWith(original);
      client.emit(receipt);
      expect(resolved).toHaveBeenCalledTimes(1);
      expect(client.respond).not.toHaveBeenCalled();
    });
  }
}
