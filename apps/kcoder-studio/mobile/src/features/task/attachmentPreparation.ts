import type { StagedAttachment } from "@/runtime/task-runtime";
import type { ComposerStagedAttachment } from "./types";

export const PREVIEWABLE_RASTER_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/heic",
  "image/heif",
  "image/avif",
  "image/tiff",
]);

export function wireAttachment(
  attachment: ComposerStagedAttachment,
): StagedAttachment {
  return {
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    fileSize: attachment.fileSize,
    path: attachment.path,
  };
}

export function releaseLocalAttachmentPreview(
  attachment: ComposerStagedAttachment,
): void {
  if (
    attachment.ownsLocalPreviewUri &&
    attachment.localPreviewUri &&
    globalThis.URL?.revokeObjectURL
  ) {
    globalThis.URL.revokeObjectURL(attachment.localPreviewUri);
  }
}

export function previewableRasterMimeType(value: string): string | null {
  const normalized = value.split(";", 1)[0]?.trim().toLowerCase();
  if (normalized === "image/jpg") return "image/jpeg";
  return normalized && PREVIEWABLE_RASTER_MIME_TYPES.has(normalized)
    ? normalized
    : null;
}

export function webBase64Blob(base64: string, mimeType: string): Blob {
  const normalized = base64.includes(",")
    ? base64.slice(base64.indexOf(",") + 1)
    : base64;
  const binary = globalThis.atob(normalized.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType });
}
