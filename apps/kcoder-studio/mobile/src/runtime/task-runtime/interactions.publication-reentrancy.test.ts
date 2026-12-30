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
  for (const phase of ["enqueue", "reconcile"] as const) {
    for (const replacement of [false, true]) {
      test(`${kind}: ${phase} publication cannot notify a removed card or its replacement (replacement=${replacement})`, async () => {
        const client = new FakeClient([]);
        const request = client.request.bind(client);
        client.supportsExperimental = capability => capability === "interactionStatusReadV1";
        client.request = async (method, params = {}) => method === "interaction/status/read"
          ? { ...params, status: "pending" } as never : request(method, params);
        client.respond = vi.fn(); client.respondError = vi.fn();
        taskRuntimeTestHelpers.setConnector(async () => client as never);
        const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
          profileActivationEpoch: 1, isCurrentInteractionOwner: () => true });
        runtimes.push(runtime);
        const binding = { serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn-1", appServerEpoch: "epoch" };
        const emitRequest = (id: number) => client.emit({ id, method: `${kind}/request`, params: {
          ...binding, [`${kind}Id`]: `${kind}-${id}`,
          ...(kind === "question" ? { questions: [{ id: "item", prompt: "Continue?", options: [] }] }
            : { action: { type: "command", command: "echo fixture" } }),
        } });
        if (phase === "reconcile") emitRequest(41);
        const changed = vi.fn(), resolved = vi.fn();
        runtime.setInteractionLedgerObserver({ ownerFor: () => undefined, wasResolved: () => false, changed, resolved });
        changed.mockClear();
        let settled = false;
        const unsubscribe = runtime.subscribe(() => {
          const original = runtime.pendingInteractions.find(item => item.requestId === 41);
          if (settled || !original || phase === "reconcile" && original.owner.status !== "unknown") return;
          settled = true;
          client.emit({ method: `${kind}/resolved`, params: { ...binding,
            requestId: 41, [`${kind}Id`]: `${kind}-41`, reason: "answered" } });
          if (replacement) emitRequest(42);
        });
        if (phase === "enqueue") expect(() => emitRequest(41)).not.toThrow();
        else await expect(runtime.reconcilePendingInteractions(true)).resolves.toBeUndefined();
        unsubscribe();
        expect(settled).toBe(true);
        expect(resolved).toHaveBeenCalledOnce();
        expect(runtime.pendingInteractions.map(item => item.requestId)).toEqual(replacement ? [42] : []);
        expect(changed.mock.calls.map(([item]) => item.requestId)).toEqual(replacement ? [42] : []);
        expect(client.respond).not.toHaveBeenCalled();
        expect(client.respondError).not.toHaveBeenCalled();
        if (replacement) {
          expect(runtime.isInteractionActionable(runtime.pendingInteractions[0]!)).toBe(true);
          if (kind === "question") runtime.respondQuestions({ item: ["Explicit replacement answer"] });
          else runtime.respondApproval("accept");
          expect(client.respond).toHaveBeenCalledExactlyOnceWith(42, kind === "question"
            ? { answers: { item: { answers: ["Explicit replacement answer"] } } } : { decision: "accept" });
        }
      });
    }
  }
}
