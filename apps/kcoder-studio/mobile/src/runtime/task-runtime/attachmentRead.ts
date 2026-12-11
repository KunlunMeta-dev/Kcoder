import { toByteArray } from "base64-js";
import { t } from "@/i18n";
import { ATTACHMENT_CHUNK_BYTES, DIRECT_ATTACHMENT_BYTES } from "@/protocol/attachment-limits";
import type { captureAttachmentOwner } from "./attachmentOwner";

/** The same bounded, owner-checked reader serves previews, downloads and native sharing. */
export async function readAttachmentBytes(owner: ReturnType<typeof captureAttachmentOwner>,
  path: string, size: number, maxBytes: number, consume: (bytes: Uint8Array) => void): Promise<void> {
  let offset = 0;
  let total: number | undefined;
  owner.check();
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes)
    throw new Error(t("task.the_appserver_returned_an_invalid_attachment_size"));
  const decode = (value: unknown, limit: number) => {
    if (typeof value !== "string" || value.length > Math.ceil(limit / 3) * 4)
      throw new Error(t("task.the_appserver_returned_an_invalid_attachment_chunk"));
    const bytes = toByteArray(value);
    if (bytes.length > limit) throw new Error(t("task.the_appserver_returned_an_invalid_attachment_size"));
    return bytes;
  };
  if (size <= DIRECT_ATTACHMENT_BYTES) {
    const result = await owner.request<{ contentBase64?: string; size?: number }>("attachment/read", { threadId: owner.threadId, path });
    owner.check();
    const bytes = decode(result.contentBase64, Math.min(DIRECT_ATTACHMENT_BYTES, maxBytes));
    if (result.size !== undefined && result.size !== bytes.length)
      throw new Error(t("task.the_appserver_returned_an_invalid_attachment_size"));
    consume(bytes);
    return;
  }
  for (;;) {
    owner.check();
    const length = Math.min(ATTACHMENT_CHUNK_BYTES, maxBytes - offset);
    if (length <= 0) throw new Error(t("task.the_attachment_download_is_incomplete"));
    const result = await owner.request<{ contentBase64?: string; offset?: number; size?: number; totalSize?: number; eof?: boolean }>(
      "attachment/read/chunk", { threadId: owner.threadId, path, offset, length });
    owner.check();
    if (result.offset !== offset || !Number.isSafeInteger(result.totalSize) || result.totalSize! < 0 || result.totalSize! > maxBytes || typeof result.eof !== "boolean")
      throw new Error(t("task.the_appserver_returned_an_invalid_attachment_chunk"));
    const bytes = decode(result.contentBase64, length);
    if (result.size !== bytes.length || (!result.eof && bytes.length === 0) ||
      (total !== undefined && total !== result.totalSize) || offset + bytes.length > result.totalSize!)
      throw new Error(t("task.the_appserver_returned_an_invalid_attachment_size"));
    total = result.totalSize;
    consume(bytes);
    offset += bytes.length;
    if (result.eof) {
      if (offset !== total) throw new Error(t("task.the_attachment_download_is_incomplete"));
      return;
    }
    if (offset >= total!) throw new Error(t("task.the_appserver_returned_an_invalid_attachment_end_state"));
  }
}
