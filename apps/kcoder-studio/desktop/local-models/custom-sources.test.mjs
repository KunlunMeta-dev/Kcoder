import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { buildCandidates, classifyRole, customDownloadFiles, parseModelUrl, resolveCustomSource } from "./custom-sources.mjs";
import { createHttpClient, nodeTransport } from "./http-client.mjs";
import { loopbackRedirectPolicy, sha256, startFakeDownloadSource } from "./test-support/fake-download-source.mjs";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

test("parseModelUrl accepts only the documented Hugging Face and ModelScope shapes", () => {
  const accepted = [
    ["https://huggingface.co/ggml-org/Qwen3-GGUF", { source: "huggingface", repo: "ggml-org/Qwen3-GGUF", revision: null, path: null, kind: "repo" }],
    ["https://huggingface.co/ggml-org/Qwen3-GGUF/", { source: "huggingface", repo: "ggml-org/Qwen3-GGUF", revision: null, path: null, kind: "repo" }],
    ["https://huggingface.co/ggml-org/Qwen3-GGUF/blob/main/Qwen3-Q4_K_M.gguf", { source: "huggingface", repo: "ggml-org/Qwen3-GGUF", revision: "main", path: "Qwen3-Q4_K_M.gguf", kind: "file" }],
    ["https://huggingface.co/ggml-org/Qwen3-GGUF/resolve/main/sub/Qwen3.gguf?download=true", { source: "huggingface", repo: "ggml-org/Qwen3-GGUF", revision: "main", path: "sub/Qwen3.gguf", kind: "file" }],
    ["https://huggingface.co/ggml-org/Qwen3-GGUF/tree/main", { source: "huggingface", repo: "ggml-org/Qwen3-GGUF", revision: "main", path: null, kind: "repo" }],
    ["https://huggingface.co/ggml-org/Qwen3-GGUF/tree/v1.0/Q4", { source: "huggingface", repo: "ggml-org/Qwen3-GGUF", revision: "v1.0", path: "Q4", kind: "tree" }],
    ["https://modelscope.cn/models/ggml-org/Qwen3-GGUF", { source: "modelscope", repo: "ggml-org/Qwen3-GGUF", revision: null, path: null, kind: "repo" }],
    ["https://modelscope.cn/models/ggml-org/Qwen3-GGUF/file/view/master/Qwen3.gguf", { source: "modelscope", repo: "ggml-org/Qwen3-GGUF", revision: "master", path: "Qwen3.gguf", kind: "file" }],
    ["https://modelscope.cn/models/ggml-org/Qwen3-GGUF/resolve/master/Qwen3.gguf", { source: "modelscope", repo: "ggml-org/Qwen3-GGUF", revision: "master", path: "Qwen3.gguf", kind: "file" }],
  ];
  for (const [url, expected] of accepted) assert.deepEqual(parseModelUrl(url), expected, url);

  const rejected = [
    "http://huggingface.co/ggml-org/Qwen3-GGUF",
    "https://user:pw@huggingface.co/ggml-org/Qwen3-GGUF",
    "https://huggingface.co:8443/ggml-org/Qwen3-GGUF",
    "https://hf.co/ggml-org/Qwen3-GGUF",
    "https://www.modelscope.cn/models/ggml-org/Qwen3-GGUF",
    "https://evil.example/ggml-org/Qwen3-GGUF",
    "https://huggingface.co/ggml-org",
    "https://huggingface.co/ggml-org/Qwen3-GGUF/discussions/1",
    "https://huggingface.co/ggml-org/Qwen3-GGUF/blob/main",
    "https://huggingface.co/ggml-org/Qwen3-GGUF/blob/refs%2Fpr%2F1/x.gguf",
    "https://huggingface.co/ggml-org/Qwen3-GGUF/blob/main/../x.gguf",
    "https://huggingface.co/ggml-org/Qwen3-GGUF/blob/main/a%20b.gguf",
    "https://huggingface.co/ggml-org/Qwen3-GGUF?x=1",
    "https://huggingface.co/ggml-org/Qwen3-GGUF/resolve/main/x.gguf?download=true&x=1",
    "https://huggingface.co/ggml-org/Qwen3-GGUF#readme",
    "https://modelscope.cn/ggml-org/Qwen3-GGUF",
    "https://modelscope.cn/models/ggml-org/Qwen3-GGUF/files",
    "https://huggingface.co/datasets/x/y",
    "not a url",
  ];
  for (const url of rejected) {
    assert.throws(() => parseModelUrl(url), /LOCAL_MODEL_URL_UNSUPPORTED/, url);
  }
  assert.throws(() => parseModelUrl("https://huggingface.co/o/r/blob/main/README.md"), /LOCAL_MODEL_NOT_GGUF/);
});

test("roles and shard grouping", () => {
  assert.equal(classifyRole("mmproj-Qwen3-VL-F16.gguf"), "mmproj");
  assert.equal(classifyRole("Qwen3-VL-mmproj-f16.gguf"), "mmproj");
  assert.equal(classifyRole("mtp-Qwen3.gguf"), "auxiliary");
  assert.equal(classifyRole("dflash-Qwen3.gguf"), "auxiliary");
  assert.equal(classifyRole("Qwen3-0.6B-draft-Q8_0.gguf"), "auxiliary");
  assert.equal(classifyRole("sub/Qwen3-Q4_K_M.gguf"), "model");
  const h = (n) => n.toString(16).padStart(64, "0");
  const candidates = buildCandidates([
    { path: "Big-Q4_K_M-00002-of-00003.gguf", size: 20, sha256: h(2) },
    { path: "Big-Q4_K_M-00001-of-00003.gguf", size: 10, sha256: h(1) },
    { path: "Big-Q4_K_M-00003-of-00003.gguf", size: 30, sha256: h(3) },
    { path: "Broken-00001-of-00002.gguf", size: 5, sha256: h(4) },
    { path: "mmproj-F16.gguf", size: 7, sha256: h(5) },
    { path: "Small-Q8_0.gguf", size: 3, sha256: h(6) },
  ]);
  assert.deepEqual(
    candidates.map(({ name, size, role, shards }) => ({ name, size, role, shards })),
    [
      { name: "Big-Q4_K_M-00001-of-00003.gguf", size: 60, role: "model", shards: 3 },
      { name: "Small-Q8_0.gguf", size: 3, role: "model", shards: 1 },
      { name: "mmproj-F16.gguf", size: 7, role: "mmproj", shards: 1 },
    ],
  );
  assert.deepEqual(candidates[0].files.map((file) => file.path), [
    "Big-Q4_K_M-00001-of-00003.gguf",
    "Big-Q4_K_M-00002-of-00003.gguf",
    "Big-Q4_K_M-00003-of-00003.gguf",
  ]);
});

async function setup(t) {
  const fake = await startFakeDownloadSource();
  t.after(() => fake.close());
  const http = createHttpClient({ transport: nodeTransport({ allowHttpLoopbackForTests: true }) });
  const endpoints = {
    huggingface: { base: fake.hfBase, allowRedirect: loopbackRedirectPolicy },
    "hf-mirror": { base: fake.hfMirrorBase, allowRedirect: loopbackRedirectPolicy },
    modelscope: { base: fake.msBase, allowRedirect: loopbackRedirectPolicy },
  };
  // Public URLs are parsed as-is; API requests go to the loopback fake via endpoints.
  const resolve = (url) => resolveCustomSource({ http, url, endpoints });
  return { fake, resolve };
}

test("Hugging Face resolution pins the revision to a commit and lists sha256-bound GGUF candidates", async (t) => {
  const { fake, resolve } = await setup(t);
  const shard1 = randomBytes(300);
  const shard2 = randomBytes(200);
  const mmproj = randomBytes(100);
  fake.addHfRepo({
    repo: "acme/Model-GGUF",
    commit: COMMIT,
    license: "apache-2.0",
    treePageSize: 2,
    files: {
      "Model-Q4_K_M-00001-of-00002.gguf": shard1,
      "Model-Q4_K_M-00002-of-00002.gguf": shard2,
      "mmproj-Model-F16.gguf": mmproj,
    },
    extraTree: [
      { type: "file", path: "README.md", size: 10, oid: "a".repeat(40) },
      { type: "file", path: "no-lfs.gguf", size: 10, oid: "b".repeat(40) },
      { type: "directory", path: "sub", oid: "c".repeat(40) },
    ],
  });
  const resolution = await resolve("https://huggingface.co/acme/Model-GGUF/blob/main/Model-Q4_K_M-00002-of-00002.gguf");
  assert.equal(resolution.source, "huggingface");
  assert.equal(resolution.revision, COMMIT);
  assert.equal(resolution.license, "apache-2.0");
  assert.equal(resolution.selected, "Model-Q4_K_M-00001-of-00002.gguf");
  assert.deepEqual(
    resolution.candidates.map(({ name, size, sha256: digest, role, shards }) => ({ name, size, sha256: digest, role, shards })),
    [
      { name: "Model-Q4_K_M-00001-of-00002.gguf", size: 500, sha256: sha256(shard1), role: "model", shards: 2 },
      { name: "mmproj-Model-F16.gguf", size: 100, sha256: sha256(mmproj), role: "mmproj", shards: 1 },
    ],
  );
  const trees = fake.requestsOf("hf-tree");
  assert.ok(trees.length >= 2, "tree pagination follows Link rel=next");
  assert.ok(trees.every((request) => request.path.endsWith(`/tree/${COMMIT}`)));
  assert.equal(fake.requestsOf("hf-revision")[0].path, "/hf/api/models/acme/Model-GGUF/revision/main");
  assert.equal(fake.requestsOf("hf-mirror-revision").length, 0);

  const files = customDownloadFiles(resolution, { file: resolution.selected, mmproj: "mmproj-Model-F16.gguf" });
  assert.deepEqual(files.map((file) => [file.role, file.relativePath, file.sources[0].revision]), [
    ["model", "acme/Model-GGUF/Model-Q4_K_M-00001-of-00002.gguf", COMMIT],
    ["model", "acme/Model-GGUF/Model-Q4_K_M-00002-of-00002.gguf", COMMIT],
    ["mmproj", "acme/Model-GGUF/mmproj-Model-F16.gguf", COMMIT],
  ]);
  assert.throws(() => customDownloadFiles(resolution, { file: "mmproj-Model-F16.gguf" }), /not-a-model/);
});

test("Hugging Face metadata falls back to the fixed mirror after a temporary failure", async (t) => {
  const { fake, resolve } = await setup(t);
  const repo = "acme/Model-GGUF";
  const model = randomBytes(64);
  fake.addHfRepo({ repo, commit: COMMIT, files: { "a.gguf": model }, endpoint: "hf-mirror" });
  fake.script(`hf-revision:${repo}`, { status: 503 });
  const result = await resolve(`https://huggingface.co/${repo}/blob/main/a.gguf`);
  assert.equal(result.revision, COMMIT);
  assert.deepEqual(fake.requests.map(({ kind }) => kind), ["hf-revision", "hf-mirror-revision", "hf-mirror-tree"]);
  const [file] = customDownloadFiles(result, { file: result.selected });
  assert.equal(file.sha256, sha256(model));
  assert.deepEqual(file.sources, [{ kind: "huggingface", repo, revision: COMMIT, path: "a.gguf" }]);
});

test("a failed tree request uses the already pinned official commit at the mirror", async (t) => {
  const { fake, resolve } = await setup(t);
  const repo = "acme/Model-GGUF";
  const model = randomBytes(64);
  fake.addHfRepo({ repo, commit: COMMIT });
  fake.addHfRepo({ repo, commit: COMMIT, files: { "a.gguf": model }, endpoint: "hf-mirror" });
  fake.script(`hf-tree:${repo}`, { status: 503 });
  const result = await resolve(`https://huggingface.co/${repo}`);
  assert.equal(result.revision, COMMIT);
  assert.equal(result.candidates[0].sha256, sha256(model));
  assert.deepEqual(fake.requests.map(({ kind }) => kind), ["hf-revision", "hf-tree", "hf-mirror-tree"]);
  assert.equal(fake.requestsOf("hf-mirror-tree")[0].path, `/hf-mirror/api/models/${repo}/tree/${COMMIT}`);
});

test("mirror metadata cannot substitute a different commit in a pinned Hugging Face URL", async (t) => {
  const { fake, resolve } = await setup(t);
  const repo = "acme/Model-GGUF";
  fake.addHfRepo({ repo, commit: "f".repeat(40), endpoint: "hf-mirror" });
  fake.script(`hf-revision:${repo}`, { status: 503 });
  await assert.rejects(resolve(`https://huggingface.co/${repo}/resolve/${COMMIT}/a.gguf`), /LOCAL_MODEL_SOURCE_UNAVAILABLE: commit/);
  assert.deepEqual(fake.requests.map(({ kind }) => kind), ["hf-revision", "hf-mirror-revision"]);
});

test("gated, private, unauthorized and missing repositories map to contract errors", async (t) => {
  const { fake, resolve } = await setup(t);
  fake.addHfRepo({ repo: "acme/Gated", commit: COMMIT, gated: "manual", files: { "a.gguf": randomBytes(10) } });
  fake.addHfRepo({ repo: "acme/Private", commit: COMMIT, private: true, files: { "a.gguf": randomBytes(10) } });
  fake.addHfRepo({ repo: "acme/Locked", commit: COMMIT, unauthorized: true, files: {} });
  fake.addMsRepo({ repo: "acme/Locked", unauthorized: true });
  await assert.rejects(resolve("https://huggingface.co/acme/Gated"), /LOCAL_MODEL_SOURCE_UNAUTHORIZED/);
  await assert.rejects(resolve("https://huggingface.co/acme/Private"), /LOCAL_MODEL_SOURCE_UNAUTHORIZED/);
  await assert.rejects(resolve("https://huggingface.co/acme/Locked"), /LOCAL_MODEL_SOURCE_UNAUTHORIZED/);
  await assert.rejects(resolve("https://huggingface.co/acme/Missing"), /LOCAL_MODEL_SOURCE_UNAVAILABLE/);
  await assert.rejects(resolve("https://modelscope.cn/models/acme/Locked"), /LOCAL_MODEL_SOURCE_UNAUTHORIZED/);
  await assert.rejects(resolve("https://modelscope.cn/models/acme/Missing"), /LOCAL_MODEL_SOURCE_UNAVAILABLE/);
  assert.equal(fake.requestsOf("hf-mirror-revision").length, 0);
});

test("ModelScope resolution keeps the branch and reads Sha256/Size from the files API", async (t) => {
  const { fake, resolve } = await setup(t);
  const model = randomBytes(64);
  fake.addMsRepo({ repo: "acme/Model-GGUF", revision: "master", files: { "Q4/Model-Q4_K_M.gguf": model, "README.md": randomBytes(4) } });
  const resolution = await resolve("https://modelscope.cn/models/acme/Model-GGUF/file/view/master/Q4/Model-Q4_K_M.gguf");
  assert.equal(resolution.revision, "master");
  assert.equal(resolution.license, null);
  assert.equal(resolution.selected, "Q4/Model-Q4_K_M.gguf");
  assert.deepEqual(resolution.candidates.map(({ name, size, sha256: digest, role }) => ({ name, size, sha256: digest, role })), [
    { name: "Q4/Model-Q4_K_M.gguf", size: 64, sha256: sha256(model), role: "model" },
  ]);
  const request = fake.requestsOf("ms-files")[0];
  assert.equal(request.query, "?Recursive=true&Revision=master");
  await assert.rejects(resolve("https://modelscope.cn/models/acme/Model-GGUF/resolve/master/Other.gguf"), /not-listed/);
});
