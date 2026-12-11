import { randomFillSync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttachmentManifestFixture } from "@/test/attachment-manifest-fixture";
import { installBrowserProfileFixture } from "@/test/browser-profile-fixture";
import { profile, server } from "@/runtime/task-runtime/fixture.test-support";
import { DraftAttachmentStore } from "./draft-attachment-store";
import { StagedAttachmentStore } from "./staged-attachment-store";
import { createAttachmentIdentity } from "./attachment-identity";
import { prepareInitialLegacyAttachments } from "@/runtime/task-runtime/initialLegacyAttachments";
import type { GatewayRpcClient } from "@/gateway/rpc";

// Keep Expo's real JS wrapper; substitute only its unavailable native host.
const fixture = vi.hoisted(() => ({
  backend: null as AttachmentManifestFixture | null,
  native: { getRandomValues: vi.fn(), aes: { EncryptionKey: class {}, SealedData: class {} } },
}));
vi.mock("expo", () => ({
  NativeModule: class {}, UnavailabilityError: class extends Error {},
  requireNativeModule(name: string) {
    if (name === "ExpoCrypto") return fixture.native;
    if (name === "ExpoCryptoAES") return fixture.native.aes;
    throw new Error(`Unexpected native module ${name}`);
  },
}));
vi.mock("@/storage/staged-attachment-bytes", () => ({ createAttachmentBytesBackend: () => fixture.backend! }));
vi.mock("@/gateway/http", () => ({ ensureGatewayAuthorization: async () => {}, gatewaySessionExpired: async () => false }));

const context = { profile, server, workspacePath: "/workspace", isCurrent: () => true };
const admission = { version: 1 as const, rootNamespace: "identity_fixture", admissionEpoch: 1 };
const blob = new Blob(["original file"]);
const source = { size: blob.size, blob, async read(offset: number, length: number) {
  return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
} };

beforeEach(() => {
  installBrowserProfileFixture([profile]);
  fixture.backend = new AttachmentManifestFixture();
  fixture.native.getRandomValues.mockReset().mockImplementation((bytes: Uint8Array) => randomFillSync(bytes));
  vi.stubGlobal("crypto", undefined);
  vi.stubGlobal("__DEV__", true);
  vi.stubGlobal("nativeCallSyncHook", undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("prepares a local draft without browser crypto using the native SDK", async () => {
  const row = await new DraftAttachmentStore().prepare(context, "draft", "file.txt", "text/plain", source);
  expect(row.id).toMatch(/^[a-f0-9]{32}$/);
  expect(fixture.backend!.bytes.get(row.id)).toBe(blob);
  expect(fixture.native.getRandomValues).toHaveBeenCalledOnce();
});

it("prepares retained attachment identities without browser crypto", async () => {
  const store = new StagedAttachmentStore();
  const row = await store.prepare(context, admission, "file.txt", source);
  expect(row.id).toMatch(/^[a-f0-9]{32}$/);
  expect(fixture.native.getRandomValues).toHaveBeenCalledTimes(3);
  const sealed = await store.update(context, row, row => ({ ...row, phase: "sealed", confirmedBytes: row.size,
    scopeId: "a".repeat(64), stageRef: {rootNamespace: admission.rootNamespace, epoch: 1, ownerId: "owner", entryId: "entry", revision: 1} }));
  const batch = await store.prepareConsumerBatch(context, [sealed], "thread", "message");
  expect(batch.reserveId).toMatch(/^r1\.identity_fixture\.1\.[a-f0-9]{32}$/);
  expect(fixture.native.getRandomValues).toHaveBeenCalledTimes(4);
});

it("uploads a first-turn draft without browser crypto and keeps one connection owner", async () => {
  const row = await new DraftAttachmentStore().prepare(context, "draft", "file.txt", "text/plain", source);
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "attachment/save") return {path: "/owned/file.txt"};
    if (method === "gateway/attachments/retain") return {retained: true, paths: params.paths};
    throw new Error(`Unexpected method ${method}`);
  });
  const client = { matchesRetainedAttachmentOwner: () => true, request } as unknown as GatewayRpcClient;
  const result = await prepareInitialLegacyAttachments(client, {profile, server, cwd: "/workspace", prompt: "original", permissionMode: "ask",
    localAttachmentIds: [row.id], attachmentDraftId: "draft", attachmentTransport: "legacy"}, "thread", () => true);
  expect(result).toMatchObject([{path: "/owned/file.txt", filename: "file.txt"}]);
  expect(fixture.native.getRandomValues).toHaveBeenCalledTimes(2);
});

it("does not persist a draft or use weak randomness when the native source fails", async () => {
  const failure = new Error("Native random source unavailable");
  fixture.native.getRandomValues.mockImplementation(() => { throw failure; });
  const weak = vi.spyOn(Math, "random").mockImplementation(() => { throw new Error("Weak random fallback"); });
  await expect(new DraftAttachmentStore().prepare(context, "draft", "file.txt", "text/plain", source)).rejects.toBe(failure);
  expect(fixture.backend!.rows.size).toBe(0);
  expect(weak).not.toHaveBeenCalled();
});

it("keeps the browser random source and the existing locator format", async () => {
  const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(0xab));
  vi.stubGlobal("crypto", {getRandomValues});
  expect(await createAttachmentIdentity()).toBe("ab".repeat(16));
  expect(getRandomValues).toHaveBeenCalledOnce();
  expect(fixture.native.getRandomValues).not.toHaveBeenCalled();
});

it("does not persist a stale draft after asynchronous host identity creation", async () => {
  let current = true;
  const preparing = new DraftAttachmentStore().prepare({...context, isCurrent: () => current}, "draft", "file.txt", "text/plain", source);
  current = false;
  await expect(preparing).rejects.toThrow("Draft attachment owner changed");
  expect(fixture.backend!.rows.size).toBe(0);
});

it("allows retry after a connection identity fails before any upload", async () => {
  const row = await new DraftAttachmentStore().prepare(context, "draft", "file.txt", "text/plain", source);
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => method === "attachment/save"
    ? {path: "/owned/file.txt"} : {retained: true, paths: params.paths});
  const client = { matchesRetainedAttachmentOwner: () => true, request } as unknown as GatewayRpcClient;
  const input = {profile, server, cwd: "/workspace", prompt: "original", permissionMode: "ask" as const,
    localAttachmentIds: [row.id], attachmentDraftId: "draft", attachmentTransport: "legacy" as const};
  const failure = new Error("Random source temporarily unavailable");
  fixture.native.getRandomValues.mockImplementationOnce(() => { throw failure; });
  await expect(prepareInitialLegacyAttachments(client, input, "thread", () => true)).rejects.toBe(failure);
  expect(request).not.toHaveBeenCalled();
  await expect(prepareInitialLegacyAttachments(client, input, "thread", () => true)).resolves.toMatchObject([{path: "/owned/file.txt"}]);
});
