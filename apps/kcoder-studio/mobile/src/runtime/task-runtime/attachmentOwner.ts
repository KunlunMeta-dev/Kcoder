import { t } from "@/i18n";
import type { TaskRuntime } from "./core";
import type { JsonRecord } from "@/gateway/rpc";

/** Each transfer keeps its original runtime connection, even across picker/UI changes. */
export function captureAttachmentOwner(task: TaskRuntime, isCurrent: () => boolean) {
  const client = task.client;
  const generation = task.clientGeneration;
  const { threadId, cwd } = task.getSnapshot();
  const current = () => isCurrent() && !task.isDisposed() && task.client === client &&
    task.clientGeneration === generation && task.getSnapshot().threadId === threadId &&
    task.getSnapshot().cwd === cwd && task.getSnapshot().connected !== false;
  const check = () => { if (!current()) throw new Error(t("task.attachment_owner_changed")); };
  return { current, check, threadId,
    request<T = unknown>(method: string, params: JsonRecord, timeoutMs?: number): Promise<T> {
      check();
      // Preserve TaskRuntime's read-only and connection checks at every dispatch.
      return task.request<T>(method, params, timeoutMs);
    },
    cleanup(method: string, params: JsonRecord, timeoutMs = 10_000): Promise<unknown> {
      // Only known receipts from this transfer may be cleaned through its original client.
      if (method !== "attachment/delete" && method !== "attachment/upload/cancel")
        return Promise.reject(new Error("Invalid attachment cleanup"));
      return client ? client.request(method, params, timeoutMs) : Promise.resolve();
    },
  };
}
