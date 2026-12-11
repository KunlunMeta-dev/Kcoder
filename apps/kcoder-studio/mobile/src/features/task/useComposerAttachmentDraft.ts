import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DURABLE_DRAFT_CAPABILITY, RETAIN_TASK_ATTACHMENTS, type DurableTaskAttachmentsResult } from "../../../../shared/attachmentRetention";
import { captureAttachmentOwner } from "@/runtime/task-runtime/attachmentOwner";
import { t } from "@/i18n";
import { releaseLocalAttachmentPreview } from "./attachmentPreparation";
import type { AgentPanelProps, ComposerStagedAttachment } from "./types";
import { composerAttachmentsFor } from "./composerAttachmentState";
import { taskAttachmentTransfers, type AttachmentTransfer } from "./taskAttachmentTransfers";

const emptyTransfers: AttachmentTransfer[] = [];
const noSubscription = () => () => {};

/** The scoped workspace document owns unsent references; history owns sent files. */
export function useComposerAttachmentDraft(props: Pick<AgentPanelProps, "task" | "demo" | "profile" | "server" |
  "initialDraftAttachments" | "initialQueuedMessages" | "initialFailedSubmissions" | "onDraftAttachmentsChange">,
  workspaceReady: boolean, mounted: { current: boolean }) {
  const { task, demo } = props;
  const draftAttachmentsSupported = demo || task.client?.supportsExperimental?.(DURABLE_DRAFT_CAPABILITY) === true;
  const liveTask = useRef(task);
  liveTask.current = task;
  const state = composerAttachmentsFor(task, props.profile, props.server);
  const liveState = useRef(state);
  liveState.current = state;
  const attachments = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot);
  const uploads = !demo && props.profile && props.server ? taskAttachmentTransfers(task, props.profile, props.server) : null;
  // Sending observes the task's work even after its original picker view has gone away.
  useSyncExternalStore(uploads?.subscribe ?? noSubscription,
    uploads?.getSnapshot ?? (() => emptyTransfers), uploads?.getSnapshot ?? (() => emptyTransfers));
  const hasPendingAttachmentTransfers = () => uploads?.getSnapshot().some(row => row.phase !== "failed") ?? false;
  const stagedAttachmentsRef = state.rows;
  const [hydrated, setHydrated] = useState(state.initialized);
  const save = useRef(props.onDraftAttachmentsChange);
  save.current = props.onDraftAttachmentsChange;
  const [retry, setRetry] = useState(0);
  const [validation, setValidation] = useState({ client: task.client, generation: task.clientGeneration,
    paths: new Set<string>(), error: null as string | null });
  const validated = useRef(validation);
  validated.current = validation;
  const current = () => mounted.current && liveTask.current === task && liveState.current === state && !task.isDisposed();
  const publish = state.publish;
  const setAttachments = (update: ComposerStagedAttachment[] | ((previous: ComposerStagedAttachment[]) => ComposerStagedAttachment[])) =>
    publish(typeof update === "function" ? update(stagedAttachmentsRef.current) : update);
  const persist = async (next: ComposerStagedAttachment[]) => {
    try {
      if (!demo && next.length && !save.current) throw new Error(t("task.draft_attachments_not_saved"));
      await save.current?.(next.length ? next.map(({ filename, mimeType, fileSize, path }) =>
        ({ filename, mimeType, fileSize, path })) : undefined);
      state.writeFailed = false;
    } catch (error) { state.writeFailed = true; throw error; }
  };
  const serialize = <T,>(operation: () => Promise<T>) => state.serialize(operation);
  const retain = async (owner: ReturnType<typeof captureAttachmentOwner>, paths: string[]) => {
    if (demo || !paths.length) return paths.map(path => ({ sourcePath: path, path }));
    if (!draftAttachmentsSupported) throw new Error(t("task.draft_attachments_backend_outdated"));
    const reply = await owner.request<DurableTaskAttachmentsResult>(RETAIN_TASK_ATTACHMENTS,
      { threadId: owner.threadId, paths, durable: true }, 10_000);
    owner.check();
    if (reply.retained !== true || !Array.isArray(reply.paths) ||
        JSON.stringify([...reply.paths].sort()) !== JSON.stringify([...paths].sort()) || !Array.isArray(reply.drafts) ||
        reply.drafts.length !== paths.length || reply.drafts.some((draft, index) => draft.sourcePath !== paths[index] || !draft.path))
      throw new Error(t("task.attachment_preparation_unconfirmed"));
    return reply.drafts;
  };

  useEffect(() => {
    if (!workspaceReady) return;
    // A crash may occur after journaling a send but before clearing its draft.
    // That stable send identity must be reconciled, never restored as a new draft.
    const submitted = new Set([...(props.initialQueuedMessages ?? []), ...(props.initialFailedSubmissions ?? [])]
      .flatMap(message => message.attachments.map(item => item.path)));
    if (state.initialized) {
      const unsent = stagedAttachmentsRef.current.filter(item => !submitted.has(item.path));
      if (unsent.length !== stagedAttachmentsRef.current.length) { state.needsPrune = true; publish(unsent); }
      setHydrated(true);
      return;
    }
    state.initialized = true;
    // A background upload may finish between screen storage hydration and this effect.
    const initial = [...new Map([...(props.initialDraftAttachments ?? []), ...stagedAttachmentsRef.current]
      .map(item => [item.path, item])).values()];
    const unsent = initial.filter(item => !submitted.has(item.path));
    state.needsPrune = initial.length !== unsent.length;
    publish(unsent);
    setHydrated(true);
  }, [state, workspaceReady, props.initialDraftAttachments, props.initialQueuedMessages, props.initialFailedSubmissions]);

  const generation = task.clientGeneration;
  const client = task.client;
  const connected = task.getSnapshot().connected;
  useEffect(() => {
    if (!hydrated || !workspaceReady || !connected || !current()) return;
    if (!draftAttachmentsSupported) {
      setValidation({ client, generation, paths: new Set(), error: t("task.draft_attachments_backend_outdated") });
      return;
    }
    let cancelled = false;
    const owner = captureAttachmentOwner(task, () => !cancelled && current());
    const checked = validated.current.client === client && validated.current.generation === generation
      ? new Set(validated.current.paths) : new Set<string>();
    void serialize(async () => {
      owner.check();
      // Persist pruning of draft references already owned by the send journal,
      // and allow an explicit retry after local storage failed.
      if (state.needsPrune || state.writeFailed) {
        await persist(stagedAttachmentsRef.current);
        state.needsPrune = false;
      }
      const pending = stagedAttachmentsRef.current.filter(item => !checked.has(item.path));
      let next = stagedAttachmentsRef.current;
      const unavailable: string[] = [];
      for (const item of pending) {
        try {
          const [draft] = await retain(owner, [item.path]);
          if (!demo) {
            const result = await owner.request<{ offset: number; totalSize: number; size: number; contentBase64: string }>(
              "attachment/read/chunk", { threadId: owner.threadId, path: draft.path, offset: 0, length: 1 }, 10_000);
            owner.check();
            if (result.offset !== 0 || result.totalSize !== item.fileSize || result.size !== Math.min(1, item.fileSize) ||
                typeof result.contentBase64 !== "string" || result.contentBase64.length !== (item.fileSize ? 4 : 0))
              throw new Error(t("task.the_appserver_returned_an_invalid_attachment_size"));
          }
          checked.add(draft.path);
          if (draft.path !== item.path) next = next.map(value => value.path === item.path ? { ...value, path: draft.path } : value);
        } catch { owner.check(); unavailable.push(item.filename); }
      }
      owner.check();
      if (next !== stagedAttachmentsRef.current) { await persist(next); owner.check(); publish(next); }
      setValidation({ client, generation, paths: checked,
        error: unavailable.length ? t("task.draft_attachments_unconfirmed", { p0: unavailable.join(", ") }) : null });
    }).catch(() => {
      if (owner.current()) setValidation({ client, generation, paths: checked,
        error: state.writeFailed ? t("task.draft_attachments_not_saved") :
          t("task.draft_attachments_unconfirmed", { p0: stagedAttachmentsRef.current.map(item => item.filename).join(", ") }) });
    });
    return () => { cancelled = true; };
  }, [task, hydrated, workspaceReady, attachments, connected, client, generation, retry, draftAttachmentsSupported]);

  const addDraftAttachment = (attachment: ComposerStagedAttachment) => {
    const owner = captureAttachmentOwner(task, current);
    return serialize(async () => {
      owner.check();
      let path: string;
      try { path = (await retain(owner, [attachment.path]))[0].path; }
      catch (error) {
        if (!owner.current()) { releaseLocalAttachmentPreview(attachment); throw error; }
        // Retain may have committed before its receipt was lost. Preserve the
        // original lookup identity; never delete or upload under a fresh ID.
        const next = [...stagedAttachmentsRef.current, attachment];
        await persist(next).catch(() => {});
        publish(next);
        if (current()) setValidation({ client: task.client, generation: task.clientGeneration, paths: new Set(), error:
          t(draftAttachmentsSupported ? "task.draft_attachments_unconfirmed" : "task.draft_attachments_backend_outdated", { p0: attachment.filename }) });
        throw error;
      }
      const next = [...stagedAttachmentsRef.current, { ...attachment, path }];
      try { await persist(next); }
      catch (error) {
        // Keep the known reference visible and pinned when persistence is
        // uncertain. Retrying storage is safe; deleting these bytes is not.
        publish(next);
        if (current()) setValidation({ client: task.client, generation: task.clientGeneration, paths: new Set(),
          error: t("task.draft_attachments_not_saved") });
        throw error;
      }
      publish(next);
      if (path !== attachment.path && owner.current()) void owner.cleanup("attachment/delete", { path: attachment.path }).catch(() => {});
    });
  };
  const removeDraftAttachments = (paths: ReadonlySet<string>) => serialize(async () => {
    if (!current()) throw new Error(t("task.attachment_owner_changed"));
    const next = stagedAttachmentsRef.current.filter(item => !paths.has(item.path));
    await persist(next);
    publish(next);
  });
  const draftAttachmentsReady = hydrated && !state.writeFailed && (!attachments.length || (connected &&
    validation.client === client && validation.generation === generation && !validation.error &&
    attachments.every(item => validation.paths.has(item.path))));
  return { attachments, setAttachments, stagedAttachmentsRef, addDraftAttachment, removeDraftAttachments,
    hasPendingAttachmentTransfers,
    draftAttachmentsReady, draftAttachmentsSupported, draftAttachmentError: attachments.length ? validation.error : null,
    retryDraftAttachments: () => setRetry(value => value + 1) };
}
