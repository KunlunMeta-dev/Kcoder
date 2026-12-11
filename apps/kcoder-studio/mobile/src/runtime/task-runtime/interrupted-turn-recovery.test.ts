import { afterEach, expect, test, vi } from "vitest";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, appServerId, profile, server } from "./fixture.test-support";
import { interruptedTurnRecoveryForDraft } from "./interrupted-turn-recovery";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const recovery = { turnId: "turn-1", attemptId: "attempt-1", reason: "hostExit" } as const;

class RecoveryClient extends FakeClient {
  methods: string[] = [];

  constructor(private readonly recoveryValue: unknown, private readonly resumedId = "thread-1") {
    super([]);
  }

  override async request<T>(method: string): Promise<T> {
    this.methods.push(method);
    if (method === "thread/resume") return {
      thread: { id: this.resumedId, cwd: "/workspace", status: "idle" },
      interruptedTurnRecoveryV1: this.recoveryValue,
    } as T;
    return super.request<T>(method);
  }
}

async function resume(client: RecoveryClient) {
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  return TaskRuntime.resume({ profile, server, threadId: "thread-1" });
}

afterEach(() => taskRuntimeTestHelpers.resetConnector());

test("only reads recovery when reopening and clears it on a confirmed new turn", async () => {
  const client = new RecoveryClient(recovery);
  const runtime = await resume(client);
  try {
    const snapshot = runtime.getSnapshot();
    expect(interruptedTurnRecoveryForDraft(snapshot)).toEqual(recovery);
    for (const blocked of [{ connected: false }, { historyReadOnly: true }, { running: true },
      { configurationReady: false }, { sendAcceptanceUnknown: true }]) {
      expect(interruptedTurnRecoveryForDraft({ ...snapshot, ...blocked })).toBeUndefined();
    }
    expect(client.methods).not.toContain("turn/start");
    client.emit({
      method: "turn/started",
      params: {
        threadId: "thread-1", serverId: appServerId, turnId: "turn-2",
        turn: { id: "turn-2", status: "running", attemptId: "attempt-2" },
      },
    });
    expect(runtime.getSnapshot().interruptedTurnRecoveryV1).toBeUndefined();
  } finally {
    runtime.close();
  }
});

test.each([
  [undefined, "thread-1"],
  [{ ...recovery, reason: "cancelledByUser" }, "thread-1"],
  [recovery, "another-thread"],
])("does not expose missing, unrecognized, or foreign recovery data", async (value, threadId) => {
  const client = new RecoveryClient(value, threadId);
  const runtime = await resume(client);
  try {
    expect(runtime.getSnapshot().interruptedTurnRecoveryV1).toBeUndefined();
    expect(client.methods).not.toContain("turn/start");
  } finally {
    runtime.close();
  }
});
