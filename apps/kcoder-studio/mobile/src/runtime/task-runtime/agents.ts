/** Uses negotiated target capabilities and existing TaskRuntime ownership; no secondary executor. */
import type { JsonRecord } from "@/gateway/rpc";
import { t } from "@/i18n";
import type { TaskRuntime } from "./core";
import type { AgentListResult, AgentSummary } from "./types";

export interface AgentPage {
  threadId: string;
  agentId: string;
  content: string;
  revision?: string | number | null;
  offset?: number;
  nextOffset?: number;
  truncated?: boolean;
  unchanged?: boolean;
  active?: boolean;
}
export interface AgentCommandReceipt {
  clientMessageId: string;
  messageId: string;
  status: string;
  acceptedAtMs: number;
  appliedAtMs?: number;
}
export interface AgentCommands {
  threadId: string;
  agentId: string;
  receiptEpoch: number;
  receipts: AgentCommandReceipt[];
  retainedCount: number;
  retainedLimit: number;
  offset?: number;
  nextOffset?: number | null;
}
export interface AgentCommandLookup {
  threadId: string;
  agentId: string;
  clientMessageId: string;
  receiptEpoch: number;
  receipt?: AgentCommandReceipt | null;
}
export interface AgentReceiptArchive {
  receiptEpoch: number;
  messageIds: string[];
}

const MAX_AGENT_RECEIPTS = 256;
const ARCHIVE_PAGE_SIZE = 64;

export function agentCapabilities(this: TaskRuntime) {
  const has = (name: string) =>
    this.client?.supportsExperimental(name) === true;
  return {
    discover: has("agentArtifactsV1") || has("agentArtifactPagesV1"),
    live: has("agentLiveViewV1"),
    conversation: has("agentConversationStreamV1"),
    pages: has("agentArtifactPagesV1"),
    commands: has("agentCommandReceiptsV1") && has("agentSteering"),
    exactControl: has("agentExactControlV1"),
    exactContinuation: has("agentExactContinuationV1"),
    interruptAndSend: has("agentInterruptAndSendV1") && has("agentExactControlV1"),
    stop: has("agentStopV1"),
  };
}

async function scoped<T extends { threadId: string; agentId?: string }>(
  task: TaskRuntime,
  method: string,
  params: JsonRecord,
): Promise<T> {
  const client = task.client,
    generation = task.clientGeneration,
    threadId = task.snapshot.threadId;
  if (!client || !task.snapshot.connected || task.disposed)
    throw new Error("会话尚未连接");
  const result = await task.request<T>(method, { ...params, threadId });
  if (
    task.client !== client ||
    task.clientGeneration !== generation ||
    task.disposed ||
    result.threadId !== threadId ||
    (params.agentId && result.agentId !== params.agentId)
  )
    throw new Error("代理数据已失效，请刷新");
  return result;
}

export function listSubagents(this: TaskRuntime): Promise<AgentListResult> {
  if (!this.agentCapabilities().discover)
    return Promise.reject(new Error("此目标暂不支持查看子代理"));
  return scoped(this, "agent/list", {});
}

export function readSubagent(
  this: TaskRuntime,
  agent: AgentSummary,
  options?: { history?: boolean; offset?: number; revision?: string },
): Promise<AgentPage> {
  if (options === undefined) options = {};
  const capabilities = this.agentCapabilities();
  if (!capabilities.discover)
    return Promise.reject(new Error("此目标暂不支持代理记录"));
  if (!options.history && agent.status === "running" && capabilities.live)
    return scoped(this, "agent/live/read", { agentId: agent.agentId });
  const modern = capabilities.pages;
  return scoped(this, "agent/artifact/read", {
    agentId: agent.agentId,
    kind: modern ? "transcript" : "output",
    ...(modern
      ? {
          limit: 32768,
          ...(options.history
            ? {
                offset: options.offset ?? 0,
                ...(options.revision ? { revision: options.revision } : {}),
              }
            : { tail: true }),
        }
      : {}),
  });
}

export function readSubagentCommands(
  this: TaskRuntime,
  agentId: string,
): Promise<AgentCommands> {
  if (!this.agentCapabilities().commands)
    return Promise.reject(new Error("此目标不支持可靠指令回执"));
  return scoped(this, "agent/messages/list", { agentId, offset: 0, limit: 32 });
}

export function readSubagentCommand(
  this: TaskRuntime,
  agentId: string,
  clientMessageId: string,
): Promise<AgentCommandLookup> {
  if (!this.agentCapabilities().commands)
    return Promise.reject(new Error("此目标不支持查询指令状态"));
  return scoped<AgentCommandLookup>(this, "agent/message/read", {
    agentId,
    clientMessageId,
  }).then((result) => {
    if (result.clientMessageId !== clientMessageId)
      throw new Error("指令回执身份不匹配");
    return result;
  });
}

/** Read every confirmed identity in one epoch before the user can archive it. */
export async function prepareSubagentReceiptArchive(
  this: TaskRuntime,
  agentId: string,
): Promise<AgentReceiptArchive> {
  if (!this.agentCapabilities().commands) throw new Error(t("task.subagent_archive_unavailable"));
  const generation = this.clientGeneration;
  const client = this.client;
  let offset = 0;
  let epoch: number | undefined;
  let count: number | undefined;
  const messageIds = new Set<string>();
  do {
    const page = await scoped<AgentCommands>(this, "agent/messages/list", {
      agentId,
      offset,
      limit: ARCHIVE_PAGE_SIZE,
      ...(epoch === undefined ? {} : { receiptEpoch: epoch }),
    });
    const valid = this.client === client && this.clientGeneration === generation &&
      page.offset === offset && Number.isSafeInteger(page.receiptEpoch) && page.receiptEpoch >= 0 &&
      Number.isSafeInteger(page.retainedCount) && page.retainedCount > 0 &&
      page.retainedCount <= MAX_AGENT_RECEIPTS &&
      (epoch === undefined || page.receiptEpoch === epoch) &&
      (count === undefined || page.retainedCount === count) &&
      Array.isArray(page.receipts) &&
      page.receipts.length === Math.min(ARCHIVE_PAGE_SIZE, page.retainedCount - offset);
    if (!valid) throw new Error(t("task.subagent_archive_changed"));
    epoch = page.receiptEpoch;
    count = page.retainedCount;
    for (const receipt of page.receipts) {
      if (!receipt.messageId || receipt.messageId.length > 128 ||
          messageIds.has(receipt.messageId) ||
          (receipt.status !== "applied" && receipt.status !== "dead_letter"))
        throw new Error(t("task.subagent_archive_pending"));
      messageIds.add(receipt.messageId);
    }
    const next = offset + page.receipts.length;
    if (next === count && page.nextOffset == null)
      return { receiptEpoch: epoch, messageIds: [...messageIds] };
    if (page.nextOffset !== next || next >= count)
      throw new Error(t("task.subagent_archive_changed"));
    offset = next;
  } while (offset < MAX_AGENT_RECEIPTS);
  throw new Error(t("task.subagent_archive_changed"));
}

export async function archiveSubagentReceipts(
  this: TaskRuntime,
  agentId: string,
  archive: AgentReceiptArchive,
): Promise<void> {
  if (!this.agentCapabilities().commands) throw new Error(t("task.subagent_archive_unavailable"));
  const result = await scoped<{ threadId: string; agentId: string; receiptEpoch: number }>(
    this, "agent/messages/archive", {
      agentId, expectedEpoch: archive.receiptEpoch, confirmedMessageIds: archive.messageIds,
    },
  );
  if (result.receiptEpoch !== archive.receiptEpoch + 1)
    throw new Error(t("task.subagent_archive_changed"));
}

export function stopSubagent(
  this: TaskRuntime,
  agent: AgentSummary,
): Promise<{
  threadId: string;
  agentId: string;
  stopped: boolean;
  status: string;
}> {
  if (
    !this.agentCapabilities().stop ||
    agent.presentation?.canStop !== true ||
    !agent.backgroundRun
  )
    return Promise.reject(new Error("此代理不支持独立停止"));
  return scoped(this, "agent/stop", {
    agentId: agent.agentId,
    expectedBackgroundRun: agent.backgroundRun,
  });
}
