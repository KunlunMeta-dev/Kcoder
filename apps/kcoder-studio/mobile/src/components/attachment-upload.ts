import {
  ATTACHMENT_CHUNK_BYTES,
  DIRECT_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_BYTES,
} from "@/protocol/attachment-limits";
import { t } from "@/i18n";

export { ATTACHMENT_CHUNK_BYTES, DIRECT_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES };

type AttachmentRequest = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

export interface AttachmentUploadOptions {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  onProgress?: (progress: number) => void;
  cleanupRequest?: AttachmentRequest;
}

export async function uploadStagedAttachment(
  request: AttachmentRequest,
  filename: string,
  size: number,
  readBase64Chunk: (offset: number, length: number) => Promise<string>,
  options: AttachmentUploadOptions = {},
): Promise<string> {
  const check = () => {
    if (options.signal?.aborted) throw Object.assign(new Error(t("task.attachment_cancelled")), { name: "AbortError" });
    if (options.isCurrent && !options.isCurrent()) throw new Error(t("task.attachment_owner_changed"));
  };
  const cleanup = (method: string, params: Record<string, unknown>) => {
    void (options.cleanupRequest ?? request)(method, params, 10_000).catch(() => {});
  };
  const wait = async <T>(pending: Promise<T>, lateCleanup?: (value: T) => void): Promise<T> => {
    const checked = pending.then(value => {
      try { check(); } catch (error) { lateCleanup?.(value); throw error; }
      return value;
    });
    if (!options.signal) return checked;
    const signal = options.signal;
    return new Promise<T>((resolve, reject) => {
      const abort = () => { try { check(); } catch (error) { reject(error); } };
      signal.addEventListener("abort", abort, { once: true });
      checked.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  };
  check();
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES)
    throw new Error(t("task.an_attachment_cannot_exceed_50_mib"));
  options.onProgress?.(0);
  if (size <= DIRECT_ATTACHMENT_BYTES) {
    const contentBase64 = await wait(readBase64Chunk(0, size));
    check();
    const result = await wait(request("attachment/save", { filename, content_base64: contentBase64 }, 30_000) as Promise<{ path?: string }>,
      result => { if (result.path) cleanup("attachment/delete", { path: result.path }); });
    if (!result.path) throw new Error("app-server 未返回附件路径");
    options.onProgress?.(100);
    return result.path;
  }

  const started = await wait(request("attachment/upload/start", { filename, size }, 30_000) as Promise<{ upload_id?: string }>,
    result => { if (result.upload_id) cleanup("attachment/upload/cancel", { upload_id: result.upload_id }); });
  if (!started.upload_id) throw new Error("app-server 未返回附件上传 ID");
  const uploadId = started.upload_id;
  try {
    let index = 0;
    for (let offset = 0; offset < size; offset += ATTACHMENT_CHUNK_BYTES) {
      const length = Math.min(ATTACHMENT_CHUNK_BYTES, size - offset);
      const content_base64 = await wait(readBase64Chunk(offset, length));
      check();
      await wait(request("attachment/upload/chunk", {
        upload_id: uploadId,
        index,
        content_base64,
      }, 30_000));
      index += 1;
      options.onProgress?.(Math.min(99, Math.floor((offset + length) / size * 100)));
    }
    check();
    const result = await wait(request("attachment/upload/finish", { upload_id: uploadId }, 30_000) as Promise<{ path?: string }>,
      result => { if (result.path) cleanup("attachment/delete", { path: result.path }); });
    if (!result.path) throw new Error("app-server 未返回附件路径");
    options.onProgress?.(100);
    return result.path;
  } catch (error) {
    cleanup("attachment/upload/cancel", { upload_id: uploadId });
    throw error;
  }
}
