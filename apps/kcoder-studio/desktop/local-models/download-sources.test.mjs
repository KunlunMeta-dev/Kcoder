import assert from "node:assert/strict";
import test from "node:test";
import {
  GITHUB_RELEASE_BASE,
  MODEL_SOURCE_ORDER,
  REDIRECT_ALLOWLISTS,
  defaultModelSources,
  githubRedirectPolicy,
  hfMirrorRedirectPolicy,
  huggingfaceRedirectPolicy,
  huggingfaceResolveUrl,
  modelResolveUrl,
  modelscopeRedirectPolicy,
  modelscopeResolveUrl,
  normalizeMirrorBase,
  runtimeAssetSources,
} from "./download-sources.mjs";
import { createHttpClient, nodeTransport, validateRequestUrl } from "./http-client.mjs";
import { startFakeDownloadSource } from "./test-support/fake-download-source.mjs";

test("model resolve URLs pin repo, revision and encoded path components", () => {
  assert.equal(
    huggingfaceResolveUrl({ repo: "ggml-org/Qwen3-GGUF", revision: "52f9f9b8052fb9c8b69bba4a95eda0f319ac3d2a", path: "sub/Qwen3-Q4_K_M.gguf" }),
    "https://huggingface.co/ggml-org/Qwen3-GGUF/resolve/52f9f9b8052fb9c8b69bba4a95eda0f319ac3d2a/sub/Qwen3-Q4_K_M.gguf",
  );
  assert.deepEqual(MODEL_SOURCE_ORDER.map((endpoint) => defaultModelSources()[endpoint].base), [
    "https://huggingface.co", "https://hf-mirror.com", "https://modelscope.cn",
  ]);
  assert.equal(
    modelResolveUrl("hf-mirror", { repo: "ggml-org/Qwen3-GGUF", revision: "52f9f9b8052fb9c8b69bba4a95eda0f319ac3d2a", path: "sub/Qwen3-Q4_K_M.gguf" }),
    "https://hf-mirror.com/ggml-org/Qwen3-GGUF/resolve/52f9f9b8052fb9c8b69bba4a95eda0f319ac3d2a/sub/Qwen3-Q4_K_M.gguf",
  );
  assert.equal(
    modelscopeResolveUrl({ repo: "ggml-org/Qwen3-GGUF", revision: "master", path: "Qwen3-Q4_K_M.gguf" }),
    "https://modelscope.cn/models/ggml-org/Qwen3-GGUF/resolve/master/Qwen3-Q4_K_M.gguf",
  );
  assert.throws(() => huggingfaceResolveUrl({ repo: "a/../b", revision: "main", path: "x.gguf" }), /INVALID_REQUEST/);
  assert.throws(() => huggingfaceResolveUrl({ repo: "a/b", revision: "main", path: "../x.gguf" }), /INVALID_REQUEST/);
  assert.throws(() => modelscopeResolveUrl({ repo: "a/b", revision: "refs/pr/1", path: "x.gguf" }), /INVALID_REQUEST/);
});

test("redirect allowlists accept known CDNs only over https:443", () => {
  assert.ok(REDIRECT_ALLOWLISTS.huggingface.includes("*.hf.co"));
  const hf = (url) => huggingfaceRedirectPolicy("https://huggingface.co/x", url);
  assert.equal(hf("https://cas-bridge.xethub.hf.co/a?Expires=1"), true);
  assert.equal(hf("https://cdn-lfs-us-1.huggingface.co/a"), true);
  assert.equal(hf("https://huggingface.co/api/resolve-cache/a"), true);
  assert.equal(hf("https://hf.co.evil.example/a"), false);
  assert.equal(hf("https://evilhuggingface.co/a"), false);
  assert.equal(hf("http://cdn-lfs.huggingface.co/a"), false);
  assert.equal(hf("https://cdn-lfs.huggingface.co:8443/a"), false);
  assert.equal(hf("https://hf-mirror.com/a"), false);
  const mirror = (url) => hfMirrorRedirectPolicy("https://hf-mirror.com/x", url);
  assert.equal(mirror("https://hf-mirror.com/api/resolve-cache/a"), true);
  assert.equal(mirror("https://cdn-lfs.hf-mirror.com/a"), true);
  assert.equal(mirror("https://cas-bridge.xethub.hf.co/a"), true);
  assert.equal(mirror("https://hf-mirror.com.evil.example/a"), false);
  assert.equal(mirror("https://evilhf-mirror.com/a"), false);
  assert.equal(mirror("https://169.254.169.254/a"), false);
  assert.equal(mirror("https://modelscope.cn/a"), false);
  assert.equal(mirror("http://hf-mirror.com/a"), false);
  assert.equal(mirror("https://hf-mirror.com:8443/a"), false);
  const ms = (url) => modelscopeRedirectPolicy("https://modelscope.cn/x", url);
  assert.equal(ms("https://cdn-lfs-cn-1.modelscope.cn/a"), true);
  assert.equal(ms("https://bucket.oss-cn-hangzhou.aliyuncs.com/a"), true);
  assert.equal(ms("https://aliyuncs.com.evil.example/a"), false);
  const gh = (url) => githubRedirectPolicy("https://github.com/x", url);
  assert.equal(gh("https://release-assets.githubusercontent.com/a"), true);
  assert.equal(gh("https://objects.githubusercontent.com/a"), true);
  assert.equal(gh("https://github.com.evil.example/a"), false);
});

test("runtime sources try normalized mirrors in order before GitHub", () => {
  const sources = runtimeAssetSources({
    mirrors: ["https://mirror.example/llama/", "http://insecure.example", "https://user:pw@m.example", "https://mirror.example/llama"],
    build: "b12774",
    asset: "llama-b12774-bin-ubuntu-x64.tar.gz",
  });
  assert.deepEqual(
    sources.map((source) => [source.kind, source.url]),
    [
      ["mirror", "https://mirror.example/llama/b12774/llama-b12774-bin-ubuntu-x64.tar.gz"],
      ["github", `${GITHUB_RELEASE_BASE}/b12774/llama-b12774-bin-ubuntu-x64.tar.gz`],
    ],
  );
  assert.equal(normalizeMirrorBase("https://m.example/a?x=1"), null);
  assert.equal(normalizeMirrorBase("https://m.example/a#f"), null);
  assert.throws(() => runtimeAssetSources({ build: "latest", asset: "a.zip" }), /INVALID_REQUEST/);
});

test("http client rejects credentials, plain http and forbidden headers", async () => {
  assert.throws(() => validateRequestUrl("https://user:pw@huggingface.co/x"), /HTTP_URL_REJECTED/);
  assert.throws(() => validateRequestUrl("http://huggingface.co/x"), /HTTP_URL_REJECTED/);
  assert.throws(() => validateRequestUrl("http://localhost:1/x", { allowHttpLoopback: true }), /HTTP_URL_REJECTED/);
  assert.equal(validateRequestUrl("http://127.0.0.1:1/x#frag", { allowHttpLoopback: true }), "http://127.0.0.1:1/x");
  const strict = createHttpClient({ transport: nodeTransport() });
  await assert.rejects(strict.request("http://127.0.0.1:1/x"), /HTTP_URL_REJECTED/);
  const client = createHttpClient({ transport: nodeTransport({ allowHttpLoopbackForTests: true }) });
  await assert.rejects(client.request("http://127.0.0.1:1/x", { headers: { Authorization: "Bearer x" } }), /HTTP_URL_REJECTED/);
  await assert.rejects(client.request("http://127.0.0.1:1/x", { headers: { Cookie: "a=b" } }), /HTTP_URL_REJECTED/);
});

test("fetchFollowing keeps first-hop headers and enforces the redirect policy", async (t) => {
  const fake = await startFakeDownloadSource();
  t.after(() => fake.close());
  const content = Buffer.from("GGUF-test-bytes");
  fake.addHfRepo({ repo: "o/r", commit: "a".repeat(40), files: { "m.gguf": content } });
  const client = createHttpClient({ transport: nodeTransport({ allowHttpLoopbackForTests: true }) });
  const url = `${fake.hfBase}/o/r/resolve/${"a".repeat(40)}/m.gguf`;
  const response = await client.fetchFollowing(url, { allowRedirect: (_from, to) => new URL(to).hostname === "127.0.0.1" });
  assert.equal(response.status, 200);
  assert.equal(response.redirects.length, 1);
  assert.equal(response.firstHop.status, 302);
  assert.equal(response.firstHop.headers["x-linked-size"], String(content.length));
  const chunks = [];
  for await (const chunk of response.body) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), content);
  await assert.rejects(client.fetchFollowing(url, { allowRedirect: () => false }), /HTTP_REDIRECT_REJECTED/);
  await assert.rejects(client.fetchFollowing(url, { allowRedirect: () => true, maxRedirects: 0 }), /HTTP_TOO_MANY_REDIRECTS/);
});
