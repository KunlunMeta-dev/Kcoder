import { agentMessageUtf8Bytes as utf8Bytes } from "../../../../shared/agentMessageMethods.mjs";
import { conversationWindow, continuesMeasuredBlock, WINDOW_BYTES, WINDOW_MESSAGES } from "./agent-conversation-window";
import type { TaskRuntime } from "./core";
import type { ChatMessage, TaskSnapshot } from "./types";
import { record } from "./normalizers";
import { AgentConversationProjection, settleAgentConversationMessages, type AgentConversationSnapshot } from "./agent-conversation-projection";

export interface AgentConversationView { snapshot: TaskSnapshot; loading: boolean; error?: string; truncated?: boolean }

const FRAMES_PER_CURSOR = 2048;
const FRAME_FALLBACK_MS = 16;

/** Coalesces publications to one per display frame; callers flush immediately for non-batchable events. */
function framePublisher(flush: () => void) {
  let cancel: (() => void) | undefined;
  const run = () => { cancel = undefined; flush(); };
  return {
    schedule() {
      if (cancel) return;
      if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
        const handle = requestAnimationFrame(run);
        cancel = () => cancelAnimationFrame(handle);
      } else {
        const handle = setTimeout(run, FRAME_FALLBACK_MS);
        cancel = () => clearTimeout(handle);
      }
    },
    cancel() { const pending = cancel; cancel = undefined; pending?.(); },
  };
}

/** Connection-owned observation only. Closing never interrupts either Agent or replays a command. */
export function observeAgentConversation(task: TaskRuntime, agentId: string, publish: (view: AgentConversationView) => void,
  options: { isCurrent(): boolean; runId?: string; retainedMessages?: ChatMessage[] }) {
  const client = task.client;
  if (!client || !task.agentCapabilities().conversation) throw new Error("Subagent conversation stream unavailable");
  const threadId = task.snapshot.threadId, generation = task.clientGeneration;
  const projection = new AgentConversationProjection(task.snapshot, agentId);
  if (options.retainedMessages) projection.runtime.patch({ messages: settleAgentConversationMessages(options.retainedMessages) });
  const budget = conversationWindow();
  let admittedMessages = projection.runtime.snapshot.messages;
  let disposed = false, attempt = 0, failures = 0;
  let truncated = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: (() => void) | undefined;
  const current = () => !disposed && task.client === client && task.clientGeneration === generation &&
    task.snapshot.threadId === threadId && !task.isDisposed() && options.isCurrent();
  // An immediate publication carries the latest projection, so it supersedes any pending frame.
  const emit = (loading: boolean, error?: string) => {
    pendingFrame.cancel();
    if (current()) publish({ snapshot: projection.runtime.snapshot, loading, error, truncated });
  };
  const pendingFrame = framePublisher(() => emit(false));
  const disconnect = (error: string, retry: boolean) => {
    if (!current()) return;
    attempt++;
    release?.(); release = undefined;
    projection.runtime.patch({ messages: admittedMessages });
    projection.settle();
    emit(retry, error);
    clearTimeout(timer);
  };
  const restart = (error: string, immediate = false) => {
    if (!current()) return;
    disconnect(error, true);
    timer = setTimeout(subscribe, immediate ? 0 : Math.min(1000 * 2 ** failures++, 10000));
  };
  const subscribe = async () => {
    if (!current()) return;
    const request = ++attempt;
    const subscriptionId = `mobile-agent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let ready = false, sequence = -1, floor = -1, runId = "", queuedBytes = 0;
    const queued: Array<{ method: string; params: Record<string, unknown> }> = [];
    // Frames accepted at the current cursor. Servers number every projected notification, so a
    // higher cursor needs no content identity; legacy servers may project several distinct
    // notifications at one cursor, where only an exact repeat (method + serialized params) is dropped.
    let cursorFrames: Array<{ method: string; params: string }> = [];
    let cursorBytes = 0;
    const valid = (raw: Record<string, unknown>) => raw.threadId === threadId && raw.agentId === agentId && raw.subscriptionId === subscriptionId;
    const sameRun = (raw: Record<string, unknown>) => {
      if (!options.runId || raw.runId === options.runId) return true;
      disconnect("Subagent run changed", false);
      return false;
    };
    const reset = (raw: Record<string, unknown>) => {
      if (!valid(raw) || !Number.isSafeInteger(raw.sequence) || Number(raw.sequence) < 0 ||
          typeof raw.runId !== "string" || !raw.runId || !Array.isArray(raw.messages)) throw new Error("Invalid subagent stream snapshot");
      if (!sameRun(raw) || (raw.runId === runId && Number(raw.sequence) < sequence)) return false;
      if (raw.messages.length > WINDOW_MESSAGES || utf8Bytes(JSON.stringify(raw.messages)) > WINDOW_BYTES) throw new Error("Subagent snapshot exceeds the observation window");
      projection.reset(raw as unknown as AgentConversationSnapshot);
      if (!budget.accepts(projection.runtime.snapshot.messages)) throw new Error("Subagent snapshot exceeds the observation window");
      admittedMessages = projection.runtime.snapshot.messages;
      truncated = raw.truncated === true;
      sequence = Number(raw.sequence); floor = sequence; runId = raw.runId; cursorFrames = []; cursorBytes = 0;
      return true;
    };
    const deliver = (method: string, raw: Record<string, unknown>) => {
      if (!current() || request !== attempt) return;
      try {
        if (method === "agent/stream/reset") { if (reset(raw)) emit(false); return; }
        if (!sameRun(raw)) return;
        if (!Number.isSafeInteger(raw.sequence)) throw new Error("Invalid subagent stream cursor");
        if (raw.runId !== runId || Number(raw.sequence) > sequence + 1) { restart("Subagent stream sequence changed", true); return; }
        if (Number(raw.sequence) <= floor || Number(raw.sequence) < sequence) return;
        const frameMethod = String(raw.method);
        // One O(frame) serialization serves the frame budget, growth estimate and same-cursor identity.
        const params = JSON.stringify(raw.params) ?? "";
        const advanced = Number(raw.sequence) > sequence;
        if (!advanced && cursorFrames.some(seen => seen.method === frameMethod && seen.params === params)) return;
        if (advanced) { cursorFrames = []; cursorBytes = 0; }
        const frameBytes = utf8Bytes(params) + utf8Bytes(frameMethod);
        // One Engine event can project several distinct item notifications at the same cursor.
        if (cursorFrames.length >= FRAMES_PER_CURSOR || cursorBytes + frameBytes > WINDOW_BYTES) throw new Error("Subagent frame budget exceeded");
        cursorBytes += frameBytes;
        cursorFrames.push({ method: frameMethod, params }); sequence = Number(raw.sequence);
        projection.event(frameMethod, record(raw.params), typeof raw.occurredAtMs === "number" ? raw.occurredAtMs : undefined);
        const terminal = frameMethod === "turn/completed";
        const eventType = record(record(raw.params).event).type;
        const messages = projection.runtime.snapshot.messages;
        if (!budget.accepts(messages, frameBytes, continuesMeasuredBlock(admittedMessages, messages, frameMethod, eventType))) {
          restart("Subagent transcript window refreshed", true); return;
        }
        admittedMessages = messages;
        if (terminal || (frameMethod === "item/event" && eventType === "error")) emit(false);
        else pendingFrame.schedule();
      } catch (error) { restart(error instanceof Error ? error.message : String(error)); }
    };
    const expected = options.runId && client.supportsExperimental("agentExactRunV1")
      ? { parentSessionId: threadId, agentId, runId: options.runId } : undefined;
    const unlisten = client.subscribe(message => {
      if (!current() || request !== attempt) return;
      if (message.method === "connection/closed") { restart("Subagent connection closed"); return; }
      if (message.method === "agent/stream/closed") {
        const raw = record(message.params), key = record(raw.expectedBackgroundRun);
        if (expected && valid(raw) && key.parentSessionId === threadId && key.agentId === agentId &&
            key.runId === expected.runId && (raw.reasonCode === "run_changed" || raw.reasonCode === "owner_unavailable"))
          disconnect(raw.reasonCode === "run_changed" ? "Subagent run changed" : "Subagent owner unavailable", false);
        return;
      }
      if (message.method !== "agent/stream/event" && message.method !== "agent/stream/reset") return;
      const raw = record(message.params);
      if (!valid(raw)) return;
      if (ready) deliver(message.method, raw);
      else {
        queuedBytes += utf8Bytes(JSON.stringify(raw));
        if (queued.length >= 2048 || queuedBytes > WINDOW_BYTES) restart("Subagent stream buffer exceeded", true);
        else queued.push({ method: message.method, params: raw });
      }
    });
    let released = false;
    const unsubscribe = () => { void client.request("agent/stream/unsubscribe", { subscriptionId }).catch(() => {}); };
    release = () => { if (!released) { released = true; unlisten(); queued.length = 0; unsubscribe(); } };
    emit(true);
    try {
      const raw = await client.request<Record<string, unknown>>("agent/stream/subscribe", {
        threadId, agentId, subscriptionId,
        ...(expected && { expectedBackgroundRun: expected }),
        ...(client.supportsExperimental("agentConversationReasoningV1") === true && { includeReasoning: true }),
      });
      if (!current() || request !== attempt) { unsubscribe(); return; }
      if (!reset(raw)) return;
      ready = true; failures = 0; emit(false);
      for (const frame of queued.splice(0)) deliver(frame.method, frame.params);
    } catch (error) {
      if (current() && request === attempt) restart(error instanceof Error ? error.message : String(error));
    }
  };
  timer = setTimeout(subscribe, 0);
  return () => { disposed = true; attempt++; clearTimeout(timer); pendingFrame.cancel(); release?.(); projection.close(); };
}
