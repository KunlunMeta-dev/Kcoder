import type { StagedAttachment } from "./task-runtime";
import type { PermissionMode } from "@/protocol/task-permission-mode";
import { MAX_QUEUED_TASK_MESSAGES, MAX_TASK_MESSAGE_CHARACTERS } from "@/protocol/task-message-limits";

export interface QueuedTaskMessage {
  id: string;
  content: string;
  attachments: StagedAttachment[];
  createdAt: number;
  staging?: boolean;
  /** Fixed before the first dispatch attempt and reused with this stable id. */
  permissionMode?: PermissionMode;
}

type Listener = () => void;

export class TaskMessageQueue {
  private items: QueuedTaskMessage[] = [];
  private readonly listeners = new Set<Listener>();
  private preparationTail: Promise<void> = Promise.resolve();
  private readonly editing = new Set<string>();

  getSnapshot = (): readonly QueuedTaskMessage[] => this.items;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  enqueue(message: QueuedTaskMessage): void {
    if (this.items.length >= MAX_QUEUED_TASK_MESSAGES) throw new Error(`最多排队 ${MAX_QUEUED_TASK_MESSAGES} 条消息`);
    if (message.content.length > MAX_TASK_MESSAGE_CHARACTERS) throw new Error(`消息不能超过 ${MAX_TASK_MESSAGE_CHARACTERS.toLocaleString()} 个字符`);
    this.items = [...this.items, message];
    this.emit();
  }

  replace(messages: readonly QueuedTaskMessage[]): void {
    this.items = messages.map((message) => ({ ...message, attachments: [...message.attachments] }));
    this.emit();
  }

  markReady(id: string): void {
    this.items = this.items.map((item) => item.id === id ? { ...item, staging: false } : item);
    this.emit();
  }

  commitReady(id: string, persist: (messages: QueuedTaskMessage[]) => Promise<void>): Promise<void> {
    return this.persistProjection(async () => {
      if (!this.items.some((item) => item.id === id)) throw new Error("排队消息已移除");
      const messages = this.items.filter((item) => !item.staging || item.id === id)
        .map(({ staging: _staging, ...item }) => item);
      await persist(messages);
      this.markReady(id);
    });
  }

  persistProjection<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.preparationTail.catch(() => {}).then(operation);
    this.preparationTail = next.then(() => undefined, () => undefined);
    return next;
  }

  freezePermissionMode(
    id: string,
    requestedMode: PermissionMode,
    persist: (messages: QueuedTaskMessage[]) => Promise<void>,
  ): Promise<PermissionMode> {
    return this.persistProjection(async () => {
      const current = this.items.find((item) => item.id === id);
      if (!current || current.staging) throw new Error("排队消息已移除");
      const permissionMode = current.permissionMode ?? requestedMode;
      if (current.permissionMode !== permissionMode) {
        this.items = this.items.map((item) =>
          item.id === id ? { ...item, permissionMode } : item,
        );
        this.emit();
      }
      const messages = this.items
        .filter((item) => !item.staging)
        .map(({ staging: _staging, ...item }) => item);
      // Keep the in-memory choice even if persistence fails. The caller must
      // not dispatch until this commit succeeds; a later attempt retries this
      // exact value instead of recapturing the UI selection.
      await persist(messages);
      return permissionMode;
    });
  }

  first(): QueuedTaskMessage | undefined {
    const first = this.items[0];
    return first && !first.staging && !this.editing.has(first.id) ? first : undefined;
  }

  editContent(id: string, expectedContent: string, content: string,
    persist: (messages: QueuedTaskMessage[]) => Promise<void>): Promise<void> {
    const item = this.items.find(item => item.id === id);
    if (!item || item.staging || this.editing.has(id) || (item.content !== expectedContent && item.content !== content))
      return Promise.reject(new Error("Queued message changed before editing"));
    if (content.length > MAX_TASK_MESSAGE_CHARACTERS || (!content.trim() && !item.attachments.length))
      return Promise.reject(new Error("Invalid queued message content"));
    // Lock synchronously: a finishing parent turn cannot dequeue the old text.
    this.editing.add(id);
    return this.persistProjection(async () => {
      if (this.items.find(item => item.id === id) !== item) throw new Error("Queued message changed before editing");
      this.items = this.items.map(current => current.id === id ? { ...current, content } : current);
      this.emit();
      // Like permission freezing, preserve the user's chosen text on a failed save.
      // Dispatch always persists the latest queue again before sending any turn.
      await persist(this.items.filter(item => !item.staging).map(({ staging: _staging, ...item }) => ({ ...item, attachments: [...item.attachments] })));
    }).finally(() => {
      this.editing.delete(id);
      this.items = [...this.items];
      this.emit();
    });
  }

  remove(id: string): QueuedTaskMessage | undefined {
    if (this.editing.has(id)) return undefined;
    const removed = this.items.find((item) => item.id === id);
    if (!removed) return undefined;
    this.items = this.items.filter((item) => item.id !== id);
    this.emit();
    return removed;
  }

  takeFirst(): QueuedTaskMessage | undefined {
    const first = this.first();
    if (!first) return undefined;
    this.items = this.items.slice(1);
    this.emit();
    return first;
  }

  prepend(message: QueuedTaskMessage): void {
    this.items = [message, ...this.items.filter((item) => item.id !== message.id)];
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

const queues = new WeakMap<object, TaskMessageQueue>();

export function taskMessageQueue(owner: object): TaskMessageQueue {
  const existing = queues.get(owner);
  if (existing) return existing;
  const created = new TaskMessageQueue();
  queues.set(owner, created);
  return created;
}
