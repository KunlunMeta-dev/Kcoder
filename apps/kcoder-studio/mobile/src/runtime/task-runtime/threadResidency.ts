import { MobileRpcError, type GatewayRpcClient, type JsonRecord, type RpcMessage } from "@/gateway/rpc";
import type { TaskRuntime } from "./core";

const CAPABILITY = "threadResidencyV1";
const THREAD_NOT_RESIDENT = -32027;
const residentMethods = new Set([
  "agent/list", "agent/artifact/read", "agent/live/read", "agent/stream/subscribe",
  "attachment/read", "attachment/read/chunk", "thread/compact", "thread/goal/set", "thread/goal/clear",
]);

interface Residency {
  client: GatewayRpcClient;
  generation: number;
  serverId: string | null;
  threadId: string;
  cwd: string;
  context: TaskRuntime["reconnectContext"];
  evicted: boolean;
  pending?: Promise<void>;
}

const byRuntime = new WeakMap<TaskRuntime, Residency>();

function current(runtime: TaskRuntime, state: Residency): boolean {
  return !runtime.disposed && !runtime.isHistoryReadOnly() && runtime.snapshot.connected &&
    runtime.client === state.client && runtime.clientGeneration === state.generation &&
    runtime.snapshot.threadId === state.threadId && runtime.snapshot.cwd === state.cwd &&
    runtime.reconnectContext === state.context && state.client.getAppServerId() === state.serverId;
}

function residency(runtime: TaskRuntime, client: GatewayRpcClient, threadId: string): Residency {
  const existing = byRuntime.get(runtime);
  if (existing?.client === client && existing.threadId === threadId && current(runtime, existing))
    return existing;
  const state: Residency = {
    client, threadId, generation: runtime.clientGeneration, serverId: client.getAppServerId(),
    cwd: runtime.snapshot.cwd, context: runtime.reconnectContext, evicted: false,
  };
  assertCurrent(runtime, state);
  byRuntime.set(runtime, state);
  return state;
}

function assertCurrent(runtime: TaskRuntime, state: Residency): void {
  if (!current(runtime, state))
    throw new MobileRpcError("任务连接已变化，请重新操作。", -1, "protocol", "not-sent");
}

export function isThreadNotResident(error: unknown): boolean {
  return error instanceof MobileRpcError && error.reason === "remote" && error.code === THREAD_NOT_RESIDENT;
}

export function observeThreadEvicted(runtime: TaskRuntime, message: RpcMessage): void {
  const client = runtime.client;
  const params = message.params;
  if (message.id !== undefined || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") ||
      params?.threadId !== runtime.snapshot.threadId || params.reason !== "capacity" ||
      !client?.supportsExperimental(CAPABILITY) || runtime.disposed ||
      runtime.isHistoryReadOnly() || !runtime.snapshot.connected ||
      (params.serverId !== undefined && params.serverId !== client.getAppServerId())) return;
  markThreadEvicted(runtime, client, runtime.snapshot.threadId);
}

function reactivate(runtime: TaskRuntime, state: Residency): Promise<void> {
  assertCurrent(runtime, state);
  if (state.pending) return state.pending;
  const run = async () => {
    try {
      const result = await state.client.request<{ thread?: { id?: unknown } }>("thread/resume", { threadId: state.threadId });
      assertCurrent(runtime, state);
      if (result?.thread?.id !== state.threadId) throw new Error("KCoder app-server 恢复了错误的 thread");
      state.evicted = false;
    } catch (error) {
      // The operation that needs the resident thread has not been dispatched.
      throw new MobileRpcError(error instanceof Error ? error.message : String(error), -1, "protocol", "not-sent");
    }
  };
  const pending = run();
  state.pending = pending;
  const clear = () => { if (state.pending === pending) state.pending = undefined; };
  pending.then(clear, clear);
  return pending;
}

export function prepareResidentThread(runtime: TaskRuntime, client: GatewayRpcClient, threadId: string): Promise<void> | undefined {
  const state = byRuntime.get(runtime);
  if (state?.client === client && state.threadId === threadId && state.evicted && current(runtime, state))
    return reactivate(runtime, state);
}

export function markThreadEvicted(runtime: TaskRuntime, client: GatewayRpcClient, threadId: string): void {
  if (!runtime.disposed && runtime.client === client && runtime.snapshot.connected &&
      runtime.snapshot.threadId === threadId && !runtime.isHistoryReadOnly())
    residency(runtime, client, threadId).evicted = true;
}

export function resumeEvictedThread(runtime: TaskRuntime, client: GatewayRpcClient, threadId: string): Promise<void> {
  const state = residency(runtime, client, threadId);
  state.evicted = true;
  return reactivate(runtime, state);
}

export async function requestResidentThread<T>(
  runtime: TaskRuntime, client: GatewayRpcClient, method: string, params: JsonRecord,
  timeoutMs?: number, beforeDispatch?: () => void,
): Promise<T> {
  const threadId = runtime.snapshot.threadId;
  const state = residency(runtime, client, threadId);
  const dispatch = () => {
    assertCurrent(runtime, state);
    beforeDispatch?.();
    return client.request<T>(method, params, timeoutMs);
  };
  if (state.evicted) await reactivate(runtime, state);
  try {
    return await dispatch();
  } catch (error) {
    if (!isThreadNotResident(error)) throw error;
    assertCurrent(runtime, state);
    state.evicted = true;
    await reactivate(runtime, state);
    return dispatch();
  }
}

export function requestTaskRpc<T>(runtime: TaskRuntime, client: GatewayRpcClient, method: string, params: JsonRecord, timeoutMs?: number): Promise<T> {
  if (params.threadId === runtime.snapshot.threadId && residentMethods.has(method) &&
      client.supportsExperimental?.(CAPABILITY))
    return requestResidentThread<T>(runtime, client, method, params, timeoutMs);
  return client.request<T>(method, params, timeoutMs);
}
