import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createHashing } from "./hashing.mjs";
import { createHttpClient, nodeTransport } from "./http-client.mjs";
import { RUNTIME_MANIFEST_NAME, createRuntimeInstaller } from "./runtime-installer.mjs";
import { loopbackRedirectPolicy, sha256, startFakeDownloadSource } from "./test-support/fake-download-source.mjs";

const BUILD = "b1";
const BINARY = "llama-b1/llama-server";
const supportsSymlinks = process.platform !== "win32";
const hashing = createHashing();

/** Writes a runtime tree plus `.kcoder-runtime.json` like the Rust subcommand does. */
async function writeRuntimeTree(target) {
  await mkdir(join(target, "llama-b1"), { recursive: true });
  const server = randomBytes(4096);
  const library = randomBytes(8192);
  await writeFile(join(target, "llama-b1", "llama-server"), server);
  await chmod(join(target, "llama-b1", "llama-server"), 0o755);
  await writeFile(join(target, "llama-b1", "libggml.so.1.0"), library);
  const files = [
    { path: "llama-b1", kind: "dir" },
    { path: "llama-b1/llama-server", kind: "file", size: server.length, sha256: sha256(server), executable: true },
    { path: "llama-b1/libggml.so.1.0", kind: "file", size: library.length, sha256: sha256(library) },
  ];
  if (supportsSymlinks) {
    await symlink("libggml.so.1.0", join(target, "llama-b1", "libggml.so.1"));
    files.push({ path: "llama-b1/libggml.so.1", kind: "symlink", target: "libggml.so.1.0" });
  }
  const manifest = Buffer.from(JSON.stringify({ version: 1, files }));
  await writeFile(join(target, RUNTIME_MANIFEST_NAME), manifest);
  return {
    manifestSha256: createHash("sha256").update(manifest).digest("hex"),
    bytes: server.length + library.length + manifest.length,
    files: files.length,
  };
}

function createFakeSpawn(behavior) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    const call = { command, args, options, killedWith: null };
    calls.push(call);
    const finish = (code, signal = null) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = code;
      child.signalCode = signal;
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", code, signal));
    };
    child.kill = (signal = "SIGTERM") => {
      call.killedWith ??= signal;
      finish(null, signal);
      return true;
    };
    setImmediate(() => {
      Promise.resolve(behavior({ args, child, finish })).catch((error) => {
        child.stderr.write(String(error));
        finish(1);
      });
    });
    return child;
  };
  return { spawn, calls };
}

const installSuccess = async ({ args, child, finish }) => {
  const target = args[args.indexOf("--target") + 1];
  const tree = await writeRuntimeTree(target);
  child.stdout.write(`${JSON.stringify({ version: 1, status: "installed", target, ...tree })}\n`);
  finish(0);
};

async function setup(t, { behavior = installSuccess, statfs, extra = {} } = {}) {
  const fake = await startFakeDownloadSource();
  const root = await mkdtemp(join(tmpdir(), "kcoder-runtime-"));
  const runtimesDir = join(root, "runtimes");
  const downloadsDir = join(root, "downloads");
  const updates = [];
  const fakeSpawn = createFakeSpawn(behavior);
  const installer = createRuntimeInstaller({
    http: createHttpClient({ transport: nodeTransport({ allowHttpLoopbackForTests: true }) }),
    hashing,
    statfs: statfs ?? (async () => ({ bavail: 1e9, bsize: 4096 })),
    spawn: fakeSpawn.spawn,
    kcoderBin: "/opt/kcoder/bin/kcoder",
    runtimesDir,
    downloadsDir,
    onUpdate: (update) => updates.push(update),
    sourceOptions: {
      githubBase: fake.githubBase,
      githubAllowRedirect: loopbackRedirectPolicy,
      mirrorAllowRedirect: loopbackRedirectPolicy,
      normalizeMirror: (value) => value.replace(/\/+$/, ""),
    },
    tuning: { retryDelaysMs: [0], updateIntervalMs: 0, requestTimeoutMs: 5_000, idleTimeoutMs: 5_000, killGraceMs: 50 },
    ...extra,
  });
  t.after(async () => {
    await fake.close();
    await rm(root, { recursive: true, force: true });
  });
  return { fake, root, runtimesDir, downloadsDir, updates, installer, calls: fakeSpawn.calls };
}

function asset(content, name = "llama-b1-bin-ubuntu-x64.tar.gz", format = "tar.gz") {
  return { name, size: content.length, sha256: sha256(content), format };
}

function option(assets) {
  return { platform: "linux", arch: "x64", backend: "cpu", label: "CPU", binary: BINARY, assets };
}

test("tries mirrors in order, falls back to GitHub after wrong bytes, and invokes the Rust installer exactly", async (t) => {
  const { fake, runtimesDir, downloadsDir, updates, installer, calls } = await setup(t);
  const archive = randomBytes(96 * 1024);
  const spec = asset(archive);
  fake.addMirrorAsset({ mirror: "bad", build: BUILD, asset: spec.name, content: randomBytes(archive.length) });
  fake.addReleaseAsset({ build: BUILD, asset: spec.name, content: archive });
  const result = await installer.install({
    option: option([spec]),
    build: BUILD,
    mirrors: [fake.mirrorBase("bad"), fake.mirrorBase("missing")],
  });
  assert.deepEqual(
    fake.requests.filter((request) => ["mirror", "gh-release"].includes(request.kind)).map((request) => [request.kind, request.mirror ?? null]),
    [["mirror", "bad"], ["mirror", "missing"], ["gh-release", null]],
  );
  const target = join(runtimesDir, "b1-cpu");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/opt/kcoder/bin/kcoder");
  assert.deepEqual(calls[0].args, [
    "local-runtime", "install", "--target", target,
    "--archive", join(downloadsDir, `${spec.name}.part`), "--sha256", spec.sha256, "--format", "tar.gz",
    "--binary", BINARY,
  ]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(result.backend, "cpu");
  assert.equal(result.build, BUILD);
  assert.equal(result.directory, target);
  assert.equal(result.binaryPath, join(target, "llama-b1", "llama-server"));
  assert.match(result.manifestSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await readdir(downloadsDir), []);
  const phases = new Set(updates.map((update) => update.phase));
  for (const phase of ["downloading", "verifying", "extracting"]) assert.ok(phases.has(phase), phase);
  assert.ok(updates.some((update) => update.source === new URL(fake.origin).host));
  assert.ok(updates.every((update) => update.error === null));
});

test("passes every asset to the Rust installer in manifest order", async (t) => {
  const { fake, downloadsDir, installer, calls } = await setup(t);
  const main = randomBytes(40 * 1024);
  const cudart = randomBytes(20 * 1024);
  const assets = [asset(main, "llama-b1-bin-win-cuda-12.4-x64.zip", "zip"), asset(cudart, "cudart-llama-bin-win-cuda-12.4-x64.zip", "zip")];
  fake.addReleaseAsset({ build: BUILD, asset: assets[0].name, content: main });
  fake.addReleaseAsset({ build: BUILD, asset: assets[1].name, content: cudart });
  await installer.install({ option: { ...option(assets), backend: "cuda-12.4" }, build: BUILD, mirrors: [] });
  const args = calls[0].args;
  assert.deepEqual(args.slice(4, 16), [
    "--archive", join(downloadsDir, `${assets[0].name}.part`), "--sha256", assets[0].sha256, "--format", "zip",
    "--archive", join(downloadsDir, `${assets[1].name}.part`), "--sha256", assets[1].sha256, "--format", "zip",
  ]);
});

test("maps the Rust failure JSON to LOCAL_MODEL_RUNTIME_INSTALL_FAILED and keeps verified archives", async (t) => {
  const { fake, downloadsDir, updates, installer } = await setup(t, {
    behavior: ({ child, finish }) => {
      child.stderr.write(`${JSON.stringify({ version: 1, error: { code: "LOCAL_RUNTIME_ARCHIVE_UNSAFE", message: "entry escapes" } })}\n`);
      finish(2);
    },
  });
  const archive = randomBytes(16 * 1024);
  const spec = asset(archive);
  fake.addReleaseAsset({ build: BUILD, asset: spec.name, content: archive });
  await assert.rejects(installer.install({ option: option([spec]), build: BUILD }), (error) => {
    assert.equal(error.code, "LOCAL_MODEL_RUNTIME_INSTALL_FAILED");
    assert.equal(error.detail, "LOCAL_RUNTIME_ARCHIVE_UNSAFE");
    return true;
  });
  assert.equal(updates.at(-1).error.code, "LOCAL_MODEL_RUNTIME_INSTALL_FAILED");
  assert.equal((await stat(join(downloadsDir, `${spec.name}.part`))).size, archive.length);
});

test("rejects success output that is not exactly one installed JSON line", async (t) => {
  const { fake, installer } = await setup(t, {
    behavior: ({ child, finish }) => {
      child.stdout.write("progress line\n{\"version\":1}\n");
      finish(0);
    },
  });
  const archive = randomBytes(1024);
  fake.addReleaseAsset({ build: BUILD, asset: asset(archive).name, content: archive });
  await assert.rejects(installer.install({ option: option([asset(archive)]), build: BUILD }), /invalid-output/);
});

test("cancel kills only the owned installer child and deletes this install's archives", async (t) => {
  const { fake, downloadsDir, updates, installer, calls } = await setup(t, { behavior: () => new Promise(() => {}) });
  const archive = randomBytes(8 * 1024);
  const spec = asset(archive);
  fake.addReleaseAsset({ build: BUILD, asset: spec.name, content: archive });
  await writeFile(join(downloadsDir, "unrelated.part"), "keep").catch(async () => {
    await mkdir(downloadsDir, { recursive: true });
    await writeFile(join(downloadsDir, "unrelated.part"), "keep");
  });
  const pending = installer.install({ option: option([spec]), build: BUILD });
  const deadline = Date.now() + 10_000;
  while (!updates.some((update) => update.phase === "extracting") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  while (calls.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  await installer.cancel("cpu");
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls[0].killedWith, "SIGTERM");
  assert.deepEqual(await readdir(downloadsDir), ["unrelated.part"]);
  assert.equal(installer.isInstalling("cpu"), false);
});

test("an existing target directory is never replaced or deleted", async (t) => {
  const { fake, runtimesDir, installer } = await setup(t);
  const stale = join(runtimesDir, "b1-cpu");
  await mkdir(stale, { recursive: true });
  await writeFile(join(stale, "marker"), "stale");
  const archive = randomBytes(1024);
  fake.addReleaseAsset({ build: BUILD, asset: asset(archive).name, content: archive });
  await assert.rejects(installer.install({ option: option([asset(archive)]), build: BUILD }), /target-exists/);
  assert.deepEqual(await readdir(stale), ["marker"]);
  assert.equal(fake.requests.length, 0);
});

test("refuses to install without three times the archive size free", async (t) => {
  const { fake, installer } = await setup(t, { statfs: async () => ({ bavail: 1, bsize: 1024 }) });
  const archive = randomBytes(4096);
  fake.addReleaseAsset({ build: BUILD, asset: asset(archive).name, content: archive });
  await assert.rejects(installer.install({ option: option([asset(archive)]), build: BUILD }), /LOCAL_MODEL_DISK_SPACE/);
  assert.equal(fake.requests.length, 0);
});

test("verify accepts an intact runtime and rejects every deviation from the manifest", async (t) => {
  const { runtimesDir, installer } = await setup(t);
  const directory = join(runtimesDir, "b1-cpu");
  const fresh = async () => {
    await rm(directory, { recursive: true, force: true });
    return writeRuntimeTree(directory);
  };
  let tree = await fresh();
  assert.deepEqual(await installer.verify({ directory, manifestSha256: tree.manifestSha256, binary: BINARY }), {
    binaryPath: join(directory, "llama-b1", "llama-server"),
  });
  const expectCorrupt = async (pattern, manifestSha256 = tree.manifestSha256) => {
    await assert.rejects(installer.verify({ directory, manifestSha256, binary: BINARY }), (error) => {
      assert.equal(error.code, "LOCAL_MODEL_RUNTIME_CORRUPT");
      assert.match(error.detail, pattern);
      return true;
    });
  };

  const library = join(directory, "llama-b1", "libggml.so.1.0");
  const original = randomBytes(8192);
  await writeFile(library, original); // same size, different bytes
  await expectCorrupt(/libggml\.so\.1\.0: sha256/);

  tree = await fresh();
  await writeFile(join(directory, "llama-b1", "extra.so"), "x");
  await expectCorrupt(/extra\.so: unexpected entry/);

  tree = await fresh();
  await unlink(library);
  await expectCorrupt(/libggml\.so\.1\.0: missing|libggml\.so\.1: /);

  tree = await fresh();
  await writeFile(library, randomBytes(10));
  await expectCorrupt(/libggml\.so\.1\.0: size/);

  if (supportsSymlinks) {
    tree = await fresh();
    await unlink(join(directory, "llama-b1", "libggml.so.1"));
    await symlink("llama-server", join(directory, "llama-b1", "libggml.so.1"));
    await expectCorrupt(/libggml\.so\.1: symlink target/);
  }

  tree = await fresh();
  await expectCorrupt(/\.kcoder-runtime\.json: digest/, "0".repeat(64));

  await rm(directory, { recursive: true, force: true });
  await assert.rejects(installer.verify({ directory, manifestSha256: tree.manifestSha256, binary: BINARY }), /LOCAL_MODEL_RUNTIME_MISSING/);
});

test("remove deletes only owner-classified runtime directories", async (t) => {
  const { root, runtimesDir, installer } = await setup(t);
  const outside = join(root, "b1-cpu");
  await mkdir(outside, { recursive: true });
  await assert.rejects(installer.remove({ directory: outside }), /LOCAL_MODEL_PATH_UNSAFE/);
  await mkdir(join(runtimesDir, "other"), { recursive: true });
  await assert.rejects(installer.remove({ directory: join(runtimesDir, "other") }), /LOCAL_MODEL_PATH_UNSAFE/);
  await assert.rejects(installer.remove({ directory: join(runtimesDir, "b1-cpu", "..", "..", "b1-cpu") }), /LOCAL_MODEL_PATH_UNSAFE/);
  if (supportsSymlinks) {
    await symlink(outside, join(runtimesDir, "b2-cpu"));
    await assert.rejects(installer.remove({ directory: join(runtimesDir, "b2-cpu") }), /LOCAL_MODEL_PATH_UNSAFE/);
    assert.ok((await stat(outside)).isDirectory());
  }
  const owned = join(runtimesDir, "b1-cpu");
  await writeRuntimeTree(owned);
  await installer.remove({ directory: owned });
  await assert.rejects(stat(owned), { code: "ENOENT" });
  assert.ok((await stat(outside)).isDirectory());
});
