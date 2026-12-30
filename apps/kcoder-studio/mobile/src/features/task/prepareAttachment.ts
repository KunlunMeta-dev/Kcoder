import { t } from "@/i18n";
import { Platform } from "react-native";
import { File } from "expo-file-system";
import { MAX_ATTACHMENT_BYTES } from "@/protocol/attachment-limits";
import type { DurableByteSource } from "@/storage/staged-attachment-bytes";
import type { AttachmentAsset } from "./types";
import { attachmentImageDimensions } from "./attachmentImageDimensions";
import { webBase64Blob } from "./attachmentPreparation";
import { attachmentMimeType, imageSizeIssue, MAX_IMAGE_BYTES } from "../../../../shared/attachmentImagePolicy";

export interface PreparedAttachment {
  filename: string;
  mimeType: string;
  size: number;
  uri: string;
  blob?: Blob;
  source: DurableByteSource;
}

/** Both new drafts and existing tasks prepare the same selected bytes. No upload or session creation. */
export async function prepareAttachment(asset: AttachmentAsset, check: () => void, signal?: AbortSignal): Promise<PreparedAttachment> {
  check();
  const filename = (asset.name || "attachment").replace(/[\\/\u0000-\u001f\u007f]/g, "_").slice(0, 255);
  const mimeType = attachmentMimeType(filename, asset.mimeType ?? asset.blob?.type);
  const blob = Platform.OS === "web" ? asset.blob ?? (asset.base64
    ? webBase64Blob(asset.base64, mimeType)
    : await (async () => {
        const response = await fetch(asset.uri);
        if (!response.ok) throw new Error(t("task.unable_to_read_the_selected_file"));
        return response.blob();
      })()) : undefined;
  check();
  const file = Platform.OS === "web" ? null : new File(asset.uri);
  // Picker metadata is advisory; transfer and validation use the actual byte source.
  const size = blob?.size ?? file?.size;
  if (!Number.isSafeInteger(size) || size! < 0 || size! > MAX_ATTACHMENT_BYTES)
    throw new Error(t("task.an_attachment_cannot_exceed_50_mib"));
  if (mimeType.startsWith("image/")) {
    if (size! > MAX_IMAGE_BYTES) throw new Error(t("task.attachment_image_too_large"));
    const dimensions = await attachmentImageDimensions(blob, asset.uri, signal);
    check();
    if (dimensions && imageSizeIssue(dimensions.width, dimensions.height) === "large")
      throw new Error(t("task.attachment_image_dimensions", { p0: dimensions.width, p1: dimensions.height }));
  }
  return { filename, mimeType, size: size!, uri: asset.uri, blob,
    source: { size: size!, blob, async read(offset, length) {
      check();
      if (blob) return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      const handle = file!.open();
      try { handle.offset = offset; return handle.readBytesSync(length); }
      finally { handle.close(); }
    } },
  };
}
