import { afterEach, expect, test, vi } from "vitest";
import { MobileRpcError, type JsonRecord } from "@/gateway/rpc";
import { TaskRuntime, taskRuntimeTestHelpers } from "../task-runtime";
import { FakeClient, profile, server } from "./fixture.test-support";

vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: vi.fn(async () => {}) }));

const threadId = "thread-1";
const evicted = new MobileRpcError("idle thread evicted", -32027, "remote");

class ResidentClient extends FakeClient {
  readonly calls: Array<{ method: string; params: JsonRecord }> = [];
  refuseCompact?: Error;
  pauseResume?: Promise<void>;
  constructor() { super([]); }
  override supportsExperimental(capability: string): boolean {
    return capability === "threadResidencyV1" || super.supportsExperimental(capability);
  }
  override async request<T>(method: string, params: JsonRecord = {}): Promise<T> {
    this.calls.push({ method, params });
    if (method === "thread/resume" && this.pauseResume) await this.pauseResume;
    if (method === "thread/compact" && this.refuseCompact) {
      const error = this.refuseCompact;
      this.refuseCompact = undefined;
      throw error;
    }
    return super.request(method, params);
  }
}

const active: TaskRuntime[] = [];
async function open(client: ResidentClient) {
  taskRuntimeTestHelpers.setConnector((async () => client as never) as never);
  const task = await TaskRuntime.resume({ profile, server, threadId });
  active.push(task);
  client.calls.length = 0;
  return task;
}

afterEach(() => {
  active.splice(0).forEach(task => task.close());
  taskRuntimeTestHelpers.resetConnector();
});

test("a task eviction is lazy and concurrent live operations share the same resume", async () => {
  const client = new ResidentClient();
  const task = await open(client);
  client.emit({ method: "thread/evicted", params: { threadId: "other", reason: "capacity" } });
  await task.compact();
  expect(client.calls.map(call => call.method)).toEqual(["thread/compact"]);
  client.calls.length = 0;
  client.emit({ method: "thread/evicted", params: { threadId, reason: "capacity" } });
  await task.request("thread/read", { threadId });
  expect(client.calls.map(call => call.method)).toEqual(["thread/read"]);
  await Promise.all([task.compact(), task.request("agent/list", { threadId })]);
  expect(client.calls.map(call => call.method)).toEqual(["thread/read", "thread/resume", "thread/compact", "agent/list"]);
});

test("an eviction rejection is retried once, but an uncertain reply is never replayed", async () => {
  const client = new ResidentClient();
  const task = await open(client);
  client.refuseCompact = evicted;
  await task.compact();
  expect(client.calls).toEqual(
    ["thread/compact", "thread/resume", "thread/compact"].map(method => ({ method, params: { threadId } })),
  );
  client.calls.length = 0;
  const unknown = new MobileRpcError("Timed out");
  client.refuseCompact = unknown;
  await expect(task.compact()).rejects.toBe(unknown);
  expect(client.calls.map(call => call.method)).toEqual(["thread/compact"]);
});

test("a replaced client cannot dispatch through an in-flight resume", async () => {
  const client = new ResidentClient();
  const task = await open(client);
  let finish!: () => void;
  client.pauseResume = new Promise(resolve => { finish = resolve; });
  client.emit({ method: "thread/evicted", params: { threadId, reason: "capacity" } });
  const operation = task.compact();
  const replacement = new ResidentClient();
  task.attachClient(replacement as never);
  finish();
  await expect(operation).rejects.toMatchObject({ delivery: "not-sent" });
  expect(client.calls.map(call => call.method)).toEqual(["thread/resume"]);
  expect(replacement.calls).toEqual([]);
});
