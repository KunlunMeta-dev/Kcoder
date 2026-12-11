// Mounted React hooks and controlled RPC/storage. No Android filesystem/device claim.
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useEffect, useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useComposerAttachmentDraft } from "./useComposerAttachmentDraft";
import { RETAIN_TASK_ATTACHMENTS } from "../../../../shared/attachmentRetention";
import type { AgentPanelProps } from "./types";
import { composerAttachmentsFor } from "./composerAttachmentState";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const file = { filename: "image.png", mimeType: "image/png", fileSize: 5, path: "/staged/image.png" };
type Props = Parameters<typeof useComposerAttachmentDraft>[0];
let renderer: ReactTestRenderer | undefined;
let model: ReturnType<typeof useComposerAttachmentDraft>;
function Harness(props: Props) {
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  model = useComposerAttachmentDraft(props, true, mounted);
  return null;
}
async function mount(props: Props) { await act(async () => { renderer = create(<Harness {...props} />); }); }
async function render(props: Props) { await act(async () => { renderer!.update(<Harness {...props} />); }); }
afterEach(async () => { await act(async () => renderer?.unmount()); renderer = undefined; });
function fixture(initial = [file]) {
  let disk = initial;
  const request = vi.fn(async (method: string, params: any): Promise<any> => {
    if (method === RETAIN_TASK_ATTACHMENTS) return { retained: true, paths: params.paths, drafts: params.paths.map((path: string) => ({sourcePath: path, path})) };
    if (method === "attachment/read/chunk") return { offset: 0, totalSize: 5, size: 1, contentBase64: "eA==" };
    throw new Error(`Unexpected RPC ${method}`);
  });
  const snapshot = { threadId: "thread-a", cwd: "/workspace", connected: true };
  const task = { client: { request, supportsExperimental: () => true }, clientGeneration: 0, request,
    getSnapshot: () => snapshot, isDisposed: () => false } as unknown as AgentPanelProps["task"];
  const save = vi.fn(async (items: typeof initial | undefined) => { disk = items ?? []; });
  const props: Props = { task, demo: false, initialDraftAttachments: initial, onDraftAttachmentsChange: save };
  return { props, task, snapshot, request, save, disk: () => disk };
}

it("observes task-owned background references even when screen hydration read an older draft", async () => {
  const f = fixture([]);
  composerAttachmentsFor(f.task).publish([file]);
  await mount(f.props);
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(true);
  await act(async () => renderer!.unmount());
  await mount({ ...f.props, initialDraftAttachments: [] });
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(true);
});

it("saves only scoped upload metadata, then restores and verifies after a client/UI restart", async () => {
  const f = fixture([]);
  await mount(f.props);
  await act(async () => model.addDraftAttachment({ ...file, localPreviewUri: "file:///cache/image.png", ownsLocalPreviewUri: false }));
  expect(f.disk()).toEqual([file]);
  expect(f.save.mock.calls.flat()[0]).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(true);
  await act(async () => renderer!.unmount());
  f.task.clientGeneration++;
  f.task.client = { request: f.request, supportsExperimental: () => true } as never;
  await mount({ ...f.props, initialDraftAttachments: f.disk() });
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(true);
  expect(f.request.mock.calls.filter(([method]) => method === "attachment/read/chunk")).toHaveLength(2);
  expect(f.request.mock.calls.some(([method]) => method === "attachment/delete")).toBe(false);
  expect(f.request.mock.calls.filter(([method]) => method === "attachment/read/chunk").every(([, params]) =>
    params.length === 1 && params.offset === 0 && params.threadId === "thread-a")).toBe(true);
});

it("keeps unavailable references visible, blocks dispatch, and verifies on explicit retry", async () => {
  const f = fixture();
  f.request.mockImplementation(async (method, params) => {
    if (method === RETAIN_TASK_ATTACHMENTS) return { retained: true, paths: params.paths, drafts: params.paths.map((path: string) => ({sourcePath: path, path})) };
    throw new Error("missing remote file");
  });
  await mount(f.props);
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(false);
  expect(model.draftAttachmentError).toBeTruthy();
  expect(f.save).not.toHaveBeenCalled();
  f.request.mockImplementation(async (method, params) => method === RETAIN_TASK_ATTACHMENTS
    ? { retained: true, paths: params.paths, drafts: params.paths.map((path: string) => ({sourcePath: path, path})) } : { offset: 0, totalSize: 5, size: 1, contentBase64: "eA==" });
  await act(async () => model.retryDraftAttachments());
  expect(model.draftAttachmentsReady).toBe(true);
  expect(model.draftAttachmentError).toBeNull();
  const reads = f.request.mock.calls.length;
  await render({ ...f.props });
  expect(f.request).toHaveBeenCalledTimes(reads);
});

it("can durably remove an unavailable reference while offline without deleting server data", async () => {
  const f = fixture();
  f.snapshot.connected = false;
  await mount(f.props);
  expect(model.draftAttachmentsReady).toBe(false);
  await act(async () => model.removeDraftAttachments(new Set([file.path])));
  expect(f.disk()).toEqual([]);
  expect(model.attachments).toEqual([]);
  expect(f.request).not.toHaveBeenCalled();
});

it("prunes references already owned by queued/uncertain sends without replay or delete", async () => {
  const f = fixture();
  await mount({ ...f.props, initialFailedSubmissions: [{ id: "stable-send", content: "sent?", attachments: [file],
    createdAt: 1, outcome: "unknown" }] });
  expect(model.attachments).toEqual([]);
  expect(f.disk()).toEqual([]);
  expect(f.request).not.toHaveBeenCalled();
});

it("rechecks submission ownership when reopening an already initialized task draft", async () => {
  const f = fixture();
  await mount(f.props);
  await act(async () => renderer!.unmount());
  await mount({ ...f.props, initialQueuedMessages: [{ id: "owned-queue", content: "queued", attachments: [file], createdAt: 1 }] });
  expect(model.attachments).toEqual([]);
  expect(f.disk()).toEqual([]);
  expect(f.request.mock.calls.some(([method]) => method === "attachment/delete")).toBe(false);
});

it("preserves a known uploaded reference on local write failure and retries storage before sending", async () => {
  const f = fixture([]);
  await mount(f.props);
  f.save.mockRejectedValue(new Error("disk full"));
  await act(async () => { await expect(model.addDraftAttachment(file)).rejects.toThrow("disk full"); });
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(false);
  expect(model.draftAttachmentError).toBeTruthy();
  f.save.mockImplementation(async () => {});
  await act(async () => model.retryDraftAttachments());
  expect(model.draftAttachmentsReady).toBe(true);
  expect(f.request.mock.calls.some(([method]) => method === "attachment/delete")).toBe(false);
});

it("does not publish late verification from a replaced connection", async () => {
  const f = fixture();
  let resolve!: (value: any) => void;
  f.request.mockImplementation(async (method, params) => method === RETAIN_TASK_ATTACHMENTS
    ? { retained: true, paths: params.paths, drafts: params.paths.map((path: string) => ({sourcePath: path, path})) } : new Promise(done => { resolve = done; }));
  await mount(f.props);
  expect(model.draftAttachmentsReady).toBe(false);
  f.task.clientGeneration++;
  f.task.client = { request: f.request, supportsExperimental: () => true } as never;
  f.request.mockRejectedValue(new Error("new owner unavailable"));
  await render(f.props);
  await act(async () => resolve({ offset: 0, totalSize: 5, size: 1, contentBase64: "eA==" }));
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(false);
  expect(model.draftAttachmentError).toBeTruthy();
});

it("a replaced Runtime cannot attach a late upload through its still-open old client", async () => {
  const f = fixture([]);
  await mount(f.props);
  let resolve!: (value: unknown) => void;
  f.request.mockImplementation(async (method, params) => method === RETAIN_TASK_ATTACHMENTS
    ? new Promise(done => { resolve = done; }) : {});
  let upload!: Promise<void>;
  await act(async () => { upload = model.addDraftAttachment(file); });
  const rejected = expect(upload).rejects.toThrow();
  const replacement = { ...f.task } as typeof f.task;
  await render({ ...f.props, task: replacement });
  await act(async () => { resolve({ retained: true, paths: [file.path] }); await rejected; });
  expect(model.attachments).toEqual([]);
  expect(f.disk()).toEqual([]);
});

it("persists the sealed path before deleting the temporary upload and restores that path", async () => {
  const f = fixture([]);
  const durable = { ...file, path: "/session/draft-attachments/d-one/content/image.png" };
  const order: string[] = [];
  const baseRequest = f.request.getMockImplementation()!;
  f.request.mockImplementation(async (method, params) => {
    if (method === RETAIN_TASK_ATTACHMENTS) return { retained: true, paths: params.paths,
      drafts: params.paths.map((sourcePath: string) => ({ sourcePath, path: durable.path })) };
    if (method === "attachment/delete") { expect(f.disk()).toEqual([durable]); order.push("delete"); return {}; }
    return baseRequest(method, params);
  });
  // Use a disk-backed callback so delete can assert the exact saved reference.
  let disk: typeof file[] = [];
  f.disk = () => disk;
  f.save.mockImplementation(async items => { disk = items ?? []; order.push("save"); });
  await mount(f.props);
  await act(async () => model.addDraftAttachment(file));
  expect(model.attachments).toEqual([durable]);
  expect(model.draftAttachmentsReady).toBe(true);
  expect(order.indexOf("save")).toBeLessThan(order.indexOf("delete"));
  await act(async () => renderer!.unmount());
  f.task.clientGeneration++;
  await mount({ ...f.props, initialDraftAttachments: disk });
  expect(model.draftAttachmentsReady).toBe(true);
  expect(f.request.mock.calls.some(([method, params]) => method === RETAIN_TASK_ATTACHMENTS && params.durable === true && params.paths[0] === durable.path)).toBe(true);
});

it("keeps the original lookup identity after a lost seal receipt and recovers without reupload", async () => {
  const f = fixture([]);
  await mount(f.props);
  f.request.mockRejectedValue(new Error("receipt lost"));
  await act(async () => { await expect(model.addDraftAttachment(file)).rejects.toThrow("receipt lost"); });
  expect(f.disk()).toEqual([file]);
  expect(model.draftAttachmentsReady).toBe(false);
  f.request.mockImplementation(async (method, params) => method === RETAIN_TASK_ATTACHMENTS
    ? { retained: true, paths: params.paths, drafts: [{ sourcePath: file.path, path: "/durable/image.png" }] }
    : { offset: 0, totalSize: 5, size: 1, contentBase64: "eA==" });
  await act(async () => model.retryDraftAttachments());
  expect(f.disk()[0].path).toBe("/durable/image.png");
  expect(model.draftAttachmentsReady).toBe(true);
  expect(f.request.mock.calls.every(([method]) => !method.startsWith("attachment/upload") && method !== "attachment/delete")).toBe(true);
});

it("keeps old references but clearly blocks an unsupported backend before attempting recovery", async () => {
  const f = fixture();
  f.task.client!.supportsExperimental = () => false;
  await mount(f.props);
  expect(model.attachments).toEqual([file]);
  expect(model.draftAttachmentsSupported).toBe(false);
  expect(model.draftAttachmentsReady).toBe(false);
  expect(model.draftAttachmentError).toBeTruthy();
  expect(f.request).not.toHaveBeenCalled();
  expect(f.save).not.toHaveBeenCalled();
});
