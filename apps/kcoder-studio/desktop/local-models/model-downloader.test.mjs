import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHashing } from "./hashing.mjs";
import { createHttpClient, nodeTransport } from "./http-client.mjs";
import { PARTIAL_DIRECTORY, createModelDownloader } from "./model-downloader.mjs";
import { loopbackRedirectPolicy, sha256, startFakeDownloadSource } from "./test-support/fake-download-source.mjs";

const REPO = "ggml-org/Test-GGUF";
const COMMIT = "c".repeat(40);
const hashing = createHashing();

function fileSpec(content, { name = "model.gguf", role = "model", kinds = ["huggingface", "modelscope"] } = {}) {
  return {
    role,
    name,
    relativePath: `${REPO}/${name}`,
    size: content.length,
    sha256: sha256(content),
    sources: kinds.map((kind) => ({ kind, repo: REPO, revision: kind === "huggingface" ? COMMIT : "master", path: name })),
  };
}

async function waitFor(check, { timeoutMs = 15_000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function setup(t, { fakeOptions = {}, files = {}, options = {}, fake: sharedFake, directory: sharedDirectory } = {}) {
  const fake = sharedFake ?? (await startFakeDownloadSource(fakeOptions));
  const directory = sharedDirectory ?? (await mkdtemp(join(tmpdir(), "kcoder-model-dl-")));
  if (!sharedFake) {
    fake.addHfRepo({ repo: REPO, commit: COMMIT, files });
    fake.addHfRepo({ repo: REPO, commit: COMMIT, files, endpoint: "hf-mirror" });
    fake.addMsRepo({ repo: REPO, revision: "master", files });
  }
  const updates = [];
  const downloader = createModelDownloader({
    http: createHttpClient({ transport: nodeTransport({ allowHttpLoopbackForTests: true }) }),
    hashing,
    statfs: async () => ({ bavail: 1e9, bsize: 4096 }),
    onUpdate: (update) => updates.push(update),
    sources: {
      huggingface: { base: fake.hfBase, allowRedirect: loopbackRedirectPolicy },
      "hf-mirror": { base: fake.hfMirrorBase, allowRedirect: loopbackRedirectPolicy },
      modelscope: { base: fake.msBase, allowRedirect: loopbackRedirectPolicy },
    },
    tuning: { retryDelaysMs: [0], updateIntervalMs: 0, probeTimeoutMs: 3_000, requestTimeoutMs: 5_000, stallMs: 30_000 },
    ...options,
  });
  t.after(async () => {
    await downloader.dispose();
    if (!sharedFake) await fake.close();
    if (!sharedDirectory) await rm(directory, { recursive: true, force: true });
  });
  const final = (id, phases = ["completed", "failed", "cancelled"]) =>
    waitFor(() => updates.find((update) => update.downloadId === id && phases.includes(update.phase)), { label: phases.join("|") });
  return { fake, directory, updates, downloader, final };
}

test("auto uses the official Hugging Face endpoint when its probe succeeds", async (t) => {
  const content = randomBytes(256 * 1024);
  const { fake, downloader, directory, updates, final } = await setup(t, { files: { "model.gguf": content } });
  const id = await downloader.start({ modelId: "test-model", directory, files: [fileSpec(content)] });
  const done = await final(id);
  assert.equal(done.phase, "completed");
  assert.equal(done.source, "huggingface");
  assert.ok(updates.some((update) => update.downloadId === id && update.phase === "probing"));
  assert.equal(fake.requestsOf("hf-mirror-resolve").length, 0);
  assert.equal(fake.requestsOf("ms-resolve").length, 0);
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), content);
  assert.equal(done.result.files[0].sha256, sha256(content));
  assert.equal(typeof done.result.files[0].identity.ino, "string");
});

test("auto attempts HF Mirror after the official endpoint using the same pinned revision", async (t) => {
  const content = randomBytes(64 * 1024);
  const { fake, downloader, directory, final } = await setup(t, { files: { "model.gguf": content } });
  fake.script(`hfresolve:${REPO}/model.gguf`, { status: 503 });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)] });
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(done.source, "huggingface");
  assert.deepEqual(fake.requests.filter(({ kind }) => kind?.endsWith("-resolve")).map(({ kind, range, path }) => [kind, range, path]), [
    ["hf-resolve", "bytes=0-0", `/hf/${REPO}/resolve/${COMMIT}/model.gguf`],
    ["hf-mirror-resolve", "bytes=0-0", `/hf-mirror/${REPO}/resolve/${COMMIT}/model.gguf`],
    ["hf-mirror-resolve", null, `/hf-mirror/${REPO}/resolve/${COMMIT}/model.gguf`],
  ]);
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), content);
});

test("auto probes ModelScope only after both Hugging Face endpoints are unavailable", async (t) => {
  const content = randomBytes(64 * 1024);
  const { fake, downloader, directory, final } = await setup(t, { files: { "model.gguf": content } });
  fake.script(`hfresolve:${REPO}/model.gguf`, { status: 503 });
  fake.script(`hf-mirrorresolve:${REPO}/model.gguf`, { status: 503 });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)] });
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(done.source, "modelscope");
  assert.deepEqual(fake.requests.filter(({ kind }) => kind?.endsWith("-resolve")).map(({ kind, range }) => [kind, range]), [
    ["hf-resolve", "bytes=0-0"], ["hf-mirror-resolve", "bytes=0-0"],
    ["ms-resolve", "bytes=0-0"], ["ms-resolve", null],
  ]);
});

test("a dropped connection re-requests the resolve URL and resumes with Range", async (t) => {
  const content = randomBytes(512 * 1024);
  const { fake, directory, downloader, final } = await setup(t, { files: { "model.gguf": content } });
  fake.script(`hf:${REPO}/model.gguf`, { disconnectAfter: 64 * 1024 });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.ok(fake.requestsOf("hf-resolve").length >= 2);
  const cdn = fake.requestsOf("hf-cdn");
  assert.equal(cdn[0].range, null);
  assert.match(cdn.at(-1).range, /^bytes=[1-9]\d*-$/);
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), content);
});

test("pause and resume rehash the existing prefix once and never reuse an expired signed URL", async (t) => {
  const content = randomBytes(512 * 1024);
  const prefixes = [];
  const spyHashing = {
    hashFile: hashing.hashFile,
    createIncrementalHasher(options) {
      prefixes.push(options.prefix ? options.prefix.bytes : 0);
      return hashing.createIncrementalHasher(options);
    },
  };
  const { fake, directory, downloader, updates, final } = await setup(t, {
    fakeOptions: { signedUrlTtlMs: 300 },
    files: { "model.gguf": content },
    options: { hashing: spyHashing },
  });
  const stallAt = 100 * 1024;
  fake.script(`hf:${REPO}/model.gguf`, { stallAfter: stallAt });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  await waitFor(() => updates.find((update) => update.receivedBytes >= stallAt), { label: "stall bytes" });
  await downloader.pause(id);
  assert.equal(updates.at(-1).phase, "paused");
  const sidecar = JSON.parse(await readFile(join(directory, PARTIAL_DIRECTORY, `${id}.json`), "utf8"));
  assert.equal(sidecar.files[0].offset, stallAt);
  assert.equal(sidecar.source, "huggingface");
  await new Promise((resolve) => setTimeout(resolve, 400)); // the first signed URL is now expired
  await downloader.resume(id);
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.deepEqual(prefixes, [0, stallAt]);
  assert.equal(fake.requestsOf("hf-resolve").length, 2);
  assert.equal(fake.requestsOf("hf-cdn").at(-1).range, `bytes=${stallAt}-`);
  assert.equal(fake.requests.filter((request) => request.expired).length, 0);
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), content);
  assert.equal(await exists(join(directory, PARTIAL_DIRECTORY, `${id}.json`)), false);
});

test("transfer switches from Hugging Face through HF Mirror to ModelScope at the same offset", async (t) => {
  const content = randomBytes(256 * 1024);
  const { fake, directory, downloader, updates, final } = await setup(t, { files: { "model.gguf": content } });
  fake.script(`hf:${REPO}/model.gguf`, { disconnectAfter: 32 * 1024 }, { status: 503 }, { status: 503 });
  fake.script(`hf-mirror:${REPO}/model.gguf`, { status: 503 }, { status: 503 }, { status: 503 });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(done.source, "modelscope");
  const ms = fake.requestsOf("ms-resolve");
  const resumedRange = fake.requestsOf("hf-resolve")[1].range;
  assert.match(resumedRange, /^bytes=[1-9]\d*-$/);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].range, resumedRange);
  assert.deepEqual(fake.requestsOf("hf-mirror-resolve").map(({ range }) => range), [resumedRange, resumedRange, resumedRange]);
  assert.deepEqual(fake.requests.filter(({ kind }) => kind?.endsWith("-resolve")).map(({ kind }) => kind), [
    "hf-resolve", "hf-resolve", "hf-resolve", "hf-mirror-resolve", "hf-mirror-resolve", "hf-mirror-resolve", "ms-resolve",
  ]);
  assert.ok(updates.some((update) => update.source === "huggingface" && update.phase === "downloading"));
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), content);
});

test("a mirror X-Linked-Etag mismatch fails before download without a pinned ModelScope reference", async (t) => {
  const content = randomBytes(64 * 1024);
  const { fake, directory, downloader, final } = await setup(t, { files: { "model.gguf": content } });
  fake.script(`hfresolve:${REPO}/model.gguf`, { status: 404 });
  fake.script(`hf-mirrorresolve:${REPO}/model.gguf`, { etag: "f".repeat(64) });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content, { kinds: ["huggingface"] })] });
  const done = await final(id);
  assert.equal(done.phase, "failed");
  assert.equal(done.error.code, "LOCAL_MODEL_SOURCE_CHANGED");
  assert.match(done.error.detail, /hf-mirror:x-linked-etag/);
  assert.equal(fake.requestsOf("hf-cdn").length, 0);
  assert.equal(fake.requestsOf("hf-mirror-cdn").length, 0);
  assert.equal(fake.requestsOf("ms-resolve").length, 0);
  const part = join(directory, PARTIAL_DIRECTORY, `${id}.0.part`);
  assert.equal((await exists(part)) ? (await stat(part)).size : 0, 0);
  assert.equal(await exists(join(directory, REPO, "model.gguf")), false);
});

test("HF Mirror bytes must match the pinned SHA-256 before publication", async (t) => {
  const content = randomBytes(64 * 1024);
  const { fake, directory, downloader, final } = await setup(t, { files: { "model.gguf": content } });
  fake.script(`hfresolve:${REPO}/model.gguf`, { status: 404 });
  fake.script(`hf-mirror:${REPO}/model.gguf`, { corrupt: true });
  const id = await downloader.start({
    modelId: "m", directory, files: [fileSpec(content, { kinds: ["huggingface"] })], sourcePreference: "huggingface",
  });
  const done = await final(id);
  assert.equal(done.error.code, "LOCAL_MODEL_CHECKSUM_MISMATCH");
  assert.equal(await exists(join(directory, PARTIAL_DIRECTORY, `${id}.0.part`)), false);
  assert.equal(await exists(join(directory, REPO, "model.gguf")), false);
});

test("a checksum mismatch deletes only its own part and a retry downloads from scratch", async (t) => {
  const content = randomBytes(128 * 1024);
  const { fake, directory, downloader, final, updates } = await setup(t, { files: { "model.gguf": content } });
  await mkdir(join(directory, PARTIAL_DIRECTORY), { recursive: true });
  await writeFile(join(directory, PARTIAL_DIRECTORY, "foreign.part"), "keep");
  fake.script(`ms:${REPO}/model.gguf`, { corrupt: true });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content, { kinds: ["modelscope"] })] });
  const failed = await final(id);
  assert.equal(failed.error.code, "LOCAL_MODEL_CHECKSUM_MISMATCH");
  assert.equal(failed.error.action, "redownload");
  assert.equal(await exists(join(directory, PARTIAL_DIRECTORY, `${id}.0.part`)), false);
  assert.equal(await readFile(join(directory, PARTIAL_DIRECTORY, "foreign.part"), "utf8"), "keep");
  updates.length = 0;
  await downloader.resume(id);
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(fake.requestsOf("ms-resolve").at(-1).range, null);
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), content);
});

test("pause, inspect and cancel touch only this download's partial files", async (t) => {
  const content = randomBytes(256 * 1024);
  const { fake, directory, downloader, updates, final } = await setup(t, { files: { "model.gguf": content } });
  const partial = join(directory, PARTIAL_DIRECTORY);
  await mkdir(partial, { recursive: true });
  const foreign = ["foreign.part", "notes.txt", "dl-00000000-0000-0000-0000-000000000000.json"];
  for (const name of foreign) await writeFile(join(partial, name), "{not json");
  fake.script(`hf:${REPO}/model.gguf`, { stallAfter: 16 * 1024 });
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  await waitFor(() => updates.find((update) => update.receivedBytes >= 16 * 1024), { label: "progress" });
  await downloader.pause(id);
  const inspected = await downloader.inspectPartial(directory);
  assert.deepEqual(inspected.resumable.map((entry) => [entry.downloadId, entry.phase, entry.receivedBytes]), [[id, "paused", 16 * 1024]]);
  assert.deepEqual(inspected.unknownEntries.map((entry) => entry.name).sort(), [...foreign].sort());
  await downloader.cancel(id);
  const cancelled = await final(id, ["cancelled"]);
  assert.equal(cancelled.phase, "cancelled");
  assert.deepEqual((await readdir(partial)).sort(), [...foreign].sort());
  await assert.rejects(downloader.resume(id), /LOCAL_MODEL_NOT_FOUND/);
});

test("insufficient free space refuses to start and reports required/available bytes", async (t) => {
  const content = randomBytes(64 * 1024);
  const { directory, downloader, updates } = await setup(t, {
    files: { "model.gguf": content },
    options: { statfs: async () => ({ bavail: 10, bsize: 4096 }) },
  });
  await assert.rejects(
    downloader.start({ modelId: "m", directory, files: [fileSpec(content)] }),
    (error) => error.code === "LOCAL_MODEL_DISK_SPACE" && error.availableBytes === 40_960,
  );
  const failed = updates.at(-1);
  assert.equal(failed.phase, "failed");
  assert.equal(failed.error.code, "LOCAL_MODEL_DISK_SPACE");
  assert.equal(failed.error.requiredBytes, content.length + 1024 ** 3);
  assert.equal(failed.error.availableBytes, 40_960);
  const partialEntries = await readdir(join(directory, PARTIAL_DIRECTORY)).catch(() => []);
  assert.deepEqual(partialEntries, []);
});

test("model and mmproj are published only after both verify", async (t) => {
  const model = randomBytes(192 * 1024);
  const mmproj = randomBytes(48 * 1024);
  const { fake, directory, downloader, final, updates } = await setup(t, {
    files: { "model.gguf": model, "mmproj-model-f16.gguf": mmproj },
  });
  fake.script(`ms:${REPO}/mmproj-model-f16.gguf`, { corrupt: true });
  const files = [fileSpec(model), fileSpec(mmproj, { name: "mmproj-model-f16.gguf", role: "mmproj" })];
  const id = await downloader.start({ modelId: "vision", directory, files, sourcePreference: "modelscope" });
  const failed = await final(id);
  assert.equal(failed.error.code, "LOCAL_MODEL_CHECKSUM_MISMATCH");
  assert.equal(fake.requestsOf("hf-resolve").length, 0);
  assert.equal(fake.requestsOf("hf-mirror-resolve").length, 0);
  assert.equal(await exists(join(directory, REPO, "model.gguf")), false);
  assert.equal((await stat(join(directory, PARTIAL_DIRECTORY, `${id}.0.part`))).size, model.length);
  updates.length = 0;
  await downloader.resume(id);
  const done = await final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(done.source, "huggingface");
  assert.deepEqual(done.result.files.map((file) => [file.role, file.relativePath, file.size]), [
    ["model", `${REPO}/model.gguf`, model.length],
    ["mmproj", `${REPO}/mmproj-model-f16.gguf`, mmproj.length],
  ]);
  assert.deepEqual(await readFile(join(directory, REPO, "model.gguf")), model);
  assert.deepEqual(await readFile(join(directory, REPO, "mmproj-model-f16.gguf")), mmproj);
  assert.deepEqual(await readdir(join(directory, PARTIAL_DIRECTORY)), []);
});

test("publication never replaces a different target and adopts an identical one", async (t) => {
  const content = randomBytes(64 * 1024);
  const { fake, directory, downloader, final } = await setup(t, { files: { "model.gguf": content } });
  const target = join(directory, REPO, "model.gguf");
  await mkdir(join(directory, REPO), { recursive: true });
  const other = randomBytes(content.length);
  await writeFile(target, other);
  const id = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  const failed = await final(id);
  assert.equal(failed.error.code, "LOCAL_MODEL_PATH_UNSAFE");
  assert.match(failed.error.detail, /target-exists/);
  assert.deepEqual(await readFile(target), other);

  await writeFile(target, content);
  const before = fake.requests.length;
  await downloader.cancel(id);
  const id2 = await downloader.start({ modelId: "m", directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  const done = await final(id2);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(fake.requests.length, before);
  assert.deepEqual(await readFile(target), content);
});

test("Windows final paths longer than MAX_PATH are refused before any file is created", async (t) => {
  const content = randomBytes(1024);
  const { downloader } = await setup(t, { files: { "model.gguf": content }, options: { platform: "win32" } });
  await assert.rejects(
    downloader.start({ modelId: "m", directory: `C:\\${"a".repeat(230)}`, files: [fileSpec(content)] }),
    /LOCAL_MODEL_PATH_TOO_LONG/,
  );
});

test("strict input validation rejects unsafe paths, digests and keys", async (t) => {
  const content = randomBytes(1024);
  const { directory, downloader } = await setup(t, { files: { "model.gguf": content } });
  const base = fileSpec(content);
  const cases = [
    { ...base, relativePath: "../escape.gguf" },
    { ...base, relativePath: `${PARTIAL_DIRECTORY}/x.gguf` },
    { ...base, relativePath: `${REPO}/model.bin` },
    { ...base, sha256: "ABC" },
    { ...base, extra: true },
  ];
  for (const file of cases) {
    await assert.rejects(downloader.start({ modelId: "m", directory, files: [file] }), /LOCAL_MODEL_INVALID_REQUEST/);
  }
  await assert.rejects(downloader.start({ modelId: "m", directory: "relative/dir", files: [base] }), /LOCAL_MODEL_INVALID_REQUEST/);
  await assert.rejects(downloader.start({ modelId: "bad id", directory, files: [base] }), /LOCAL_MODEL_INVALID_REQUEST/);
});

test("a new downloader instance lists and resumes a paused download after restart", async (t) => {
  const content = randomBytes(256 * 1024);
  const first = await setup(t, { files: { "model.gguf": content } });
  first.fake.script(`hf:${REPO}/model.gguf`, { stallAfter: 32 * 1024 });
  const id = await first.downloader.start({ modelId: "m", directory: first.directory, files: [fileSpec(content)], sourcePreference: "huggingface" });
  await waitFor(() => first.updates.find((update) => update.receivedBytes >= 32 * 1024), { label: "progress" });
  await first.downloader.dispose();
  const second = await setup(t, { fake: first.fake, directory: first.directory });
  const listed = await second.downloader.listResumable(first.directory);
  assert.deepEqual(listed, [{ downloadId: id, modelId: "m", receivedBytes: 32 * 1024, totalBytes: content.length, phase: "paused" }]);
  await second.downloader.resume(id);
  const done = await second.final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(first.fake.requestsOf("hf-resolve").at(-1).range, "bytes=32768-");
  assert.equal(first.fake.requestsOf("hf-mirror-resolve").length, 0);
  assert.deepEqual(await readFile(join(first.directory, REPO, "model.gguf")), content);
});

test("a paused HF Mirror download resumes on the same endpoint after restart", async (t) => {
  const content = randomBytes(128 * 1024);
  const first = await setup(t, { files: { "model.gguf": content } });
  first.fake.script(`hfresolve:${REPO}/model.gguf`, { status: 404 });
  first.fake.script(`hf-mirror:${REPO}/model.gguf`, { stallAfter: 32 * 1024 });
  const id = await first.downloader.start({
    modelId: "m", directory: first.directory, files: [fileSpec(content)], sourcePreference: "huggingface",
  });
  await waitFor(() => first.updates.find((update) => update.receivedBytes >= 32 * 1024), { label: "mirror progress" });
  await first.downloader.dispose();
  const sidecar = JSON.parse(await readFile(join(first.directory, PARTIAL_DIRECTORY, `${id}.json`), "utf8"));
  assert.equal(sidecar.source, "hf-mirror");
  assert.equal(sidecar.files[0].offset, 32 * 1024);
  const second = await setup(t, { fake: first.fake, directory: first.directory });
  assert.equal((await second.downloader.listResumable(first.directory))[0].downloadId, id);
  await second.downloader.resume(id);
  const done = await second.final(id);
  assert.equal(done.phase, "completed", JSON.stringify(done.error));
  assert.equal(done.source, "huggingface");
  assert.equal(first.fake.requestsOf("hf-resolve").length, 1);
  assert.deepEqual(first.fake.requestsOf("hf-mirror-resolve").map(({ range }) => range), [null, "bytes=32768-"]);
  assert.deepEqual(await readFile(join(first.directory, REPO, "model.gguf")), content);
});
