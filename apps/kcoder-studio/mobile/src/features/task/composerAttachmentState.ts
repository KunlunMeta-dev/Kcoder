import type { TaskRuntime } from "@/runtime/task-runtime/core";
import type { ComposerStagedAttachment } from "./types";
import type { GatewayProfile, KCoderServer } from "@/gateway/types";
import { retainedConnectionOwner } from "@/gateway/rpc";
import { wireAttachment } from "./attachmentPreparation";

/** The task owns draft references and writes; a mounted Composer only observes them. */
export class ComposerAttachmentState {
  readonly rows = { current: [] as ComposerStagedAttachment[] };
  initialized = false;
  needsPrune = false;
  writeFailed = false;
  private tail: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  getSnapshot = () => this.rows.current;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      // Cache/Blob URLs belong to the departed view, not to the task's durable draft.
      if (!this.listeners.size) this.rows.current = this.rows.current.map(wireAttachment);
    };
  };
  publish = (rows: ComposerStagedAttachment[]) => {
    this.rows.current = rows;
    for (const listener of this.listeners) listener();
  };
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.catch(() => {}).then(operation);
    this.tail = result;
    return result;
  }
}

const states = new WeakMap<TaskRuntime, Map<string, ComposerAttachmentState>>();
export function composerAttachmentsFor(task: TaskRuntime, profile?: GatewayProfile, server?: KCoderServer) {
  const { threadId, cwd } = task.getSnapshot();
  profile ??= task.reconnectContext?.profile;
  server ??= task.reconnectContext?.server;
  const key = JSON.stringify([threadId, cwd, profile && server
    ? [retainedConnectionOwner(profile, server, cwd, "runtime"), server.observationTargetIdentity] : null]);
  let scopes = states.get(task);
  if (!scopes) { scopes = new Map(); states.set(task, scopes); }
  let state = scopes.get(key);
  if (!state) { state = new ComposerAttachmentState(); scopes.set(key, state); }
  return state;
}
