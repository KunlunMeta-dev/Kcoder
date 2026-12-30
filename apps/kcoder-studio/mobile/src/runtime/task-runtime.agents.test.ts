import { afterEach, expect, it, vi } from "vitest";
import type { JsonRecord } from "@/gateway/rpc";
import { selectorForInteraction } from "./task-runtime/interactions";
import { TaskRuntime, taskRuntimeTestHelpers } from "./task-runtime";
import {
  FakeClient,
  profile,
  server,
} from "./task-runtime/fixture.test-support";
vi.mock("@/gateway/http", () => ({
  ensureGatewayAuthorization: vi.fn(async () => {}),
  gatewaySessionExpired: vi.fn(async () => false),
}));
afterEach(() => taskRuntimeTestHelpers.resetConnector());
class AgentClient extends FakeClient {
  calls: { method: string; params: JsonRecord }[] = [];
  responses: { id: number; result: unknown }[] = [];
  flags = new Set(["agentArtifactsV1"]);
  deferred: ((value: unknown) => void) | null = null;
  override supportsExperimental(name: string) {
    return this.flags.has(name);
  }
  override async request<T>(
    method: string,
    params: JsonRecord = {},
  ): Promise<T> {
    this.calls.push({ method, params });
    if (method === "agent/list")
      return { threadId: "thread-1", agents: [] } as T;
    if (method === "agent/artifact/read")
      return {
        threadId: "thread-1",
        agentId: "worker",
        content: "public output",
      } as T;
    return super.request(method, params);
  }
  override respond(id?: number, result?: unknown) {
    this.responses.push({ id: id!, result });
  }
}
async function connect(client: AgentClient) {
  taskRuntimeTestHelpers.setConnector(async () => client as never);
  const task = await TaskRuntime.resume({
    profile,
    server,
    threadId: "thread-1",
    profileActivationEpoch: 1,
    isCurrentInteractionOwner: () => true,
  });
  client.calls = [];
  return task;
}
it("legacy artifact targets remain read-only without guessing unsupported transcript or command RPC", async () => {
  const client = new AgentClient([]),
    task = await connect(client);
  expect(task.agentCapabilities().discover).toBe(true);
  expect(task.agentCapabilities().commands).toBe(false);
  await task.readSubagent({
    agentId: "worker",
    status: "completed",
    acceptingMessages: false,
    queueDepth: 0,
  });
  expect(client.calls[0]).toEqual({
    method: "agent/artifact/read",
    params: { threadId: "thread-1", agentId: "worker", kind: "output" },
  });
  await expect(task.readSubagentCommand("worker", "cmd:0:one")).rejects.toThrow(
    "指令状态",
  );
  expect(client.calls).toHaveLength(1);
  task.close();
});
it("a replaced connection cannot publish an old agent page", async () => {
  const client = new AgentClient([]),
    task = await connect(client),
    original = client.request.bind(client);
  client.request = <T>(method: string, params: JsonRecord = {}) =>
    method === "agent/artifact/read"
      ? new Promise<T>((resolve) => {
          client.deferred = resolve as (value: unknown) => void;
        })
      : original<T>(method, params);
  const result = task.readSubagent({
    agentId: "worker",
    status: "completed",
    acceptingMessages: false,
    queueDepth: 0,
  });
  task.clientGeneration++;
  client.deferred!({
    threadId: "thread-1",
    agentId: "worker",
    content: "old account content",
  });
  await expect(result).rejects.toThrow("失效");
  task.close();
});
it("ignoring one source question responds only to its ledger entry and never stops either task", async () => {
  const client = new AgentClient([]),
    task = await connect(client);
  task.handleRpc({
    jsonrpc: "2.0",
    id: 11,
    method: "question/request",
    params: {
      serverId: "server-engine-test",
      threadId: "thread-1",
      turnId: "turn-agent",
      appServerEpoch: "epoch-agent",
      questionId: "child",
      sourceAgent: { parentSessionId: "thread-1", agentId: "worker" },
      questions: [{ id: "choice", question: "继续？" }],
    },
  });
  task.handleRpc({
    jsonrpc: "2.0",
    id: 12,
    method: "question/request",
    params: {
      serverId: "server-engine-test",
      threadId: "thread-1",
      turnId: "turn-agent",
      appServerEpoch: "epoch-agent",
      questionId: "parent",
      questions: [{ id: "choice", question: "继续？" }],
    },
  });
  task.patch({ running: true });
  task.respondAgentQuestions("worker", 11, {}, true);
  expect(client.responses).toEqual([
    { id: 11, result: { answers: {}, annotations: { ignored: true } } },
  ]);
  expect(task.snapshot.running).toBe(true);
  expect(task.pendingInteractions).toHaveLength(2);
  expect(task.pendingInteractions[1].responding).not.toBe(true);
  expect(client.calls).toHaveLength(0);
  expect(() => task.respondAgentQuestions("another-worker", 12, {})).toThrow(
    "失效",
  );
  task.close();
});
it("source-agent reply selector distinguishes a reused request ID across app-server epochs", async () => {
  const client = new AgentClient([]), task = await connect(client);
  const notify = (appServerEpoch: string, turnId: string) => task.handleRpc({
    jsonrpc: "2.0",
    id: 21,
    method: "question/request",
    params: {
      serverId: "server-engine-test",
      threadId: "thread-1",
      turnId,
      appServerEpoch,
      questionId: "reused-question",
      sourceAgent: { parentSessionId: "thread-1", agentId: "worker" },
      questions: [{ id: "choice", question: "继续？" }],
    },
  });
  notify("epoch-old", "turn-old");
  const old = task.pendingInteractions[0]!;
  task.markInteractionsDisconnected();
  task.clientGeneration += 1;
  notify("epoch-new", "turn-new");
  const current = task.pendingInteractions.find((item) => item.owner.appServerEpoch === "epoch-new")!;
  expect(() => task.respondAgentQuestions(
    "worker", current.requestId, {}, true, selectorForInteraction(current),
  )).toThrow(/失效|只支持核对/);
  expect(client.responses).toEqual([]);
  expect(task.pendingInteractions.find((item) => item.owner.appServerEpoch === "epoch-old")?.responding).not.toBe(true);
  expect(task.pendingInteractions.find((item) => item.owner.appServerEpoch === "epoch-new")?.responding).not.toBe(true);
  expect(old.owner.originClientGeneration).not.toBe(current.owner.originClientGeneration);
  task.close();
});
it("source attribution requires the actual parent session rather than an agent-looking title", async () => {
  const task = await connect(new AgentClient([]));
  task.handleRpc({
    jsonrpc: "2.0",
    id: 13,
    method: "question/request",
    params: {
      serverId: "server-engine-test",
      threadId: "thread-1",
      turnId: "turn-agent",
      appServerEpoch: "epoch-agent",
      questionId: "foreign",
      sourceAgent: { parentSessionId: "foreign-parent", agentId: "worker" },
      questions: [],
    },
  });
  expect(task.snapshot.interaction?.kind === "question"
    ? task.snapshot.interaction.sourceAgent
    : undefined).toBeUndefined();
  task.close();
});

it("steer response cannot acknowledge a different identity or obsolete connection", async () => {
  const client = new AgentClient([]), task = await connect(client);
  client.flags.add("agentSteering");
  const original = client.request.bind(client);
  client.request = <T>(method: string, params: JsonRecord = {}) =>
    method === "agent/steer" ? new Promise<T>(resolve => { client.deferred = resolve as (value: unknown) => void; }) : original<T>(method, params);
  const wrong = task.steerSubagent("worker", "中文追加", "cmd:0:original");
  client.deferred!({agentId: "worker", clientMessageId: "cmd:0:foreign", status: "queued_live", queued: true});
  await expect(wrong).rejects.toThrow("身份不匹配");
  const obsolete = task.steerSubagent("worker", "中文追加", "cmd:0:original");
  task.clientGeneration++;
  client.deferred!({agentId: "worker", clientMessageId: "cmd:0:original", status: "queued_live", queued: true});
  await expect(obsolete).rejects.toThrow("失效");
  task.close();
});

it.each([false, true])("routes an exact worker action to the negotiated RPC (continuation=%s)", async continuation => {
  const client = new AgentClient([]), task = await connect(client);
  client.flags.add("agentSteering");
  client.flags.add(continuation ? "agentExactContinuationV1" : "agentExactControlV1");
  const run = { parentSessionId: "thread-1", agentId: "worker", runId: "first-run" };
  const method = continuation ? "agent/continue" : "agent/steer";
  const calls: { method: string; params: JsonRecord }[] = [];
  client.request = async <T>(rpc: string, params: JsonRecord = {}) => {
    calls.push({ method: rpc, params });
    return {
      agentId: "worker", clientMessageId: "cmd:0:original", status: "queued_live",
      queued: true, expectedBackgroundRun: run,
    } as T;
  };
  await expect(
    task.steerSubagent("worker", "follow up", "cmd:0:original", { expectedBackgroundRun: run, continuation }),
  ).resolves.toMatchObject({ expectedBackgroundRun: run });
  expect(calls).toEqual([{ method, params: {
    threadId: "thread-1", agentId: "worker", message: "follow up",
    clientMessageId: "cmd:0:original", expectedBackgroundRun: run,
  } }]);
  task.close();
});

it("never converts an explicit child interruption to guidance on an older server", async () => {
  const client = new AgentClient([]), task = await connect(client);
  client.flags.add("agentSteering");
  client.flags.add("agentExactControlV1");
  const run = { parentSessionId: "thread-1", agentId: "worker", runId: "live" };
  const target = { expectedBackgroundRun: run, continuation: false, interruptAndSend: true };
  const calls: string[] = [];
  client.request = async <T>(method: string) => {
    calls.push(method);
    return { agentId: "worker", clientMessageId: "cmd:0:now", status: "queued_live",
      queued: true, expectedBackgroundRun: run } as T;
  };
  const send = (selection = target) => task.steerSubagent("worker", "redirect", "cmd:0:now", selection);
  await expect(send()).rejects.toMatchObject({ delivery: "not-sent" });
  client.flags.add("agentInterruptAndSendV1");
  client.flags.add("agentExactContinuationV1");
  await expect(send({ ...target, continuation: true })).rejects.toMatchObject({ delivery: "not-sent" });
  await expect(send()).resolves.toMatchObject({ expectedBackgroundRun: run });
  expect(calls).toEqual(["agent/interruptAndSend"]);
  task.close();
});

it("exact steering never falls back after a different run's reply or missing capability", async () => {
  const client = new AgentClient([]), task = await connect(client);
  client.flags.add("agentSteering");
  const run = { parentSessionId: "thread-1", agentId: "worker", runId: "original-run" };
  const target = { expectedBackgroundRun: run, continuation: false };
  const methods: string[] = [];
  client.request = async <T>(method: string) => {
    methods.push(method);
    return {
      agentId: "worker", clientMessageId: "cmd:0:original", status: "queued_live", queued: true,
      expectedBackgroundRun: { ...run, runId: "replacement-run" },
    } as T;
  };
  await expect(task.steerSubagent("worker", "guide", "cmd:0:original", target))
    .rejects.toMatchObject({ delivery: "not-sent" });
  expect(methods).toEqual([]);
  client.flags.add("agentExactControlV1");
  await expect(task.steerSubagent("worker", "guide", "cmd:0:original", target)).rejects.toThrow("身份不匹配");
  expect(methods).toEqual(["agent/steer"]);
  task.close();
});

it("pages the entire original receipt epoch and sends only the confirmed identities", async () => {
  const client = new AgentClient([]), task = await connect(client);
  client.flags.add("agentSteering");
  client.flags.add("agentCommandReceiptsV1");
  const messages = Array.from({ length: 65 }, (_, index) => ({ messageId: `message-${index}`, status: "applied" }));
  const calls: { method: string; params: JsonRecord }[] = [];
  client.request = async <T>(method: string, params: JsonRecord = {}) => {
    calls.push({ method, params });
    if (method === "agent/messages/archive")
      return { threadId: "thread-1", agentId: "worker", receiptEpoch: 8 } as T;
    const offset = Number(params.offset);
    return {
      threadId: "thread-1", agentId: "worker", receiptEpoch: 7, offset,
      retainedCount: messages.length, nextOffset: offset === 0 ? 64 : null,
      receipts: messages.slice(offset, offset + 64),
    } as T;
  };
  const archive = await task.prepareSubagentReceiptArchive("worker");
  expect(archive).toEqual({ receiptEpoch: 7, messageIds: messages.map(item => item.messageId) });
  expect(calls).toEqual([
    { method: "agent/messages/list", params: { threadId: "thread-1", agentId: "worker", offset: 0, limit: 64 } },
    { method: "agent/messages/list", params: { threadId: "thread-1", agentId: "worker", offset: 64, limit: 64, receiptEpoch: 7 } },
  ]);
  await task.archiveSubagentReceipts("worker", archive);
  expect(calls.at(-1)).toEqual({
    method: "agent/messages/archive",
    params: { threadId: "thread-1", agentId: "worker", expectedEpoch: 7, confirmedMessageIds: archive.messageIds },
  });
  task.close();
});
