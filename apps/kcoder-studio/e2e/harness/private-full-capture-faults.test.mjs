import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { RunContext, repoRoot } from "./run-context.mjs";
import { readVerifiedMobileExportFile } from "./mobile-web-export-input.mjs";
import {
  mapGeneratedProfilePosition,
  recordScriptUrlIdentity,
  resolveScriptMapBinding,
  verifyPinnedSourceInventoryBytes,
} from "./render-profile-attribution-contract.mjs";
import { createPrivateFullCaptureMeasurements } from "./private-candidate-modules/full-capture/measurements.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function isolatedDiagnosticPage({ focused, diagnosticFails }) {
  const realm = createContext({});
  const execute = (source) => runInContext(source, realm, { timeout: 1_000 });
  execute(`
    globalThis.window = globalThis;
    globalThis.Element = class Element {
      tagName = "BODY";
      isConnected = true;
      outerHTML = "<textarea data-testid='message-input'></textarea>";
      getAttribute(name) { return name === "data-testid" ? "message-input" : null; }
      hasAttribute() { return false; }
    };
    globalThis.HTMLElement = class HTMLElement extends Element {};
    globalThis.HTMLInputElement = class HTMLInputElement extends HTMLElement {};
    globalThis.HTMLTextAreaElement = class HTMLTextAreaElement extends HTMLElement {
      tagName = "TEXTAREA";
      disabled = false;
      readOnly = false;
      value = "";
      focus() { if (${JSON.stringify(focused)}) document.activeElement = this; }
    };
    const input = new HTMLTextAreaElement();
    globalThis.document = {
      input, activeElement: new HTMLElement(),
      querySelector() {
        if (${JSON.stringify(diagnosticFails)}) throw new Error("secondary diagnostic DOM failure");
        return input;
      },
      querySelectorAll() { return []; },
    };
    globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", pointerEvents: "auto" });
    globalThis.__phoneRenderArmInput = () => {};
    globalThis.__phoneRenderInputResult = () => null;
  `);
  async function evaluate(callback, argument) {
    // Only callback source and its serialized argument enter the isolated realm.
    const value = await execute(`(${callback.toString()})(${JSON.stringify(argument) ?? "undefined"})`);
    return structuredClone(value);
  }
  return {
    evaluate,
    getByTestId(name) {
      assert.equal(name, "message-input");
      return {
        async waitFor() {},
        async click() { execute("document.input.focus()"); },
        async fill(value) { execute(`document.input.value = ${JSON.stringify(value)}`); },
        async evaluate(callback) { return structuredClone(await execute(`(${callback.toString()})(document.input)`)); },
        async press() { throw new Error("primary input delivery failure"); },
      };
    },
    async waitForFunction() { assert.fail("failed key delivery must not wait for a result"); },
  };
}

for (const focused of [false, true]) {
  for (const diagnosticFails of [false, true]) {
    test(`model-independent full-capture: ${focused ? "key delivery" : "focus"} failure survives ${diagnosticFails ? "failed" : "serialized"} diagnostic`, async () => {
      const page = isolatedDiagnosticPage({ focused, diagnosticFails });
      assert.equal(await page.evaluate(() => typeof focusState), "undefined");
      assert.equal(await page.evaluate(() => typeof focusSnapshot), "undefined");
      const measurements = createPrivateFullCaptureMeasurements({ performance, waitForTwoFrames: async () => {}, collectLongTasks: async () => [] });
      const [result] = await measurements.measureInputFeedback(page, {}, "source", 1, "unmounted", 1);
      assert.equal(result.ok, false);
      assert.equal(result.focusState.focused, focused);
      assert.match(result.error, focused ? /^primary input delivery failure$/ : /input focus did not remain/);
      assert.doesNotMatch(result.error, /secondary|ReferenceError/);
      if (diagnosticFails) {
        assert.deepEqual(result.diagnostic, { unavailable: true });
      } else {
        assert.deepEqual(result.diagnostic.focusState, result.focusState);
        assert.equal(result.diagnostic.inputConnected, true);
        assert.equal(result.diagnostic.activeElementTag, focused ? "TEXTAREA" : "BODY");
      }
    });
  }
}

test("model-independent full-capture: real source-map decoding counts pinned, dependency and rejected frames at their actual structure", async (t) => {
  const context = await RunContext.create(import.meta.url, { tier: "unit", modelPolicy: "model-independent" });
  let failure;
  let reads = 0;
  try {
    const bundleRoot = context.pathInState("bundle");
    await mkdir(resolve(bundleRoot, "assets"), { recursive: true });
    const mobileContent = "export const Counter = 1;\n";
    const sharedContent = "export const Badge = 2;\n";
    const changedContent = "export const Changed = 3;\n";
    const sourceRoots = [
      { name: "mobile", sourceRoot: context.pathInState("source/mobile"), destination: "apps/kcoder-studio/mobile", sha256: "1".repeat(64), fileCount: 2 },
      { name: "studio-shared", sourceRoot: context.pathInState("source/shared"), destination: "apps/kcoder-studio/shared", sha256: "2".repeat(64), fileCount: 1 },
    ];
    const files = [
      { root: "mobile", path: "src/app/Counter.tsx", size: Buffer.byteLength(mobileContent), sha256: sha256(mobileContent) },
      { root: "mobile", path: "src/app/Changed.tsx", size: Buffer.byteLength(changedContent), sha256: sha256(changedContent) },
      { root: "studio-shared", path: "components/Badge.tsx", size: Buffer.byteLength(sharedContent), sha256: sha256(sharedContent) },
    ];
    for (const [index, content] of [mobileContent, changedContent, sharedContent].entries()) {
      const entry = files[index];
      const path = resolve(sourceRoots.find((root) => root.name === entry.root).sourceRoot, entry.path);
      await mkdir(resolve(path, ".."), { recursive: true });
      await writeFile(path, content);
      assert.equal(sha256(await readFile(path)), entry.sha256);
    }
    const inventoryBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, status: "derived-post-export-exact-source-inventory", sourceTreeSha256: "3".repeat(64),
      fileCount: files.length, sourceRoots, files,
    }));
    const candidateSourceInventory = verifyPinnedSourceInventoryBytes({
      inventoryBytes, candidateDigest: sha256(inventoryBytes), candidateFiles: files.length,
      sourceTreeSha256: "3".repeat(64), sourceRoots, inputRoots: sourceRoots,
    });
    const mapBytes = Buffer.from(JSON.stringify({
      version: 3, file: "index.js",
      sources: ["/src/app/Counter.tsx", "/../shared/components/Badge.tsx", "node_modules/example/index.js", "/private/fixture-secret.ts", "/src/app/Missing.tsx", "/src/app/Changed.tsx", "/../shared/../components/Badge.tsx", "/src/app/../other/Counter.tsx", "/../shared-unknown/components/Badge.tsx"],
      sourcesContent: [mobileContent, sharedContent, "module.exports = 1;", "private fixture", "missing fixture", "changed after pin", sharedContent, mobileContent, sharedContent],
      names: [], mappings: "AAAA;ACAA;ACAA;ACAA;ACAA;ACAA;ACAA;ACAA;ACAA;",
    }));
    const mapEntry = { path: "assets/index.js.map", size: mapBytes.length, sha256: sha256(mapBytes) };
    await writeFile(resolve(bundleRoot, mapEntry.path), mapBytes);
    const bundleSha256 = "4".repeat(64);
    const evidence = { enabled: true, bundleSha256, mapFiles: [mapEntry] };
    const measurements = createPrivateFullCaptureMeasurements({
      assert, createRequire, repoRoot, resolve, sha256, mapGeneratedProfilePosition, resolveScriptMapBinding,
      async readVerifiedMobileExportFile(root, entry, label) {
        reads++;
        return readVerifiedMobileExportFile(root, entry, label);
      },
    });
    const frame = (lineNumber, path = "assets/index.js") => ({
      functionName: `frame-${lineNumber}`, scriptPath: path, lineNumber, columnNumber: 0,
      scriptUrlIdentity: recordScriptUrlIdentity(`http://owned.invalid/mobile/${path}`, "http://owned.invalid/"),
    });
    const profile = {
      topFunctions: [
        ...Array.from({ length: 10 }, (_, index) => frame(index)), frame(null),
        { ...frame(0), scriptUrlIdentity: recordScriptUrlIdentity("http://foreign.invalid/private.js", "http://owned.invalid/") },
        frame(0, "assets/missing.js"),
      ],
      longTaskStackAttribution: [{ topStacks: [{ stack: [frame(0), frame(1), frame(2)] }] }],
    };
    const untouched = structuredClone(profile);
    const result = await measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, evidence, bundleSha256, { candidateSourceInventory }, "/mobile");
    await context.writeArtifactJson("mapped-frame-evidence.json", result);
    assert.equal(result.mappedFrameCount, 6);
    assert.equal(result.unmappedFrameCount, 10);
    assert.equal(result.pinnedMobileFrameCount, 2);
    assert.equal(result.pinnedSharedFrameCount, 2);
    assert.equal(result.dependencyFrameCount, 2);
    assert.deepEqual(result.sourcePathStatusCounts, {
      PINNED_METRO_SOURCE: 4, RELATIVE_SOURCE: 2, UNSCOPED_ABSOLUTE_SOURCE_REDACTED: 1,
      PINNED_SOURCE_FILE_MISSING_OR_AMBIGUOUS: 1, SOURCE_CONTENT_SHA256_MISMATCH: 1,
      INVALID_METRO_SOURCE_ALIAS: 3, NO_ORIGINAL_POSITION: 1, MISSING_GENERATED_POSITION: 1, UNAVAILABLE: 2,
    });
    const mobile = result.mappedTopFunctions[0].originalPosition;
    assert.equal(mobile.sourceMapStatus, "EXACT_BUNDLE_PATH_MATCH");
    assert.equal(mobile.sourceMapMountNormalization, "EXACT_TRUSTED_MOUNT_PREFIX_STRIPPED");
    assert.deepEqual(mobile.originalPosition, {
      status: "MAPPED", source: "apps/kcoder-studio/mobile/src/app/Counter.tsx", sourcePathStatus: "PINNED_METRO_SOURCE", line: 1, column: 0, name: null,
    });
    assert.equal(mobile.originalPosition.originalPosition, undefined);
    assert.equal(reads, 1, "one verified map is reused within this attribution call across all frames");
    assert.deepEqual(profile, untouched, "mapping leaves the original profile intact");

    const empty = await measurements.mapCpuProfileWithSourceMaps({}, bundleRoot, evidence, bundleSha256, { candidateSourceInventory }, "/mobile");
    assert.equal(empty.mappedFrameCount, 0);
    assert.equal(empty.unmappedFrameCount, 0);
    assert.deepEqual(empty.sourcePathStatusCounts, {});
    assert.equal(reads, 1, "an empty profile does not read a map");
    await assert.rejects(measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, evidence, "5".repeat(64), { candidateSourceInventory }, "/mobile"), /source maps must bind to the exact profile input bundle/);
    await assert.rejects(measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, evidence, bundleSha256, { candidateSourceInventory }), /exact trusted Mobile mount path/);
    assert.equal(reads, 1, "invalid bundle or missing mount fails before reading a map");
    const unpinned = await measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, evidence, bundleSha256, undefined, "/mobile");
    assert.equal(unpinned.pinnedMobileFrameCount, 0);
    assert.equal(unpinned.pinnedSharedFrameCount, 0);
    assert.equal(unpinned.mappedTopFunctions[0].originalPosition.originalPosition.status, "PINNED_SOURCE_INVENTORY_MISSING");
    const swapped = JSON.parse(mapBytes.toString("utf8"));
    [swapped.sourcesContent[0], swapped.sourcesContent[1]] = [swapped.sourcesContent[1], swapped.sourcesContent[0]];
    const swappedBytes = Buffer.from(JSON.stringify(swapped));
    await writeFile(resolve(bundleRoot, mapEntry.path), swappedBytes);
    const swappedEvidence = { ...evidence, mapFiles: [{ ...mapEntry, size: swappedBytes.length, sha256: sha256(swappedBytes) }] };
    const wrongContents = await measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, swappedEvidence, bundleSha256, { candidateSourceInventory }, "/mobile");
    assert.equal(wrongContents.pinnedMobileFrameCount, 0);
    assert.equal(wrongContents.pinnedSharedFrameCount, 0);
    for (const index of [0, 1]) assert.equal(wrongContents.mappedTopFunctions[index].originalPosition.originalPosition.status, "SOURCE_CONTENT_SHA256_MISMATCH");
    for (const alias of ["/../shared/components/Badge.tsx", "/shared/components/Badge.tsx", "/src/app/../app/Counter.tsx"]) {
      const ambiguous = JSON.parse(mapBytes.toString("utf8"));
      ambiguous.sources.push(alias);
      ambiguous.sourcesContent.push(sharedContent);
      const bytes = Buffer.from(JSON.stringify(ambiguous));
      await writeFile(resolve(bundleRoot, mapEntry.path), bytes);
      const ambiguousEvidence = { ...evidence, mapFiles: [{ ...mapEntry, size: bytes.length, sha256: sha256(bytes) }] };
      await assert.rejects(measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, ambiguousEvidence, bundleSha256, { candidateSourceInventory }, "/mobile"), /Metro source aliases must have unique resolved identities/);
    }
    const corrupted = Buffer.from(mapBytes);
    corrupted[0] ^= 1;
    await writeFile(resolve(bundleRoot, mapEntry.path), corrupted);
    await assert.rejects(measurements.mapCpuProfileWithSourceMaps(profile, bundleRoot, evidence, bundleSha256, { candidateSourceInventory }, "/mobile"), /bundle asset digest does not match the export manifest/);
  } catch (error) { failure = error; throw error; }
  finally {
    await context.finish(failure ? "failed" : "passed", { mapReads: reads }, failure);
    t.diagnostic(`RunContext: ${context.runRoot}`);
  }
});
