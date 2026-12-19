import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runE2E } from "../../../harness/run-context.mjs";
import {
  MATCHED_DEPLOY_MOUNTED_PINS as pins,
  hashComplement,
  prepareMobileSourceSnapshot,
  selectMatchedDeployMountedModes,
  validateMatchedDeployMountedInputs,
} from "./matched-deploy-mounted-inputs.mjs";

function matchedFormalInput(overrides = {}) {
  const repoRoot = "/repo";
  const sourceLabel = "before-10feb";
  const exportRoot = `${repoRoot}/${pins.exportRunRoot}/${sourceLabel}`;
  return {
    argv: ["--reuse-matched-deploy-mounted-formal"],
    repoRoot,
    snapshotMode: "before",
    snapshotDirectory: pins.beforeSourceAdapter,
    snapshotSourceSha256: pins.beforeSourceTreeSha256,
    beforeComplementDirectory: pins.beforeSourceAdapter,
    beforeComplementSha256: pins.beforeComplementSha256,
    reuseExportDirectory: `${exportRoot}/bundle`,
    reuseExportManifest: `${exportRoot}/export-manifest.json`,
    reuseExportManifestSha256: pins.exportManifestSha256.before,
    currentOfficialDistMode: false,
    refreshSmokeMode: false,
    refreshSingleSampleMode: false,
    refreshHomeN30OnlyMode: false,
    refreshSendDiagnosticMode: false,
    refreshBackgroundDiagnosticMode: false,
    refreshAuthCleanupUiGateMode: false,
    refreshSendDiagnostic: null,
    refreshBackgroundDiagnostic: null,
    navigationOnly: false,
    drawerCloseDiagnosticsEnabled: false,
    sampleCount: 30,
    delayValues: [0, 300, 600, 1000],
    defaultSamples: 30,
    defaultDelays: [0, 300, 600, 1000],
    ...overrides,
  };
}

test("matched mode selection keeps the paired smoke and historical formal mode exclusive", () => {
  assert.deepEqual(selectMatchedDeployMountedModes([]), {
    reuseDeployMountedMode: false,
    reuseMatchedDeployMountedFormalMode: false,
    matchedDeployMountedInputMode: false,
  });
  assert.equal(selectMatchedDeployMountedModes(["--reuse-deploy-mounted"]).matchedDeployMountedInputMode, true);
  assert.equal(selectMatchedDeployMountedModes(["--reuse-matched-deploy-mounted-formal"]).matchedDeployMountedInputMode, true);
  assert.throws(
    () => validateMatchedDeployMountedInputs(matchedFormalInput({ argv: ["--reuse-deploy-mounted", "--reuse-matched-deploy-mounted-formal"] })),
    /choose either paired deploy-mounted smoke or formal mode/,
  );
});

test("historical formal mode accepts only its pinned 30 x 4 input contract", () => {
  const selected = validateMatchedDeployMountedInputs(matchedFormalInput());
  assert.equal(selected.reuseDeployMountedMode, false);
  assert.equal(selected.reuseMatchedDeployMountedFormalMode, true);
  assert.equal(selected.matchedDeployMountedInputMode, true);

  for (const overrides of [
    { reuseExportManifestSha256: "0".repeat(64) },
    { snapshotSourceSha256: "0".repeat(64) },
    { sampleCount: 29 },
    { delayValues: [0, 300, 600] },
    { navigationOnly: true },
    { drawerCloseDiagnosticsEnabled: true },
    { currentOfficialDistMode: true },
  ]) {
    assert.throws(() => validateMatchedDeployMountedInputs(matchedFormalInput(overrides)));
  }
});

test("paired zero-delay smoke still requires the smoke selector", () => {
  const input = matchedFormalInput({
    argv: ["--reuse-deploy-mounted"],
    refreshSmokeMode: true,
    refreshSingleSampleMode: true,
    sampleCount: 1,
    delayValues: [0],
  });
  assert.equal(validateMatchedDeployMountedInputs(input).reuseDeployMountedMode, true);

  assert.throws(
    () => validateMatchedDeployMountedInputs({ ...input, refreshSmokeMode: false }),
    /reserved for the paired zero-delay functional smoke/,
  );
});

test("after mode cannot inherit before-complement pins", () => {
  const root = "/repo";
  const exportRoot = `${root}/${pins.exportRunRoot}/comparison-9925461c`;
  const input = matchedFormalInput({
    snapshotMode: "after",
    snapshotDirectory: pins.afterSourceAdapter,
    snapshotSourceSha256: pins.afterSourceDigest,
    beforeComplementDirectory: null,
    beforeComplementSha256: null,
    reuseExportDirectory: `${exportRoot}/bundle`,
    reuseExportManifest: `${exportRoot}/export-manifest.json`,
    reuseExportManifestSha256: pins.exportManifestSha256.after,
  });
  assert.equal(validateMatchedDeployMountedInputs(input).matchedDeployMountedInputMode, true);
  assert.throws(
    () => validateMatchedDeployMountedInputs({ ...input, beforeComplementDirectory: pins.beforeSourceAdapter }),
    /matched after mode cannot accept a before complement/,
  );
});

test("unmatched mode rejects the historical manifest digest selector", () => {
  const input = matchedFormalInput({
    argv: [],
    reuseExportManifestSha256: pins.exportManifestSha256.before,
  });
  assert.throws(
    () => validateMatchedDeployMountedInputs(input),
    /only accepted with a paired deploy-mounted mode/,
  );
});


test("before snapshot excludes private content while retaining its verified complement", async () => {
  await runE2E(import.meta.url, { testId: "matched-before-owned-sanitized-copy", tier: "unit",
    modelPolicy: "Owned source-copy and digest fixture; no model, deployment or private historical inputs." }, async context => {
    const mobile = context.pathInState("fixture/mobile"), shared = context.pathInState("fixture/shared");
    const adapter = context.pathInState("fixture/adapter");
    const put = async (path, value) => { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, value, { mode: 0o600 }); };
    await put(join(mobile, "src/current.ts"), "current");
    await put(join(mobile, "package.json"), "safe package");
    await put(join(mobile, ".env.example"), "public example");
    await put(join(mobile, ".env"), "fixture-secret-one");
    await put(join(mobile, "api-secret.json"), "fixture-secret-two");
    await put(join(mobile, ".npmrc"), "fixture-private-config");
    await put(join(mobile, "private.pem"), "fixture-key");
    await put(join(mobile, "node_modules/pkg/index.js"), "excluded dependency");
    await put(join(shared, "gatewayConnectionBudget.ts"), "current budget");
    await put(join(shared, "safe.ts"), "safe shared");
    const entries = {
      "apps/kcoder-studio/mobile/src/frozen.ts": "frozen mobile source",
      "apps/kcoder-studio/shared/gatewayConnectionBudget.ts": "frozen budget",
    };
    const hashes = {};
    for (const [path, contents] of Object.entries(entries)) {
      await put(join(adapter, path), contents);
      hashes[path] = createHash("sha256").update(contents).digest("hex");
    }
    await put(join(adapter, "sha256.json"), JSON.stringify(hashes));
    const before = await hashComplement(mobile, shared);
    const result = await prepareMobileSourceSnapshot(context, "before", mobile, shared, adapter, null, null, null, null);
    assert.equal(result.complementSha256, before);
    assert.equal(await readFile(join(result.mobileRoot, "src/frozen.ts"), "utf8"), "frozen mobile source");
    await assert.rejects(readFile(join(result.mobileRoot, "src/current.ts")), { code: "ENOENT" });
    assert.equal(await readFile(join(result.mobileRoot, ".env.example"), "utf8"), "public example");
    for (const name of [".env", "api-secret.json", ".npmrc", "private.pem", "node_modules/pkg/index.js"]) {
      await assert.rejects(readFile(join(result.mobileRoot, name)), { code: "ENOENT" });
    }
    assert.equal(result.excludedContentCounts['credential-file'], 2);
    await put(join(mobile, ".env"), "changed fixture secret");
    assert.equal(await hashComplement(mobile, shared), before);
    await put(join(shared, "safe.ts"), "changed safe content");
    assert.notEqual(await hashComplement(mobile, shared), before);
  });
});
