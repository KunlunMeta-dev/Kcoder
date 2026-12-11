import { afterEach, expect, test, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";
import { selectorForInteraction } from "./interactions";
import { TaskRuntimeRegistry } from "./registry";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const runtimes: TaskRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach(runtime => runtime.close());
  taskRuntimeTestHelpers.resetConnector();
});

async function fixture(kind: "question" | "approval" = "question") {
  const client = new FakeClient([]);
  const originalRequest = client.request.bind(client);
  const reads = vi.fn(async (params: JsonRecord): Promise<unknown> => ({ ...params, status: "pending" }));
  client.respond = vi.fn();
  client.respondError = vi.fn();
  client.supportsExperimental = capability => capability === "interactionStatusReadV1";
  client.request = async <T,>(method: string, params: JsonRecord = {}): Promise<T> =>
    method === "interaction/status/read" ? await reads(params) as T : originalRequest<T>(method, params);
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
  expect(runtime.pendingInteractions).toHaveLength(1);
  return { client, runtime, reads };
}

function changeWorkspace(runtime: TaskRuntime, locator: "snapshot" | "route", path = "/replacement") {
  if (locator === "snapshot") runtime.patch({ cwd: path });
  else runtime.reconnectContext!.threadCwd = path;
}

for (const locator of ["snapshot", "route"] as const) {
  for (const observer of ["subscriber", "ledger"] as const) {
    test.each(["answer", "cancel", "approval"] as const)(
      `${observer}: ${locator} rebind during %s publication cannot send through the original socket`, async action => {
        const f = await fixture(action === "approval" ? "approval" : "question");
        let changed = false;
        const invalidate = () => {
          if (changed || !f.runtime.pendingInteractions[0]?.responding) return;
          changed = true;
          changeWorkspace(f.runtime, locator);
        };
        const stop = observer === "subscriber" ? f.runtime.subscribe(invalidate) : () => {};
        if (observer === "ledger") f.runtime.setInteractionLedgerObserver({
          ownerFor: () => undefined, wasResolved: () => false, changed: invalidate, resolved: vi.fn(),
        });
        const respond = () => action === "answer" ? f.runtime.respondQuestions({ item: ["original answer"] })
          : action === "cancel" ? f.runtime.cancelQuestions() : f.runtime.respondApproval("accept");

        expect(respond).toThrow(/原连接已失效/);

        stop();
        expect(changed).toBe(true);
        expect(f.client.respond).not.toHaveBeenCalled();
        expect(f.client.respondError).not.toHaveBeenCalled();
        expect(f.runtime.pendingInteractions).toHaveLength(1);
        expect(f.runtime.pendingInteractions[0]!.responding).toBe(false);
        // A failed dispatch cannot authorize the same old card on a second click.
        expect(f.runtime.isInteractionActionable(f.runtime.pendingInteractions[0]!)).toBe(false);
        respond();
        expect(f.client.respond).not.toHaveBeenCalled();
        expect(f.client.respondError).not.toHaveBeenCalled();
      },
    );
  }

  test(`${locator} rebind while publishing recovery state cannot dispatch a receipt read`, async () => {
    const f = await fixture();
    let changed = false;
    const stop = f.runtime.subscribe(() => {
      if (changed || f.runtime.pendingInteractions[0]?.owner.status !== "unknown") return;
      changed = true;
      changeWorkspace(f.runtime, locator);
    });

    await f.runtime.reconcilePendingInteractions(true);

    stop();
    expect(changed).toBe(true);
    expect(f.reads).not.toHaveBeenCalled();
    expect(f.runtime.pendingInteractions[0]!.owner.status).toBe("unknown");
    expect(f.client.respond).not.toHaveBeenCalled();
    expect(f.client.respondError).not.toHaveBeenCalled();
  });

  test.each(["pending", "resolved"] as const)(
    `${locator} rebind cannot apply a delayed %s receipt to the retained card`, async status => {
      const f = await fixture();
      let complete!: (value: unknown) => void;
      f.reads.mockImplementation(params => new Promise(resolve => {
        complete = value => resolve({ ...params, status: value });
      }));
      const pending = f.runtime.reconcilePendingInteractions(true);
      expect(f.reads).toHaveBeenCalledOnce();
      changeWorkspace(f.runtime, locator);
      complete(status);

      await pending;

      expect(f.runtime.pendingInteractions).toHaveLength(1);
      expect(f.runtime.pendingInteractions[0]!.owner.status).toBe("unknown");
      expect(f.client.respond).not.toHaveBeenCalled();
      expect(f.client.respondError).not.toHaveBeenCalled();
    },
  );
}

test("an existing card cannot acquire a new workspace before dispatch or recovery", async () => {
  const f = await fixture();
  changeWorkspace(f.runtime, "snapshot");
  changeWorkspace(f.runtime, "route");
  expect(() => f.runtime.respondQuestions({ item: ["old draft"] },
    selectorForInteraction(f.runtime.pendingInteractions[0]!))).toThrow();
  await f.runtime.reconcilePendingInteractions(true);
  expect(f.reads).not.toHaveBeenCalled();
  expect(f.runtime.pendingInteractions[0]!.owner.status).toBe("unknown");
  changeWorkspace(f.runtime, "snapshot", "/workspace");
  changeWorkspace(f.runtime, "route", "/workspace");
  await f.runtime.reconcilePendingInteractions(true);
  f.runtime.respondQuestions({ item: ["original workspace"] });
  expect(f.client.respond).toHaveBeenCalledExactlyOnceWith(41,
    { answers: { item: { answers: ["original workspace"] } } });
});

test("late ledger registration preserves the original workspace when the old owner omits it", async () => {
  const f = await fixture();
  const { workspacePath: _workspacePath, ...owner } = f.runtime.pendingInteractions[0]!.owner;
  changeWorkspace(f.runtime, "snapshot");
  f.runtime.setInteractionLedgerObserver({ ownerFor: () => owner, wasResolved: () => false,
    changed: vi.fn(), resolved: vi.fn() });
  expect(f.runtime.pendingInteractions[0]!.owner.workspacePath).toBe("/workspace");
  expect(() => f.runtime.respondQuestions({ item: ["old draft"] },
    selectorForInteraction(f.runtime.pendingInteractions[0]!))).toThrow();
  await f.runtime.reconcilePendingInteractions(true);
  expect(f.reads).not.toHaveBeenCalled();
  expect(f.client.respond).not.toHaveBeenCalled();
});

test("the inbox retains the original workspace through status publication and re-registration", async () => {
  const f = await fixture();
  const registry = new TaskRuntimeRegistry();
  registry.put(profile.id, server.id, f.runtime);
  try {
    changeWorkspace(f.runtime, "snapshot");
    await f.runtime.reconcilePendingInteractions(true);
    // Re-registering uses the registry's retained owner rather than a fresh one.
    registry.put(profile.id, server.id, f.runtime);
    expect(f.runtime.pendingInteractions[0]!.owner.workspacePath).toBe("/workspace");
    expect(f.runtime.isInteractionActionable(f.runtime.pendingInteractions[0]!)).toBe(false);
    expect(f.reads).not.toHaveBeenCalled();
  } finally {
    registry.removeProfile(profile.id);
  }
});

test("equivalent workspace spelling preserves original answer and receipt recovery", async () => {
  const f = await fixture();
  let changed = false;
  const stop = f.runtime.subscribe(() => {
    if (changed || !f.runtime.pendingInteractions[0]?.responding) return;
    changed = true;
    changeWorkspace(f.runtime, "snapshot", "/workspace/");
  });
  f.runtime.respondQuestions({ item: ["original answer"] });
  stop();
  expect(f.client.respond).toHaveBeenCalledExactlyOnceWith(41,
    { answers: { item: { answers: ["original answer"] } } });
  await f.runtime.reconcilePendingInteractions(true);
  expect(f.reads).toHaveBeenCalledOnce();
  expect(f.runtime.pendingInteractions[0]!.owner.status).toBe("pending");
});
