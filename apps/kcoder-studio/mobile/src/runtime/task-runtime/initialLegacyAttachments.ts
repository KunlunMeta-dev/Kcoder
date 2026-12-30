import { fromByteArray } from "base64-js";
import { RETAIN_TASK_ATTACHMENTS, type DurableTaskAttachmentsResult } from "../../../../shared/attachmentRetention";
import { uploadStagedAttachment } from "@/components/attachment-upload";
import { GatewayRpcClient, MobileRpcError } from "@/gateway/rpc";
import { DraftAttachmentStore } from "@/storage/draft-attachment-store";
import type { AttachmentStoreContext } from "@/storage/staged-attachment-store";
import { hashBoundedSource } from "@/protocol/sha256-stream";
import { t } from "@/i18n";
import type { StagedAttachment, TaskCreationInput } from "./types";
import { createAttachmentIdentity } from "@/storage/attachment-identity";
import { captureWorkspaceProfileIdentity, startWorkspaceProfileRpc } from "@/storage/workspace-profile-fence";

const owners = new WeakMap<GatewayRpcClient, Promise<string>>();
function connectionOwner(client: GatewayRpcClient): Promise<string> {
  let owner = owners.get(client);
  if (!owner) {
    owner = createAttachmentIdentity().catch(error => { owners.delete(client); throw error; });
    owners.set(client, owner);
  }
  return owner;
}
/** Existing legacy upload and scoped retain contracts, on the caller's one initialized client. */
export async function prepareInitialLegacyAttachments(client: GatewayRpcClient,
  input: Pick<TaskCreationInput, "profile" | "server" | "cwd" | "localAttachmentIds" | "attachmentDraftId" | "reprepareInitialAttachments"> & Partial<TaskCreationInput>,
  threadId: string, isCurrent: () => boolean,
  options: { durable?: boolean; signal?: AbortSignal; onProgress?(value: number): void } = {},
): Promise<StagedAttachment[]> {
  const check = () => {
    if (options.signal?.aborted || !isCurrent() || !client.matchesRetainedAttachmentOwner(input.profile, input.server, input.cwd))
      throw new MobileRpcError(options.durable ? t("task.attachment_upload_preserved") : "Initial attachment owner changed", -1, "transport", "not-sent");
  };
  const request = async <T,>(method: string, params: Record<string, unknown>, timeout?: number): Promise<T> => {
    check();
    if (!options.durable) return client.request<T>(method, params, timeout);
    const held = await startWorkspaceProfileRpc(captureWorkspaceProfileIdentity(input.profile), () => {
      check(); return client.request<T>(method, params, timeout);
    });
    return held.response;
  };
  check();
  const context: AttachmentStoreContext = { profile: input.profile, server: input.server, workspacePath: input.cwd, isCurrent: () => { check(); return true; } };
  const store = new DraftAttachmentStore(); const owner = await connectionOwner(client);
  check();
  const selected = await Promise.all(input.localAttachmentIds!.map(id => store.load(context, id)));
  if (selected.some(row => !row || row.draftId !== input.attachmentDraftId)) throw new Error(t("new.draft_original_files_unavailable"));
  const results: StagedAttachment[] = [];
  const needingRetention: string[] = [];
  for (const original of selected) {
    check(); let row = original!;
    if (row.phase === "retained") {
      if (row.threadId !== threadId) throw new Error(t("new.draft_original_files_unavailable"));
    } else {
      if (row.phase !== "prepared" && row.uploadOwner !== owner && !(options.durable && row.phase === "uploaded")) {
        if (!input.reprepareInitialAttachments) throw new Error(t(options.durable ? "task.attachment_upload_unknown" : "new.draft_upload_unknown"));
        // This explicit action prepares the same local file for the original thread;
        // it never treats an unconfirmed old path as a resource owned by this client.
        row = await store.update(context, row, { phase: "prepared", path: undefined, uploadOwner: undefined }, threadId);
      }
      if (row.phase !== "uploaded") {
        if (row.phase !== "prepared") throw new Error(t("new.draft_upload_unknown"));
        const source = await store.source(context, row);
        if (await hashBoundedSource(source, () => { check(); return true; }) !== row.contentSha256) throw new Error(t("new.draft_original_files_unavailable"));
        row = await store.update(context, row, { phase: "uploading", uploadOwner: owner, threadId });
        let dispatched = false;
        try {
          const path = await uploadStagedAttachment(async (method, params, timeout) => {
            // Cancellation of a known upload is exact cleanup, never new work.
            if (method !== "attachment/upload/cancel") check();
            const alreadyDispatched = dispatched;
            dispatched = true;
            try {
              const reply = await request(method, params, timeout);
              if (method !== "attachment/upload/cancel") {
                try { check(); }
                catch (error) {
                  const owned = reply as { path?: unknown; upload_id?: unknown };
                  if (method === "attachment/upload/start" && typeof owned?.upload_id === "string" && owned.upload_id) await client.request("attachment/upload/cancel", { upload_id: owned.upload_id }, 10_000).catch(() => {});
                  if (["attachment/save", "attachment/upload/finish"].includes(method) && typeof owned?.path === "string" && owned.path) await client.request("attachment/delete", { path: owned.path }, 10_000).catch(() => {});
                  throw error;
                }
              }
              return reply;
            } catch (error) {
              if (!alreadyDispatched && error instanceof MobileRpcError && error.delivery === "not-sent") dispatched = false;
              throw error;
            }
          }, row.filename, row.size, async (offset, length) => {
            check(); const bytes = new Uint8Array(length);
            for (let at = 0; at < length; at += 64 * 1024) { check(); bytes.set(await source.read(offset + at, Math.min(64 * 1024, length - at)), at); }
            check(); return fromByteArray(bytes);
          }, { signal: options.signal, onProgress: options.onProgress,
            cleanupRequest: (method, params, timeout) => client.request(method, params, timeout) });
          check(); row = await store.update(context, row, { phase: "uploaded", path });
        } catch (error) {
          await store.update({ ...context, isCurrent: () => true }, row, { phase: dispatched ? "unknown" : "prepared", ...(dispatched ? {} : { uploadOwner: undefined }) }).catch(() => {});
          throw error;
        }
      }
      needingRetention.push(row.path!);
    }
    results.push({ filename: row.filename, mimeType: row.mimeType, fileSize: row.size, path: row.path! });
  }
  if (needingRetention.length) {
    check();
    const reply = await request<DurableTaskAttachmentsResult>(RETAIN_TASK_ATTACHMENTS,
      { threadId, paths: needingRetention, ...(options.durable ? { durable: true } : {}) });
    check();
    if (reply.retained !== true || !Array.isArray(reply.paths) || JSON.stringify([...reply.paths].sort()) !== JSON.stringify([...needingRetention].sort())) throw new Error(t("new.draft_upload_unknown"));
    if (options.durable && (!Array.isArray(reply.drafts) || reply.drafts.length !== needingRetention.length ||
      reply.drafts.some((draft, index) => draft.sourcePath !== needingRetention[index] || !draft.path)))
      throw new Error(t("task.attachment_preparation_unconfirmed"));
    for (const id of input.localAttachmentIds!) {
      const row = await store.load(context, id);
      if (!row || row.draftId !== input.attachmentDraftId) throw new Error(t("new.draft_original_files_unavailable"));
      if (row.phase !== "retained") {
        const path = options.durable ? reply.drafts.find(draft => draft.sourcePath === row.path)!.path : row.path!;
        await store.update(context, row, { phase: "retained", threadId, path });
        const result = results.find(item => item.path === row.path);
        if (result) result.path = path;
      }
    }
  }
  return results;
}

/** Only an accepted original first turn permits removing these exact local sources. */
export async function completeInitialLegacyAttachments(input: TaskCreationInput, threadId: string): Promise<void> {
  if (input.attachmentTransport !== "legacy") return;
  const context = { profile: input.profile, server: input.server, workspacePath: input.cwd, isCurrent: () => true };
  const store = new DraftAttachmentStore();
  for (const id of input.localAttachmentIds ?? []) {
    const row = await store.load(context, id);
    if (!row) continue;
    if (row.draftId !== input.attachmentDraftId || row.phase !== "retained" || row.threadId !== threadId) throw new Error(t("new.draft_original_files_unavailable"));
    await store.discardSource(context, row, true);
  }
}
