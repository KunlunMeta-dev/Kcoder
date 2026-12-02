import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHashing } from "./hashing.mjs";

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "kcoder-hashing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = randomBytes(3 * 1024 * 1024 + 123);
  const file = join(directory, "model.gguf");
  await writeFile(file, content);
  return { directory, content, file };
}

test("hashFile hashes a whole file in a worker and reports progress", async (t) => {
  const { content, file } = await fixture(t);
  const hashing = createHashing({ progressIntervalMs: 0 });
  const progress = [];
  const result = await hashing.hashFile(file, { onProgress: (bytes) => progress.push(bytes) });
  assert.deepEqual(result, { sha256: sha256(content), bytes: content.length });
  assert.ok(progress.length >= 1);
  assert.equal(progress.at(-1), content.length);
});

test("hashFile hashes an exclusive byte range", async (t) => {
  const { content, file } = await fixture(t);
  const hashing = createHashing();
  const result = await hashing.hashFile(file, { start: 1000, end: 2_000_000 });
  assert.deepEqual(result, { sha256: sha256(content.subarray(1000, 2_000_000)), bytes: 2_000_000 - 1000 });
});

test("hashFile rejects symlinks and non-regular files", async (t) => {
  const { directory, file } = await fixture(t);
  const hashing = createHashing();
  if (process.platform !== "win32") {
    const link = join(directory, "link.gguf");
    await symlink(file, link);
    await assert.rejects(hashing.hashFile(link), /HASH_NOT_REGULAR_FILE/);
  }
  await assert.rejects(hashing.hashFile(directory), /HASH_NOT_REGULAR_FILE/);
});

test("hashFile aborts by terminating the worker", async (t) => {
  const { file } = await fixture(t);
  const hashing = createHashing();
  const controller = new AbortController();
  const pending = hashing.hashFile(file, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(hashing.hashFile(file, { signal: aborted.signal }), { name: "AbortError" });
});

test("incremental hasher with a file prefix equals the one-shot hash", async (t) => {
  const { content, file } = await fixture(t);
  const hashing = createHashing({ highWaterBytes: 64 * 1024 });
  const prefixBytes = 1_500_000;
  const hasher = hashing.createIncrementalHasher({ prefix: { path: file, bytes: prefixBytes } });
  await hasher.ready;
  for (let offset = prefixBytes; offset < content.length; offset += 65_537) {
    const chunk = Buffer.from(content.subarray(offset, Math.min(content.length, offset + 65_537)));
    await hasher.update(chunk);
    chunk.fill(0); // the hasher copied the bytes; reuse must not change the digest
  }
  assert.equal(await hasher.digest(), sha256(content));
  assert.equal(hasher.bytes, content.length);
});

test("incremental hasher queues chunks posted before the prefix is ready", async (t) => {
  const { content, file } = await fixture(t);
  const hashing = createHashing();
  const extra = randomBytes(5000);
  const hasher = hashing.createIncrementalHasher({ prefix: { path: file, bytes: content.length } });
  const update = hasher.update(extra);
  await hasher.ready;
  await update;
  assert.equal(await hasher.digest(), sha256(Buffer.concat([content, extra])));
});

test("incremental hasher rejects a short prefix and supports abort", async (t) => {
  const { content, file } = await fixture(t);
  const hashing = createHashing();
  const short = hashing.createIncrementalHasher({ prefix: { path: file, bytes: content.length + 1 } });
  await assert.rejects(short.ready, /HASH_PREFIX_SHORT/);
  const controller = new AbortController();
  const aborted = hashing.createIncrementalHasher({ signal: controller.signal, prefix: null });
  await aborted.ready;
  controller.abort();
  await assert.rejects(aborted.digest(), { name: "AbortError" });
  const plain = hashing.createIncrementalHasher({ prefix: null });
  await plain.ready;
  await plain.update(Buffer.from("abc"));
  assert.equal(await plain.digest(), sha256(Buffer.from("abc")));
});
