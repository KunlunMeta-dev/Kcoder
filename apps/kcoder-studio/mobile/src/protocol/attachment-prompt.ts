import type { StagedAttachment } from "@/runtime/task-runtime/types";

/** Existing app-server attachment input contract, shared by first and later turns. */
export function legacyAttachmentPrompt(prompt: string, attachments: readonly StagedAttachment[]): string {
  return attachments.length ? `${prompt}\n\n<kcoder_attachments version="1">\n${attachments.map(attachment => JSON.stringify(attachment)).join("\n")}\n</kcoder_attachments>` : prompt;
}

/** A confirmed message/turn can relocate staged files into permanent history. */
export function submissionAttachmentsMatch(expected: readonly StagedAttachment[], actual: readonly StagedAttachment[], allowRelocation: boolean): boolean {
  return expected.length === actual.length && expected.every((attachment, index) => {
    const stored = actual[index];
    return attachment.path === stored.path || allowRelocation &&
      attachment.filename === stored.filename && attachment.mimeType === stored.mimeType &&
      attachment.fileSize !== undefined && attachment.fileSize === stored.fileSize;
  });
}
