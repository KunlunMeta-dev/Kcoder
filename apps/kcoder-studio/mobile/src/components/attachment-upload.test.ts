import { describe, expect, it, vi } from "vitest";
import { ATTACHMENT_CHUNK_BYTES, DIRECT_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES, uploadStagedAttachment } from "./attachment-upload";

describe("uploadStagedAttachment", () => {
  it("keeps the compatible direct request for small files", async () => {
    const request = vi.fn(async () => ({ path: "/tmp/small.txt" }));
    const read = vi.fn(async () => "aGk=");
    await expect(uploadStagedAttachment(request, "small.txt", DIRECT_ATTACHMENT_BYTES, read)).resolves.toBe("/tmp/small.txt");
    expect(request).toHaveBeenCalledWith("attachment/save", { filename: "small.txt", content_base64: "aGk=" }, 30_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("splits large base64 payloads into bounded sequential chunks", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method.endsWith("start")) return { upload_id: "upload-1" };
      if (method.endsWith("finish")) return { path: "/tmp/large.bin" };
      return { accepted: true };
    });
    const read = vi.fn(async (_offset: number, length: number) => "A".repeat(Math.ceil(length / 3) * 4));
    await expect(uploadStagedAttachment(request, "large.bin", ATTACHMENT_CHUNK_BYTES + 8, read)).resolves.toBe("/tmp/large.bin");
    const chunks = calls.filter(([method]) => method.endsWith("chunk"));
    expect(chunks).toHaveLength(2);
    expect(chunks.map(([, params]) => params.index)).toEqual([0, 1]);
    expect(read.mock.calls).toEqual([[0, ATTACHMENT_CHUNK_BYTES], [ATTACHMENT_CHUNK_BYTES, 8]]);
  });

  it("cancels server state when a chunk fails", async () => {
    const methods: string[] = [];
    const request = vi.fn(async (method: string) => {
      methods.push(method);
      if (method.endsWith("start")) return { upload_id: "upload-2" };
      if (method.endsWith("chunk")) throw new Error("network lost");
      return { cancelled: true };
    });
    await expect(uploadStagedAttachment(request, "large.bin", DIRECT_ATTACHMENT_BYTES + 1, async () => "AAAA")).rejects.toThrow("network lost");
    expect(methods.at(-1)).toBe("attachment/upload/cancel");
  });

  it("rejects files larger than 50 MiB before opening a request", async () => {
    const request = vi.fn();
    await expect(uploadStagedAttachment(request, "huge.bin", MAX_ATTACHMENT_BYTES + 1, async () => "")).rejects.toThrow("50 MiB");
    expect(request).not.toHaveBeenCalled();
  });
});

it("cancels a stalled request immediately and cleans its late path without another save", async () => {
  let finish!: (result: unknown) => void;
  const request = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const cleanup = vi.fn(async () => ({}));
  const controller = new AbortController();
  const pending = uploadStagedAttachment(request, "a.txt", 2, async () => "aGk=", { signal: controller.signal, cleanupRequest: cleanup });
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  finish({ path: "/original/a.txt" });
  await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith("attachment/delete", { path: "/original/a.txt" }, 10_000));
  expect(request).toHaveBeenCalledOnce();
});

it("cleans a late upload-start receipt and never sends chunks after cancellation", async () => {
  let finish!: (result: unknown) => void;
  const request = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const cleanup = vi.fn(async () => ({}));
  const controller = new AbortController();
  const pending = uploadStagedAttachment(request, "a.bin", DIRECT_ATTACHMENT_BYTES + 1, async () => "AAAA", { signal: controller.signal, cleanupRequest: cleanup });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  finish({ upload_id: "original-upload" });
  await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith("attachment/upload/cancel", { upload_id: "original-upload" }, 10_000));
  expect(request).toHaveBeenCalledOnce();
});

it("checks ownership after every chunk and reports 100 only after finish acknowledges", async () => {
  let current = true;
  const cleanup = vi.fn(async () => ({}));
  const progress = vi.fn();
  const request = vi.fn(async (method: string) => {
    if (method.endsWith("start")) return { upload_id: "old-upload" };
    if (method.endsWith("chunk")) current = false;
    return {};
  });
  await expect(uploadStagedAttachment(request, "a.bin", ATTACHMENT_CHUNK_BYTES + 1, async () => "AAAA", {
    isCurrent: () => current, cleanupRequest: cleanup, onProgress: progress,
  })).rejects.toThrow();
  expect(request.mock.calls.map(([method]) => method)).toEqual(["attachment/upload/start", "attachment/upload/chunk"]);
  expect(progress).not.toHaveBeenCalledWith(100);
  expect(cleanup).toHaveBeenCalledWith("attachment/upload/cancel", { upload_id: "old-upload" }, 10_000);
});

it.each([NaN, -1, 1.5, Infinity])("rejects invalid byte length %s before dispatch", async size => {
  const request = vi.fn();
  await expect(uploadStagedAttachment(request, "a", size, async () => "")).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
