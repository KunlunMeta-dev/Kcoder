import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { archiveMobileWebExport, inspectMobileWebExportSourceIdentity, restoreMobileWebExportArchive } from "./mobile-web-export-archive.mjs";
import { restorePinnedGatewayMobileDeployment } from "./mobile-pinned-gateway-deployment.mjs";

const ENV_NAMES = [
  "KCODER_E2E_MOBILE_SOURCE_ROOT",
  "KCODER_E2E_MOBILE_SOURCE_MANIFEST",
  "KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256",
  "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE",
  "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256",
];
const execFileAsync = promisify(execFile);

test("real pinned caller restores an unchanged legacy source proof under another actual Node locale", async t => {
  const fixture = await createFixture(t, { localeSensitiveSource: true });
  const original = JSON.parse(await readFile(fixture.archive.path));
  const module = new URL("./mobile-pinned-gateway-deployment.mjs", import.meta.url).href;
  const script = `
    const { restorePinnedGatewayMobileDeployment } = await import(${JSON.stringify(module)});
    const { resolve } = await import('node:path');
    const makeContext = ${makeContext.toString()};
    const input = JSON.parse(process.argv[1]);
    const context = makeContext(input.root, input.stateDir, input.artifactsDir);
    const result = await restorePinnedGatewayMobileDeployment(context);
    for (const cleanup of [...context.cleanups].reverse()) await cleanup.callback();
    console.log(JSON.stringify({ locale: new Intl.Collator().resolvedOptions().locale,
      sourceDigest: result.mobileWeb.sourceTreeSha256, archiveSha256: result.mobileWeb.archiveSha256,
      currentDigestOrder: result.sourceIdentity.digestOrder, legacyBundle: !Object.hasOwn(result.mobileWeb, 'digestOrder'),
      postflights: context.artifacts.get('mobile-pinned-deployment-source-postflight.json').unchanged
        && context.artifacts.get('mobile-pinned-deployment-archive-postflight.json').unchanged }));
  `;
  const originalLocale = new Intl.Collator().resolvedOptions().locale;
  const locale = originalLocale.startsWith("sv") ? "en_US.UTF-8" : "sv_SE.UTF-8";
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script,
    JSON.stringify({ root: fixture.context.runRoot, stateDir: fixture.context.stateDir,
      artifactsDir: fixture.context.artifactsDir })], { timeout: 10_000, env: {
    ...process.env, LANG: locale, LC_ALL: locale,
    KCODER_E2E_MOBILE_SOURCE_ROOT: fixture.sourceRoot,
    KCODER_E2E_MOBILE_SOURCE_MANIFEST: fixture.sourceManifestPath,
    KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256: fixture.sourceManifestSha256,
    KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE: fixture.archive.path,
    KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256: fixture.archive.sha256,
  } });
  const result = JSON.parse(stdout);
  assert.notEqual(result.locale, originalLocale);
  assert.equal(result.sourceDigest, original.sourceIdentity.sourceTreeSha256);
  assert.equal(result.archiveSha256, fixture.archive.sha256);
  assert.equal(result.currentDigestOrder, "utf16-code-unit-v1");
  assert.equal(result.legacyBundle, true);
  assert.equal(result.postflights, true);
  assert.equal(sha256(await readFile(fixture.archive.path)), fixture.archive.sha256);
});

test("legacy migration rejects another valid proof path even when its file bytes are identical", async t => {
  const fixture = await createFixture(t);
  const archive = JSON.parse(await readFile(fixture.archive.path));
  const alternate = join(fixture.context.runRoot, "alternate-source-proof.json");
  await writeFile(alternate, await readFile(fixture.sourceManifestPath));
  const selected = await inspectMobileWebExportSourceIdentity({ sourceRoots: archive.sourceIdentity.sourceRoots,
    snapshotManifestPath: alternate, expectedSnapshotManifestSha256: fixture.sourceManifestSha256 });
  await assert.rejects(restoreMobileWebExportArchive(fixture.context, { archivePath: fixture.archive.path,
    expectedArchiveSha256: fixture.archive.sha256, sourceIdentity: selected }), /snapshot proofs differ/);
  assert.equal(fixture.context.temporaryDirectories.length, 0);
});

test("legacy migration never substitutes a forged original source digest with a matching new digest", async t => {
  const fixture = await createFixture(t);
  const value = JSON.parse(await readFile(fixture.archive.path));
  value.sourceIdentity.sourceRoots[0].sha256 = "0".repeat(64);
  const tree = hashJson(value.sourceIdentity.sourceRoots.map(({ name, destination, sha256 }) => ({ name, destination, sha256 })));
  value.sourceIdentity.sourceTreeSha256 = tree;
  const manifest = JSON.parse(Buffer.from(value.originalManifest.base64, "base64"));
  for (const field of ["sourceTreeSha256", "sourceHashBefore", "sourceHashAfter", "buildInputTreeBeforeCopySha256",
    "buildInputTreeAfterCopySha256", "buildInputTreeBeforeTerminalSha256"]) manifest[field] = tree;
  manifest.inputRoots[0].sha256 = "0".repeat(64);
  manifest.inputRootsAfter[0].sha256 = "0".repeat(64);
  const bytes = Buffer.from(JSON.stringify(manifest));
  value.originalManifest = { sha256: sha256(bytes), base64: bytes.toString("base64") };
  value.origin.sourceRootSha256 = tree;
  value.origin.exportManifestSha256 = sha256(bytes);
  const changed = Buffer.from(JSON.stringify(value));
  await writeFile(fixture.archive.path, changed);
  withPins(fixture, t); process.env.KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256 = sha256(changed);
  await assert.rejects(restorePinnedGatewayMobileDeployment(fixture.context), /legacy source digest differs/);
  assert.equal(fixture.context.temporaryDirectories.length, 0);
});

test("legacy migration rejects changed source bytes before creating any restored state", async t => {
  const fixture = await createFixture(t);
  withPins(fixture, t);
  await writeFile(join(fixture.sourceRoot, "src/index.ts"), "export const app = false;\n");
  await assert.rejects(restorePinnedGatewayMobileDeployment(fixture.context), /source snapshot files changed/);
  assert.equal(fixture.context.temporaryDirectories.length, 0);
});

test("restores an explicitly pinned Mobile archive into a production Gateway mount and postflights its inputs", async t => {
  const fixture = await createFixture(t);
  withPins(fixture, t);

  const result = await restorePinnedGatewayMobileDeployment(fixture.context, {
    outputName: "receipt-test-deployment",
  });

  assert.equal(result.mobileWeb.inputKind, "verified-data-archive");
  assert.equal(result.mobileWeb.archivePath, fixture.archive.path);
  assert.equal(result.mobileWeb.archiveSha256, fixture.archive.sha256);
  assert.equal(result.sourceIdentity.snapshotProof.manifestPath, fixture.sourceManifestPath);
  assert.equal(result.sourcePins.sourceManifestSha256, fixture.sourceManifestSha256);
  assert.equal(result.deployment.path, fixture.context.pathInState("receipt-test-deployment"));
  assert.equal(result.deployment.inventoryVerifiedAgainstArchive, true);
  assert.equal(result.deployment.resourceCount, 2);
  assert.equal(result.deployment.physicalFileCount, 3);
  assert.equal(fixture.context.cleanups.length, 2);
  assert.equal(fixture.context.temporaryDirectories.length, 2);

  const deploymentManifest = JSON.parse(await readFile(result.deployment.manifestPath, "utf8"));
  assert.deepEqual(
    deploymentManifest.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    result.mobileWeb.bundleFiles,
  );
  for (const cleanup of [...fixture.context.cleanups].reverse()) await cleanup.callback();
  assert.equal(fixture.context.artifacts.get("mobile-pinned-deployment-archive-postflight.json")?.unchanged, true);
  assert.equal(fixture.context.artifacts.get("mobile-pinned-deployment-source-postflight.json")?.unchanged, true);
  assert.ok(fixture.context.artifacts.has("mobile-pinned-gateway-deployment-provenance.json"));
});

test("requires every explicit source and archive pin before restoring any files", async t => {
  const fixture = await createFixture(t);
  withPins(fixture, t);
  delete process.env.KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256;
  t.after(() => restoreEnvironment(fixture.originalEnvironment));

  await assert.rejects(
    restorePinnedGatewayMobileDeployment(fixture.context),
    /KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256 must be an explicit lowercase SHA-256 pin/,
  );
  assert.equal(fixture.context.temporaryDirectories.length, 0);
  assert.equal(fixture.context.cleanups.length, 0);
});

async function createFixture(t, { localeSensitiveSource = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "mobile-pinned-gateway-deployment-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "frozen-source");
  const mobileRoot = join(sourceRoot, "apps/kcoder-studio/mobile");
  const sharedRoot = join(sourceRoot, "apps/kcoder-studio/shared");
  const artifactsDir = join(root, "artifacts");
  const stateDir = join(root, "state");
  await Promise.all([
    mkdir(join(mobileRoot, "src"), { recursive: true }),
    mkdir(join(mobileRoot, "scripts"), { recursive: true }),
    mkdir(sharedRoot, { recursive: true }),
    mkdir(join(stateDir, "mobile-web-export", "assets"), { recursive: true }),
    mkdir(artifactsDir, { recursive: true }),
  ]);
  const sourceFiles = [
    ["apps/kcoder-studio/mobile/scripts/build.mjs", "export const build = true;\n"],
    ["apps/kcoder-studio/mobile/src/index.ts", "export const app = true;\n"],
    ["apps/kcoder-studio/shared/contracts.ts", "export type Contract = string;\n"],
  ];
  if (localeSensitiveSource) sourceFiles.push(
    ["apps/kcoder-studio/mobile/src/ä.ts", "export const accent = true;\n"],
    ["apps/kcoder-studio/mobile/src/z.ts", "export const tail = true;\n"],
  );
  for (const [path, body] of sourceFiles) {
    const fullPath = join(sourceRoot, path);
    await writeFile(fullPath, body);
  }
  const sourceManifestPath = join(root, "mobile-source-manifest.json");
  const sourceManifest = {
    kind: "owned-readonly-p1-mobile-and-shared-input",
    sourceRoot,
    mobileRoot,
    sharedRoot,
    head: "a".repeat(40),
    files: sourceFiles.map(([path, body]) => ({
      path,
      bytes: Buffer.byteLength(body),
      sha256: sha256(Buffer.from(body)),
    })).sort(comparePath),
  };
  const sourceManifestBytes = Buffer.from(JSON.stringify(sourceManifest));
  await writeFile(sourceManifestPath, sourceManifestBytes);
  const sourceManifestSha256 = sha256(sourceManifestBytes);
  const sourceRoots = [
    { name: "mobile", path: mobileRoot, destination: "apps/kcoder-studio/mobile" },
    { name: "studio-shared", path: sharedRoot, destination: "apps/kcoder-studio/shared" },
  ];
  const sourceIdentity = await inspectMobileWebExportSourceIdentity({
    digestOrder: null,
    sourceRoots,
    snapshotManifestPath: sourceManifestPath,
    expectedSnapshotManifestSha256: sourceManifestSha256,
  });

  const bundleRoot = join(stateDir, "mobile-web-export");
  await writeFile(join(bundleRoot, "index.html"), '<script src="/__kcoder_mobile_mount_v1__/app.js"></script>');
  await writeFile(join(bundleRoot, "assets/chunk.js"), "window.fixture = true;");
  const bundleFiles = await Promise.all([resource(bundleRoot, "index.html"), resource(bundleRoot, "assets/chunk.js")]);
  bundleFiles.sort(comparePath);
  const bundleSha256 = hashJson(bundleFiles);
  const bundleManifestPath = join(artifactsDir, "mobile-web-export-manifest.json");
  const manifest = {
    schemaVersion: 2,
    status: "complete",
    failurePhase: null,
    inputRoots: sourceIdentity.sourceRoots,
    inputRootsAfter: sourceIdentity.sourceRoots,
    sourceHashExclusions: [".env and credential files", ".expo", ".git", "dist", "node_modules"],
    sourceTreeSha256: sourceIdentity.sourceTreeSha256,
    sourceHashBefore: sourceIdentity.sourceTreeSha256,
    sourceHashAfter: sourceIdentity.sourceTreeSha256,
    ownedOutputRelativePath: "state/mobile-web-export",
    buildInputTreeBeforeCopySha256: sourceIdentity.sourceTreeSha256,
    buildInputTreeAfterCopySha256: sourceIdentity.sourceTreeSha256,
    buildInputTreeBeforeTerminalSha256: sourceIdentity.sourceTreeSha256,
    buildInputTreeBeforeTerminalExcludingGeneratedSha256: sourceIdentity.sourceTreeSha256,
    buildInputTreeAfterTerminalSha256: "c".repeat(64),
    buildInputTreeAfterExportSha256: "c".repeat(64),
    sourceUnchanged: true,
    snapshotCopyMatchesSource: true,
    terminalHookChangesOnlyGeneratedHtml: true,
    snapshotUnchangedDuringExport: true,
    dependencyProvenance: {
      sourceRoot: "/fixture/dependencies",
      sourceTreeSha256Before: "d".repeat(64),
      sourceTreeSha256After: "d".repeat(64),
      sourceUnchanged: true,
      copiedTreeSha256: "e".repeat(64),
      copiedFileCount: 1,
      copiedSymlinks: false,
    },
    exportStartedAtUtc: "2026-10-10T00:00:00.000Z",
    exportCompletedAtUtc: "2026-10-10T00:00:01.000Z",
    exporterPid: 1234,
    deployMount: true,
    bundleSha256,
    bundleFileCount: bundleFiles.length,
    indexHtmlSha256: bundleFiles.find(file => file.path === "index.html").sha256,
    bundleFiles,
    overallDeadline: { outcome: "completed" },
    verificationFailures: [],
    error: null,
  };
  await writeFile(bundleManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const context = makeContext(root, stateDir, artifactsDir);
  const exportResult = {
    path: bundleRoot,
    sourceTreeSha256: sourceIdentity.sourceTreeSha256,
    buildInputTreeSha256: sourceIdentity.sourceTreeSha256,
    dependencySourceTreeSha256: "d".repeat(64),
    dependencyOwnedTreeSha256: "e".repeat(64),
    bundleSha256,
    bundleFileCount: bundleFiles.length,
    bundleFiles,
    bundleManifestPath,
  };
  const archive = await archiveMobileWebExport(context, { exportResult, sourceIdentity });
  return {
    context,
    archive,
    sourceRoot: mobileRoot,
    sourceManifestPath,
    sourceManifestSha256,
    originalEnvironment: Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]])),
  };
}

function makeContext(runRoot, stateDir, artifactsDir) {
  const cleanups = [];
  const temporaryDirectories = [];
  const artifacts = new Map();
  return {
    runRoot,
    stateDir,
    artifactsDir,
    cleanups,
    temporaryDirectories,
    artifacts,
    pathInState(...parts) { return resolve(stateDir, ...parts); },
    pathInArtifacts(...parts) { return resolve(artifactsDir, ...parts); },
    registerTemporaryDirectory(label, path) { temporaryDirectories.push({ label, path: resolve(path) }); },
    addCleanup(label, callback) { cleanups.push({ label, callback }); },
    async writeArtifactJson(name, value) { artifacts.set(name, value); },
    async writeArtifactJsonInternal(name, value) { artifacts.set(name, value); },
    redactText(value) { return String(value); },
  };
}

function withPins(fixture, t) {
  fixture.originalEnvironment = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
  process.env.KCODER_E2E_MOBILE_SOURCE_ROOT = fixture.sourceRoot;
  process.env.KCODER_E2E_MOBILE_SOURCE_MANIFEST = fixture.sourceManifestPath;
  process.env.KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256 = fixture.sourceManifestSha256;
  process.env.KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE = fixture.archive.path;
  process.env.KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256 = fixture.archive.sha256;
  t.after(() => restoreEnvironment(fixture.originalEnvironment));
}

function restoreEnvironment(environment) {
  for (const name of ENV_NAMES) {
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  }
}

async function resource(root, path) {
  const bytes = await readFile(join(root, path));
  return { path, size: bytes.length, sha256: sha256(bytes) };
}

function hashJson(value) {
  return sha256(Buffer.from(JSON.stringify(value)));
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function comparePath(left, right) {
  return left.path.localeCompare(right.path);
}
