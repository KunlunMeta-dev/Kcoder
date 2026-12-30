import { t } from "@/i18n";
import {
  MAX_ATTACHMENT_BYTES,
} from "@/components/attachment-upload";
import { TaskRuntime, type StagedAttachment } from "@/runtime/task-runtime";
import { fromByteArray } from "base64-js";
import { MAX_IMAGE_BYTES } from "../../../../shared/attachmentImagePolicy";
import { captureAttachmentOwner } from "@/runtime/task-runtime/attachmentOwner";
import { readAttachmentBytes } from "@/runtime/task-runtime/attachmentRead";
import { File as ExpoFile } from "expo-file-system";
import { cacheDirectory } from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform } from "react-native";
import { previewableRasterMimeType } from "./attachmentPreparation";

export function useAttachmentAccess(
  attachment: StagedAttachment,
  task: TaskRuntime,
  localPreviewUri?: string,
) {
  const { threadId, cwd } = task.getSnapshot();
  const client = task.client;
  const generation = task.clientGeneration;
  const ownerRef = useRef({ task, threadId, cwd, client, generation, path: attachment.path });
  if (
    ownerRef.current.task !== task ||
    ownerRef.current.threadId !== threadId ||
    ownerRef.current.path !== attachment.path || ownerRef.current.client !== client ||
    ownerRef.current.generation !== generation || ownerRef.current.cwd !== cwd
  ) {
    ownerRef.current = { task, threadId, cwd, client, generation, path: attachment.path };
  }
  const owner = ownerRef.current;
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isOwnerCurrent = (candidate: typeof owner) =>
    mountedRef.current &&
    ownerRef.current === candidate &&
    !candidate.task.isDisposed() &&
    candidate.task.getSnapshot().threadId === candidate.threadId &&
    candidate.task.client === candidate.client && candidate.task.clientGeneration === candidate.generation &&
    candidate.task.getSnapshot().cwd === candidate.cwd;
  const [loadingState, setLoadingState] = useState<{
    owner: typeof owner;
    value: boolean;
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    owner: typeof owner;
    value: string | null;
  } | null>(null);
  const [previewUriState, setPreviewUriState] = useState<{
    owner: typeof owner;
    value: string | null;
  } | null>(null);
  const [previewFailedState, setPreviewFailedState] = useState<{
    owner: typeof owner;
    value: boolean;
  } | null>(null);
  const loading = loadingState?.owner === owner ? loadingState.value : false;
  const error = errorState?.owner === owner ? errorState.value : null;
  const previewUri =
    previewUriState?.owner === owner ? previewUriState.value : null;
  const previewFailed =
    previewFailedState?.owner === owner ? previewFailedState.value : false;
  const setLoading = (value: boolean) => setLoadingState({ owner, value });
  const setError = (value: string | null) => setErrorState({ owner, value });
  const setPreviewUri = (value: string | null) =>
    setPreviewUriState({ owner, value });
  const setPreviewFailed = (value: boolean) =>
    setPreviewFailedState({ owner, value });
  const [inlinePreviewState, setInlinePreviewState] = useState<{
    owner: typeof owner;
    value: string;
  } | null>(null);
  const [inlinePreviewLoadingState, setInlinePreviewLoadingState] = useState<{
    owner: typeof owner;
    value: boolean;
  } | null>(null);
  const inlinePreviewRequestRef = useRef<{
    owner: typeof owner;
    promise: Promise<string | null>;
  } | null>(null);
  const inlinePreviewUri =
    localPreviewUri ??
    (inlinePreviewState?.owner === owner ? inlinePreviewState.value : null);
  const inlinePreviewLoading =
    inlinePreviewLoadingState?.owner === owner
      ? inlinePreviewLoadingState.value
      : false;
  const previewMime = attachment.fileSize <= MAX_IMAGE_BYTES
    ? previewableRasterMimeType(attachment.mimeType) : null;
  const closePreview = () => {
    setPreviewUri(null);
    setPreviewFailed(false);
    setError(null);
  };
  const readPreview = async (): Promise<string> => {
    const transfer = captureAttachmentOwner(task, () => isOwnerCurrent(owner));
    const chunks: Uint8Array[] = [];
    await readAttachmentBytes(transfer, attachment.path, attachment.fileSize, MAX_IMAGE_BYTES, bytes => chunks.push(bytes));
    transfer.check();
    const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return `data:${previewMime};base64,${fromByteArray(bytes)}`;
  };
  const saveOrShare = async () => {
    const transfer = captureAttachmentOwner(task, () => isOwnerCurrent(owner));
    if (Platform.OS === "web" && globalThis.document) {
      const chunks: ArrayBuffer[] = [];
      await readAttachmentBytes(transfer, attachment.path, attachment.fileSize, MAX_ATTACHMENT_BYTES,
        bytes => chunks.push(Uint8Array.from(bytes).buffer));
      transfer.check();
      const url = URL.createObjectURL(new Blob(chunks, { type: attachment.mimeType }));
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = attachment.filename;
        anchor.rel = "noopener";
        document.body.appendChild(anchor);
        try { anchor.click(); } finally { anchor.remove(); }
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1_000); }
      return;
    }
    if (!cacheDirectory) throw new Error(t("task.no_attachment_cache_directory_is_available_on_this"));
    const safeName = attachment.filename.replace(/[^A-Za-z0-9._-]/g, "_") || "attachment";
    const file = new ExpoFile(`${cacheDirectory}kcoder-${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`);
    file.create({ overwrite: false, intermediates: true });
    let keepFile = false;
    try {
      const handle = file.open();
      try {
        await readAttachmentBytes(transfer, attachment.path, attachment.fileSize, MAX_ATTACHMENT_BYTES,
          bytes => handle.writeBytesSync(bytes));
      } finally { handle.close(); }
      transfer.check();
      const canShare = await Sharing.isAvailableAsync();
      transfer.check();
      if (canShare) await Sharing.shareAsync(file.uri, { mimeType: attachment.mimeType, dialogTitle: t("task.share", { p0: attachment.filename }) });
      else {
        await Linking.openURL(file.uri);
        // An external viewer may still be reading this explicit cache file.
        keepFile = true;
      }
    } finally { if (!keepFile) file.delete(); }
  };
  const open = async () => {
    if (loading) return;
    const requestOwner = owner;
    if (!isOwnerCurrent(requestOwner)) return;
    if (previewMime && localPreviewUri) {
      setError(null);
      setPreviewFailed(false);
      setPreviewUri(localPreviewUri);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      if (previewMime) {
        const uri = await loadInlinePreview();
        if (!uri || !isOwnerCurrent(requestOwner)) return;
        setPreviewFailed(false);
        setPreviewUri(uri);
      } else await saveOrShare();
    } catch (value) {
      if (isOwnerCurrent(requestOwner))
        setError(value instanceof Error ? value.message : String(value));
    } finally {
      if (isOwnerCurrent(requestOwner)) setLoading(false);
    }
  };
  const loadInlinePreview = async (): Promise<string | null> => {
    if (!previewMime || !isOwnerCurrent(owner)) return null;
    if (localPreviewUri) return localPreviewUri;
    if (inlinePreviewState?.owner === owner) return inlinePreviewState.value;
    if (inlinePreviewRequestRef.current?.owner === owner)
      return inlinePreviewRequestRef.current.promise;

    const requestOwner = owner;
    const promise = (async () => {
      if (isOwnerCurrent(requestOwner)) {
        setInlinePreviewLoadingState({ owner: requestOwner, value: true });
        setError(null);
      }
      try {
        const uri = await readPreview();
        if (!isOwnerCurrent(requestOwner)) return null;
        if (isOwnerCurrent(requestOwner))
          setInlinePreviewState({ owner: requestOwner, value: uri });
        return uri;
      } catch (value) {
        if (isOwnerCurrent(requestOwner))
          setError(value instanceof Error ? value.message : String(value));
        return null;
      } finally {
        if (isOwnerCurrent(requestOwner))
          setInlinePreviewLoadingState({ owner: requestOwner, value: false });
      }
    })();
    inlinePreviewRequestRef.current = { owner: requestOwner, promise };
    try {
      return await promise;
    } finally {
      if (inlinePreviewRequestRef.current?.promise === promise)
        inlinePreviewRequestRef.current = null;
    }
  };
  const showInlinePreview = () => {
    if (!isOwnerCurrent(owner)) return;
    const uri =
      localPreviewUri ??
      (inlinePreviewState?.owner === owner ? inlinePreviewState.value : null);
    if (!uri) return;
    setError(null);
    setPreviewFailed(false);
    setPreviewUri(uri);
  };
  const download = async () => {
    const requestOwner = owner;
    if (!isOwnerCurrent(requestOwner)) return;
    setLoading(true);
    setError(null);
    try {
      await saveOrShare();
    } catch (value) {
      if (isOwnerCurrent(requestOwner))
        setError(value instanceof Error ? value.message : String(value));
    } finally {
      if (isOwnerCurrent(requestOwner)) setLoading(false);
    }
  };
  return {
    loading,
    error,
    previewUri,
    previewFailed,
    previewMime,
    inlinePreviewUri,
    inlinePreviewLoading,
    closePreview,
    open,
    loadInlinePreview,
    showInlinePreview,
    download,
    setError,
    setPreviewFailed,
  };
}

export type AttachmentAccess = ReturnType<typeof useAttachmentAccess>;
