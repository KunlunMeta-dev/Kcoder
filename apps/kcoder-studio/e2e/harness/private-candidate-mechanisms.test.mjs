import assert from "node:assert/strict";
import { basename, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { repoRoot } from "./run-context.mjs";
import { readPrivateCandidateSplitPlans } from "./private-candidate-source-closure.mjs";
import { mapGeneratedProfilePosition, recordScriptUrlIdentity, resolveScriptMapBinding } from "./render-profile-attribution-contract.mjs";

// Construction contracts need no historical Git objects, baseline artifact, browser or model.
const plans = readPrivateCandidateSplitPlans();
const groups = new Map();
for (const plan of plans) for (const group of plan.groups) groups.set(group.path, group);
for (const group of groups.values()) test(`${group.factory}: construction preserves actual original function references without IO`, async () => {
  let calls = 0;
  const dependencies = new Proxy({}, { get() { return () => { calls++; assert.fail("construction must not start resources"); }; } });
  const module = await import(pathToFileURL(resolve(repoRoot, group.path)).href);
  const functions = module[group.factory](dependencies);
  assert.deepEqual(Object.keys(functions), group.names);
  assert.ok(Object.values(functions).every(value => typeof value === "function"));
  assert.equal(calls, 0);
});

test("samples-only source exclusions retain the original private-value boundary", async () => {
  const group = plans.find(plan => plan.key === "home-samples-r2").groups.find(group => group.key === "inputs");
  const module = await import(pathToFileURL(resolve(repoRoot, group.path)).href);
  const source = module[group.factory]({ assert, basename });
  assert.equal(source.sourceSnapshotFilter("/owned/.env"), false);
  assert.equal(source.dependencySnapshotExcluded("credentials.json", false), true);
  assert.equal(source.gatewayRuntimeStable({ sourceDigest: "a" }, { sourceDigest: "b" }), false);
});

test("private source-map attribution maps actual top-function and long-task frames without a browser", async () => {
  const group = plans.find(plan => plan.key === "source-maps").groups.find(group => group.key === "measurements");
  const module = await import(pathToFileURL(resolve(repoRoot, group.path)).href);
  const mapBytes = Buffer.from(JSON.stringify({ version: 3, file: "index.js", sources: ["src/TaskTranscript.tsx"],
    names: ["TaskTranscript"], mappings: "AAAAA" }));
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  const entry = { path: "index.js.map", size: mapBytes.length, sha256: sha256(mapBytes) };
  const frame = { lineNumber: 0, columnNumber: 0,
    scriptUrlIdentity: recordScriptUrlIdentity("http://127.0.0.1:41991/index.js", "http://127.0.0.1:41991/") };
  let reads = 0;
  const { mapCpuProfileWithSourceMaps } = module[group.factory]({ assert, createRequire, repoRoot, resolve,
    mapGeneratedProfilePosition, resolveScriptMapBinding, sha256,
    readVerifiedMobileExportFile: async (root, actual) => {
      assert.equal(root, "/owned/source-map-unit"); assert.deepEqual(actual, entry); reads++; return mapBytes;
    } });
  const result = await mapCpuProfileWithSourceMaps({ topFunctions: [frame],
    longTaskStackAttribution: [{ topStacks: [{ stack: [frame] }] }] }, "/owned/source-map-unit",
  { enabled: true, bundleSha256: "a".repeat(64), mapFiles: [entry] }, "a".repeat(64));
  assert.equal(result.mappedFrameCount, 2);
  assert.equal(result.unmappedFrameCount, 0);
  assert.equal(reads, 1, "one map is reused only within this profile attribution");
  for (const mapped of [result.mappedTopFunctions[0], result.mappedLongTaskAttribution[0].topStacks[0].stack[0]]) {
    assert.equal(mapped.originalPosition.originalPosition.source, "src/TaskTranscript.tsx");
    assert.equal(mapped.originalPosition.originalPosition.line, 1);
  }
  assert.ok(group.parameters.includes("mapGeneratedProfilePosition"), "the launcher dependency plan must include the mapper");
});
