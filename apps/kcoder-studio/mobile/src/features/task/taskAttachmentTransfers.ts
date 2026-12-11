import { GatewayRpcClient, retainedConnectionOwner } from "@/gateway/rpc";
import type { GatewayProfile, KCoderServer } from "@/gateway/types";
import type { TaskRuntime } from "@/runtime/task-runtime/core";
import { prepareInitialLegacyAttachments } from "@/runtime/task-runtime/initialLegacyAttachments";
import { DURABLE_DRAFT_CAPABILITY } from "../../../../shared/attachmentRetention";
import { DraftAttachmentStore, type DraftAttachmentRecord } from "@/storage/draft-attachment-store";
import { appendWorkspaceComposerAttachment } from "@/storage/workspace-preferences";
import { MAX_ATTACHMENTS_PER_TURN } from "@/components/attachment-selection";
import { t } from "@/i18n";
import { composerAttachmentsFor } from "./composerAttachmentState";
import type { AttachmentAsset } from "./types";
import { wireAttachment } from "./attachmentPreparation";

export interface AttachmentTransfer {
  id: number;
  filename: string;
  progress: number;
  phase: "preparing" | "uploading" | "failed";
  error?: string;
  reprepare?: boolean;
}
interface Transfer {
  view: AttachmentTransfer;
  abort: AbortController;
  record?: DraftAttachmentRecord;
  pending?: Promise<void>;
}

/** Finite, task-owned uploads. Navigation never cancels work or redirects its destination. */
export class TaskAttachmentTransfers {
  private readonly profile: GatewayProfile;
  private readonly server: KCoderServer;
  private readonly threadId: string;
  private readonly cwd: string;
  private readonly expectedSessionAddress;
  private appServerId: string | null;
  private readonly store = new DraftAttachmentStore();
  private readonly draft;
  private readonly transfers = new Map<number, Transfer>();
  private readonly listeners = new Set<() => void>();
  private sequence = 0;
  private snapshot: AttachmentTransfer[] = [];
  private restorePromise?: Promise<void>;
  selecting = false;
  constructor(private readonly task: TaskRuntime, profile: GatewayProfile, server: KCoderServer) {
    this.profile = JSON.parse(JSON.stringify(profile)) as GatewayProfile;
    this.server = JSON.parse(JSON.stringify(server)) as KCoderServer;
    const snapshot = task.getSnapshot();
    this.threadId = snapshot.threadId;
    this.cwd = snapshot.cwd;
    const address = task.reconnectContext?.expectedSessionAddress;
    this.expectedSessionAddress = address && { ...address };
    this.appServerId = task.client?.getAppServerId() ?? null;
    this.draft = composerAttachmentsFor(task, this.profile, this.server);
  }
  private get draftId() { return `task:${this.threadId}`; }
  private context(signal?: AbortSignal) {
    return { profile: this.profile, server: this.server, workspacePath: this.cwd, isCurrent: () => !signal?.aborted };
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish() {
    this.snapshot = [...this.transfers.values()].map(entry => ({ ...entry.view }));
    for (const listener of this.listeners) listener();
  }
  private add(filename: string, record?: DraftAttachmentRecord): Transfer {
    const entry: Transfer = { view: { id: ++this.sequence, filename, progress: 0, phase: "preparing" },
      abort: new AbortController(), record };
    this.transfers.set(entry.view.id, entry);
    return entry;
  }
  restore(): Promise<void> {
    return this.restorePromise ??= this.store.list(this.context(), this.draftId).then(rows => {
      for (const row of rows) {
        if ([...this.transfers.values()].some(entry => entry.record?.id === row.id)) continue;
        const entry = this.add(row.filename, row);
        entry.view.phase = "failed";
        entry.view.error = t("task.attachment_upload_preserved");
        entry.view.reprepare = row.phase === "unknown" || row.phase === "uploading";
      }
      this.publish();
    }).catch(error => { this.restorePromise = undefined; throw error; });
  }
  async stage(asset: AttachmentAsset): Promise<void> {
    await this.restore();
    if (this.transfers.size + this.draft.rows.current.length >= MAX_ATTACHMENTS_PER_TURN)
      throw new Error(t("task.a_turn_can_have_at_most_attachments", { p0: MAX_ATTACHMENTS_PER_TURN }));
    const entry = this.add(asset.name);
    this.publish();
    const pending = (async () => {
      const check = () => {
        if (entry.abort.signal.aborted) throw new Error(t("task.attachment_cancelled"));
      };
      const { prepareAttachment } = await import("./prepareAttachment");
      const prepared = await prepareAttachment(asset, check, entry.abort.signal);
      entry.record = await this.store.prepare(this.context(entry.abort.signal), this.draftId,
        prepared.filename, prepared.mimeType, prepared.source);
      await this.upload(entry);
    })();
    entry.pending = pending;
    try { await pending; }
    catch (error) { this.failed(entry, error); throw error; }
    finally { entry.pending = undefined; }
  }
  private failed(entry: Transfer, error: unknown) {
    entry.view.phase = "failed";
    entry.view.error = entry.abort.signal.aborted ? t("task.attachment_cancelled")
      : error instanceof Error ? error.message : String(error);
    entry.view.reprepare = entry.record?.phase === "unknown" || entry.record?.phase === "uploading";
    this.publish();
  }
  private async upload(entry: Transfer, reprepare = false) {
    if (!entry.record) throw new Error(t("task.unable_to_read_the_selected_file"));
    // Reuse the byte journal and original-thread recovery contract. No retained-V1 gate.
    const row = await this.store.load(this.context(), entry.record.id);
    if (!row || row.draftId !== this.draftId) throw new Error(t("task.attachment_owner_changed"));
    entry.record = row;
    entry.view.phase = "uploading";
    entry.view.error = undefined;
    this.publish();
    let client: GatewayRpcClient | undefined;
    try {
      // A server ID is a mutable Gateway route. Match the task's bound runtime,
      // rather than trusting that a newly opened route still reaches that runtime.
      const original = this.task.client;
      if (original?.matchesRuntimeOwner(this.profile, this.server, this.cwd))
        this.appServerId = original.getAppServerId();
      const expected = this.appServerId;
      if (!expected) throw new Error(t("task.attachment_target_unconfirmed"));
      client = await GatewayRpcClient.connect(this.profile, this.server, this.cwd, "runtime", { signal: entry.abort.signal });
      if (client.getAppServerId() !== expected) throw new Error(t("task.attachment_target_unconfirmed"));
      if (this.expectedSessionAddress) client.expectSessionAddress(this.expectedSessionAddress);
      if (!client.supportsExperimental(DURABLE_DRAFT_CAPABILITY))
        throw new Error(t("task.draft_attachments_backend_outdated"));
      const current = () => !entry.abort.signal.aborted && !this.task.isHistoryReadOnly();
      const [attachment] = await prepareInitialLegacyAttachments(client, {
        profile: this.profile, server: this.server, cwd: this.cwd,
        localAttachmentIds: [row.id], attachmentDraftId: this.draftId, reprepareInitialAttachments: reprepare,
      }, this.threadId, current, { durable: true, signal: entry.abort.signal,
        onProgress: progress => { entry.view.progress = progress; this.publish(); } });
      if (!attachment) throw new Error(t("task.attachment_preparation_unconfirmed"));
      // The visible task must not race a still-live uploader for this same durable path.
      await client.closeAndWait();
      client = undefined;
      await this.draft.serialize(async () => {
        if (!current()) throw new Error(t("task.attachment_cancelled"));
        const saved = await appendWorkspaceComposerAttachment(this.profile, this.server, this.threadId, attachment,
          this.draft.rows.current.map(wireAttachment));
        this.draft.writeFailed = false;
        this.draft.publish(saved);
      });
      // The original task's persisted durable reference now owns these bytes.
      const retained = await this.store.load(this.context(), row.id);
      if (retained) await this.store.discardSource(this.context(), retained, true);
      this.transfers.delete(entry.view.id);
      this.publish();
    } finally {
      client?.close();
      entry.record = await this.store.load(this.context(), row.id).catch(() => entry.record);
    }
  }
  async retry(id: number, reprepare = false): Promise<void> {
    const entry = this.transfers.get(id);
    if (!entry || entry.pending) return;
    entry.abort = new AbortController();
    const pending = this.upload(entry, reprepare);
    entry.pending = pending;
    try { await pending; }
    catch (error) { this.failed(entry, error); throw error; }
    finally { entry.pending = undefined; }
  }
  async cancel(id: number): Promise<void> {
    const entry = this.transfers.get(id);
    if (!entry) return;
    entry.abort.abort();
    await entry.pending?.catch(() => {});
    // Explicit removal affects only this transfer's local copy, never peer uploads.
    const row = entry.record && await this.store.load(this.context(), entry.record.id);
    if (row) await this.store.discardSource(this.context(), row, true);
    this.transfers.delete(id);
    this.publish();
  }
}

const owners = new WeakMap<TaskRuntime, Map<string, TaskAttachmentTransfers>>();
export function taskAttachmentTransfers(task: TaskRuntime, profile: GatewayProfile, server: KCoderServer) {
  const snapshot = task.getSnapshot();
  const key = JSON.stringify([retainedConnectionOwner(profile, server, snapshot.cwd, "runtime"), server.observationTargetIdentity, snapshot.threadId]);
  let scopes = owners.get(task);
  if (!scopes) { scopes = new Map(); owners.set(task, scopes); }
  let uploads = scopes.get(key);
  if (!uploads) { uploads = new TaskAttachmentTransfers(task, profile, server); scopes.set(key, uploads); }
  return uploads;
}
