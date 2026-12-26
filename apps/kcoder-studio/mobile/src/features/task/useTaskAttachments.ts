import { prepareAttachment } from "./prepareAttachment";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "@/i18n";
import {
  MAX_ATTACHMENTS_PER_TURN,
  remainingAttachmentSlots,
} from "@/components/attachment-selection";
import { uploadStagedAttachment } from "@/components/attachment-upload";
import { type StagedAttachment } from "@/runtime/task-runtime";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";
import { fromByteArray } from "base64-js";
import { captureAttachmentOwner } from "@/runtime/task-runtime/attachmentOwner";
import {
  previewableRasterMimeType,
  releaseLocalAttachmentPreview,
} from "./attachmentPreparation";
import { type AttachmentAsset } from "./types";
import type { useTaskHistory } from "./useTaskHistory";
import { useRetainedAttachmentOutbox, type RetainedAttachmentSelection } from "./useRetainedAttachmentOutbox";
import { taskAttachmentTransfers, type AttachmentTransfer } from "./taskAttachmentTransfers";
import { RETENTION_CAPABILITY } from "@/protocol/attachment-retention";
import { requestConfirmation } from "@/platform/confirmation";
export type { AttachmentTransfer } from "./taskAttachmentTransfers";

const noTransfers: AttachmentTransfer[] = [];
const noSubscription = () => () => {};

export function useTaskAttachments(context: ReturnType<typeof useTaskHistory>) {
  const {
    task,
    demo,
    attachments,
    setAttachmentSheet,
    setAttachmentLoading,
    attachmentBatchRunning,
    setAttachmentError,
  } = context;
  const retainedOutbox = useRetainedAttachmentOutbox(context);
  const uploads = !demo && context.profile && context.server && !task.client?.supportsExperimental(RETENTION_CAPABILITY)
    ? taskAttachmentTransfers(task, context.profile, context.server) : null;
  const ownedTransfers = useSyncExternalStore(uploads?.subscribe ?? noSubscription,
    uploads?.getSnapshot ?? (() => noTransfers), uploads?.getSnapshot ?? (() => noTransfers));
  useEffect(() => {
    let cancelled = false;
    void uploads?.restore().catch(error => {
      if (!cancelled) setAttachmentError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, [uploads]);
  const transferSequence = useRef(0);
  const transferControllers = useRef(new Map<number, AbortController>());
  const [transfers, setTransfers] = useState<{ owner: object; rows: AttachmentTransfer[] } | null>(null);
  const updateTransfer = (id: number, change: Partial<AttachmentTransfer> | null) => {
    if (!retainedOutbox.isPickerOwnerCurrent()) return;
    setTransfers(previous => previous?.owner === retainedOutbox.pickerOwner ? {
      ...previous, rows: change ? previous.rows.map(row => row.id === id ? { ...row, ...change } : row)
        : previous.rows.filter(row => row.id !== id),
    } : previous);
  };
  const cancelAttachmentTransfer = (id: number) => {
    if (uploads) {
      void uploads.cancel(id).catch(error => {
        if (retainedOutbox.isPickerOwnerCurrent()) setAttachmentError(error instanceof Error ? error.message : String(error));
      });
      return;
    }
    transferControllers.current.get(id)?.abort();
    transferControllers.current.delete(id);
    updateTransfer(id, null);
  };
  useEffect(() => () => {
    transferControllers.current.forEach(controller => controller.abort());
    transferControllers.current.clear();
  }, [retainedOutbox.pickerOwner]);
  const selectionBatch = useRef<{ owner: object } | null>(null);
  // Invalidate A before any B handler can run; stale A finally cannot release B.
  if (selectionBatch.current && selectionBatch.current.owner !== retainedOutbox.pickerOwner) {
    selectionBatch.current = null;
    attachmentBatchRunning.current = false;
  }
  useEffect(() => {
    if (!selectionBatch.current) setAttachmentLoading(false);
  }, [retainedOutbox.pickerOwner]);
  const stageOne = async (asset: AttachmentAsset, selectedCount: number,
    retained: RetainedAttachmentSelection | null = retainedOutbox.captureSelection(),
    isSelectionCurrent: () => boolean = retainedOutbox.isPickerOwnerCurrent,
    transfer?: { signal: AbortSignal; progress(value: number): void; uploading(): void },
  ) => {
    if (uploads) return uploads.stage(asset);
    const owner = captureAttachmentOwner(task, () => isSelectionCurrent() && (!retained || retained.isCurrent()));
    const check = () => {
      if (transfer?.signal.aborted) throw Object.assign(new Error(t("task.attachment_cancelled")), { name: "AbortError" });
      owner.check();
    };
    check();
    if (!demo && context.draftAttachmentsSupported === false) throw new Error(t("task.draft_attachments_backend_outdated"));
    if (selectedCount >= MAX_ATTACHMENTS_PER_TURN)
      throw new Error(t("task.a_turn_can_have_at_most_attachments", { p0: MAX_ATTACHMENTS_PER_TURN }));
    const prepared = await prepareAttachment(asset, check, transfer?.signal);
    check();
    const { filename, mimeType, size: fileSize, blob } = prepared;
    transfer?.uploading();
    if (retained) {
      if (!blob) throw new Error(t("task.attachment_owner_changed"));
      await retained.stage(filename, mimeType, blob);
      return;
    }
    let path = `/demo/attachments/${filename}`;
    if (!demo) {
      path = await uploadStagedAttachment(owner.request, filename, fileSize,
        async (offset, length) => fromByteArray(await prepared.source.read(offset, length)),
        { signal: transfer?.signal, isCurrent: owner.current, onProgress: transfer?.progress, cleanupRequest: owner.cleanup });
      if (!owner.current() || transfer?.signal.aborted) {
        void owner.cleanup("attachment/delete", { path }).catch(() => {});
        check();
      }
    }
    check();
    const localPreviewUri = previewableRasterMimeType(mimeType)
      ? blob ? URL.createObjectURL(blob) : prepared.uri : undefined;
    const attachment = {
      filename, mimeType, fileSize, path, localPreviewUri,
      ownsLocalPreviewUri: Boolean(localPreviewUri && Platform.OS === "web"),
    };
    await context.addDraftAttachment(attachment);
  };

  const runAttachmentSelection = async (
    select: () => Promise<AttachmentAsset[]>,
  ) => {
    if (attachmentBatchRunning.current || uploads?.selecting) return;
    if (uploads) uploads.selecting = true;
    const batch = { owner: retainedOutbox.pickerOwner };
    selectionBatch.current = batch;
    const isBatchCurrent = () => selectionBatch.current === batch && retainedOutbox.isPickerOwnerCurrent();
    attachmentBatchRunning.current = true;
    setAttachmentLoading(true);
    setAttachmentError(null);
    const failures: string[] = [];
    let retained: RetainedAttachmentSelection | null = null;
    try {
      // Malformed negotiated admission is a visible failure, never legacy fallback.
      if (!uploads) retained = retainedOutbox.captureSelection();
      const assets = await select();
      if (uploads) {
        if (isBatchCurrent()) setAttachmentSheet(false);
        for (const asset of assets) {
          const before = uploads.getSnapshot();
          try { await uploads.stage(asset); }
          catch (error) {
            // Per-file failures already live on their row; do not repeat them above the composer.
            if (uploads.getSnapshot() === before && isBatchCurrent())
              setAttachmentError(error instanceof Error ? error.message : String(error));
          }
        }
        return;
      }
      if (!isBatchCurrent() || (retained && !retained.isCurrent()) || assets.length === 0) return;
      const queued = assets.map(asset => {
        const id = ++transferSequence.current;
        const controller = new AbortController();
        transferControllers.current.set(id, controller);
        return { asset, controller, id };
      });
      if (!retained) {
        setAttachmentSheet(false);
        setTransfers({ owner: retainedOutbox.pickerOwner,
          rows: queued.map(({ id, asset }) => ({ id, filename: asset.name, progress: 0, phase: "preparing" })) });
      }
      let selectedCount = attachments.length + retainedOutbox.rows.length;
      for (const { asset, id, controller } of queued) {
        if (!isBatchCurrent()) return;
        if (controller.signal.aborted) continue;
        try {
          await stageOne(asset, selectedCount, retained, isBatchCurrent, {
            signal: controller.signal,
            progress: progress => updateTransfer(id, { progress }),
            uploading: () => updateTransfer(id, { phase: "uploading" }),
          });
          selectedCount += 1;
          updateTransfer(id, null);
        } catch (value) {
          if (!controller.signal.aborted) {
            const error = value instanceof Error ? value.message : String(value);
            failures.push(`${asset.name}：${error}`);
            updateTransfer(id, { phase: "failed", error });
          }
        } finally { transferControllers.current.delete(id); }
      }
      if (!isBatchCurrent()) return;
      if (failures.length > 0) setAttachmentError(t("task.could_not_add_these_attachments", { p0: failures.join("\n") }));
      else setAttachmentSheet(false);
    } catch (value) {
      if (isBatchCurrent()) setAttachmentError(value instanceof Error ? value.message : String(value));
    } finally {
      if (uploads) uploads.selecting = false;
      if (selectionBatch.current === batch) {
        selectionBatch.current = null;
        attachmentBatchRunning.current = false;
        if (retainedOutbox.isPickerOwnerCurrent()) setAttachmentLoading(false);
      }
    }
  };

  const pickFile = async () => {
    await runAttachmentSelection(async () => {
      const slots = remainingAttachmentSlots(attachments.length + retainedOutbox.rows.length);
      if (slots === 0)
        throw new Error(
          t("task.a_turn_can_have_at_most_attachments", {
            p0: MAX_ATTACHMENTS_PER_TURN,
          }),
        );
      const result = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: true,
      });
      return (result.assets ?? []).slice(0, slots).map((asset) => ({
        uri: asset.uri,
        name: asset.name,
        mimeType: asset.mimeType,
        size: asset.size,
        blob: asset.file,
      }));
    });
  };

  const pickImage = async () => {
    await runAttachmentSelection(async () => {
      const slots = remainingAttachmentSlots(attachments.length + retainedOutbox.rows.length);
      if (slots === 0)
        throw new Error(
          t("task.a_turn_can_have_at_most_attachments", {
            p0: MAX_ATTACHMENTS_PER_TURN,
          }),
        );
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        quality: 1,
        base64: Platform.OS === "web",
        allowsMultipleSelection: true,
        selectionLimit: slots,
      });
      return (result.assets ?? []).slice(0, slots).map((asset, index) => ({
        uri: asset.uri,
        name: asset.fileName ?? `image-${Date.now()}-${index + 1}.jpg`,
        mimeType: asset.mimeType,
        size: asset.fileSize,
        base64: asset.base64,
      }));
    });
  };

  const takePhoto = async () => {
    await runAttachmentSelection(async () => {
      const slots = remainingAttachmentSlots(attachments.length + retainedOutbox.rows.length);
      if (slots === 0)
        throw new Error(
          t("task.a_turn_can_have_at_most_attachments", {
            p0: MAX_ATTACHMENTS_PER_TURN,
          }),
        );
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted)
        throw new Error(
          t("task.camera_permission_is_required_to_take_photos_you"),
        );
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ["images"],
        quality: 1,
        base64: Platform.OS === "web",
      });
      const asset = result.assets?.[0];
      return asset
        ? [
            {
              uri: asset.uri,
              name: asset.fileName ?? `camera-${Date.now()}.jpg`,
              mimeType: asset.mimeType,
              size: asset.fileSize,
              base64: asset.base64,
            },
          ]
        : [];
    });
  };

  const removeAttachment = async (attachment: StagedAttachment) => {
    const owner = captureAttachmentOwner(task, retainedOutbox.isPickerOwnerCurrent);
    setAttachmentError(null);
    try {
      await context.removeDraftAttachments(new Set([attachment.path]));
    } catch (value) {
      if (!retainedOutbox.isPickerOwnerCurrent()) return;
      setAttachmentError(
        t("task.unable_to_remove", {
          p0: attachment.filename,
          p1: value instanceof Error ? value.message : String(value),
        }),
      );
      return;
    }
    releaseLocalAttachmentPreview(attachment);
    if (context.pendingAttachmentSubmissions.current.has(attachment.path)) {
      context.removedPendingAttachments.current.add(attachment.path);
    } else if (!demo && owner.current()) {
      try { await owner.request("attachment/delete", { path: attachment.path }); }
      catch { if (owner.current()) setAttachmentError(t("task.draft_attachment_cleanup_unconfirmed", { p0: attachment.filename })); }
    }
  };
  return {
    ...context,
    retainedOutbox,
    attachmentTransfers: uploads ? ownedTransfers : transfers?.owner === retainedOutbox.pickerOwner ? transfers.rows : [],
    cancelAttachmentTransfer,
    retryAttachmentTransfer: async (id: number) => {
      const row = ownedTransfers.find(item => item.id === id);
      if (!uploads || !row) return;
      if (row.reprepare) {
        requestConfirmation({ title: t("task.reprepare_attachment_upload"), message: t("task.attachment_upload_unknown"),
          confirmLabel: t("task.reprepare_attachment_upload"),
          onConfirm: () => { void uploads.retry(id, true).catch(() => {}); } });
        return;
      }
      // Retry is explicit. Unknown wire effects are never replayed automatically.
      await uploads.retry(id, row.reprepare).catch(() => {});
    },
    stageOne,
    runAttachmentSelection,
    pickFile,
    pickImage,
    takePhoto,
    removeAttachment,
  };
}
