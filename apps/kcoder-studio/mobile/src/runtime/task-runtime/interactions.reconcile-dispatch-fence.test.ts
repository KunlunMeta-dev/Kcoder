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

async function fixture(kind: "question" | "approval") {
  const client = new FakeClient([]);
  const originalRequest = client.request.bind(client);
  const reads = vi.fn((params: JsonRecord) => ({ ...params, status: "pending" }));
  client.respond = vi.fn();
  client.respondError = vi.fn();
  client.supportsExperimental = capability => capability === "interactionStatusReadV1";
  client.request = async <T,>(method: string, params: JsonRecord = {}): Promise<T> =>
    method === "interaction/status/read" ? reads(params) as T : originalRequest<T>(method, params);
  let authorized = true;
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const runtime = await TaskRuntime.resume({ profile, server, threadId: "thread-1",
    profileActivationEpoch: 1, isCurrentInteractionOwner: () => authorized });
  runtimes.push(runtime);
  client.emit({ id: 41, method: `${kind}/request`, params: {
    serverId: client.getAppServerId(), threadId: "thread-1", turnId: "turn-1", appServerEpoch: "epoch-1",
    ...(kind === "question"
      ? { questionId: "question-41", questions: [{ id: "item", prompt: "Continue?", options: [] }] }
      : { approvalId: "approval-41", action: { type: "command", command: "echo fixture" } }),
  } });
  return { client, runtime, reads, revoke: () => { authorized = false; } };
}

for (const kind of ["question", "approval"] as const) {
  for (const observer of ["subscriber", "ledger"] as const) {
    test.each(["revoke", "replace", "disconnect", "reconnect", "close"] as const)(
      `${kind}: ${observer} cannot dispatch an old receipt read after %s`, async change => {
        const f = await fixture(kind);
        const original = f.runtime.pendingInteractions[0]!;
        let changed = false;
        const invalidate = () => {
          if (changed || f.runtime.pendingInteractions[0]?.owner.status !== "unknown") return;
          changed = true;
          if (change === "revoke") f.revoke();
          else if (change === "replace") f.runtime.attachClient(new FakeClient([]) as never);
          else if (change === "disconnect") f.client.close();
          else if (change === "reconnect") f.runtime.reconnecting = true;
          else f.runtime.close();
        };
        const stop = observer === "subscriber" ? f.runtime.subscribe(invalidate) : () => {};
        if (observer === "ledger") f.runtime.setInteractionLedgerObserver({
          ownerFor: () => undefined, wasResolved: () => false, changed: invalidate, resolved: vi.fn(),
        });

        await f.runtime.reconcilePendingInteractions(true);

        stop();
        expect(changed).toBe(true);
        expect(f.reads).not.toHaveBeenCalled();
        expect(f.client.respond).not.toHaveBeenCalled();
        expect(f.client.respondError).not.toHaveBeenCalled();
        if (!f.runtime.disposed) {
          expect(f.runtime.pendingInteractions).toHaveLength(1);
          expect(f.runtime.pendingInteractions[0]).toMatchObject({ requestId: original.requestId,
            owner: { status: "unknown" } });
        }
      },
    );
  }

  test(`${kind}: an unchanged owner can explicitly reconcile and answer its pending request`, async () => {
    const f = await fixture(kind);
    await f.runtime.reconcilePendingInteractions(true);
    expect(f.reads).toHaveBeenCalledOnce();
    expect(f.runtime.isInteractionActionable(f.runtime.pendingInteractions[0]!)).toBe(true);
    expect(f.runtime.pendingInteractions[0]!.owner.status).toBe("pending");
    expect(f.client.respond).not.toHaveBeenCalled();
    if (kind === "question") f.runtime.respondQuestions({ item: ["explicit answer"] });
    else f.runtime.respondApproval("accept");
    expect(f.client.respond).toHaveBeenCalledExactlyOnceWith(41, kind === "question"
      ? { answers: { item: { answers: ["explicit answer"] } } } : { decision: "accept" });
  });
}
