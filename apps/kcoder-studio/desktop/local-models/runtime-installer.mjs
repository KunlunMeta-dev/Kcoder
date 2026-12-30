// llama.cpp runtime install, launch-boundary verification and removal (design §6.2, §6.5, §7.2–7.3).
//
// install: sha256-pinned archives are downloaded to `<downloadsDir>/<asset>.part`
// (Range resume, streaming hash; sources = configured mirrors in order, then the
// GitHub release base). The internal Rust subcommand `kcoder local-runtime install`
// re-verifies, extracts into private staging, writes `.kcoder-runtime.json` and
// publishes `<runtimesDir>/<build>-<backend>` with a no-replace rename. Archives are
// deleted after success and on cancel; after other failures verified archives are kept
// so a retry does not download them again.
// verify (LAUNCH BOUNDARY, Q15): the manifest digest must equal the registry value,
// and every entry is lstat-walked and compared (no extra/missing entries, kinds,
// symlink targets, sizes, sha256 in workers). Never call it from request/poll paths.
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import nodePath from "node:path";
import {
  GIB,
  MIB,
  SHA256_RE,
  abortError,
  availableBytes,
  createRateMeter,
  delay,
  errorPayload,
  isPositiveSafeInteger,
  localModelError,
  lstatOrNull,
  openNoFollow,
  safeRelativeComponents,
  toLocalModelError,
  unlinkIfExists,
} from "./download-common.mjs";
import { runtimeAssetSources } from "./download-sources.mjs";
import { TransferError, transferErrorToLocal, transferRange } from "./range-transfer.mjs";

export const RUNTIME_MANIFEST_NAME = ".kcoder-runtime.json";
export const RUNTIME_DIRECTORY_RE = /^b\d+-[a-z0-9.-]+$/;
const BACKEND_RE = /^[a-z0-9.-]{1,40}$/;
const BUILD_RE = /^b\d{1,8}$/;
const ASSET_RE = /^[A-Za-z0-9._-]{1,200}$/;
const RUNTIME_COMPONENT_RE = /^[A-Za-z0-9._+@-]{1,255}$/;
const RUST_ERROR_RE = /^LOCAL_RUNTIME_[A-Z0-9_]{1,64}$/;
const FORMATS = new Set(["zip", "tar.gz"]);

const DEFAULT_TUNING = Object.freeze({
  installTimeoutMs: 10 * 60_000,
  killGraceMs: 5_000,
  maxOutputBytes: 64 * 1024,
  verifyConcurrency: 4,
  maxConsecutiveErrors: 3,
  retryDelaysMs: [1_000, 2_000, 4_000],
  requestTimeoutMs: 30_000,
  idleTimeoutMs: 60_000,
  updateIntervalMs: 250,
  maxManifestBytes: 4 * MIB,
  maxEntries: 20_000,
  maxDepth: 32,
  maxTotalBytes: 16 * GIB,
  spaceMultiplier: 3,
});

function invalid(detail) {
  return localModelError("LOCAL_MODEL_INVALID_REQUEST", detail);
}

function corrupt(relativePath, reason) {
  return localModelError("LOCAL_MODEL_RUNTIME_CORRUPT", `${relativePath}: ${reason}`, { action: "reinstall-runtime" });
}

function installFailed(detail) {
  return localModelError("LOCAL_MODEL_RUNTIME_INSTALL_FAILED", detail, { action: "reinstall-runtime" });
}

function runtimeComponents(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  const parts = value.split("/");
  if (parts.length > 64) return null;
  return parts.every((part) => RUNTIME_COMPONENT_RE.test(part) && part !== "." && part !== "..") ? parts : null;
}

function validateOption(option) {
  if (!option || typeof option !== "object") throw invalid("option");
  const { backend, binary, assets } = option;
  if (typeof backend !== "string" || !BACKEND_RE.test(backend)) throw invalid("backend");
  if (!safeRelativeComponents(binary)) throw invalid("binary");
  if (!Array.isArray(assets) || assets.length < 1 || assets.length > 4) throw invalid("assets");
  const names = new Set();
  const validated = assets.map((asset) => {
    if (!asset || typeof asset !== "object") throw invalid("asset");
    if (typeof asset.name !== "string" || !ASSET_RE.test(asset.name) || asset.name.startsWith(".")) throw invalid("asset name");
    if (names.has(asset.name)) throw invalid("duplicate asset");
    names.add(asset.name);
    if (!isPositiveSafeInteger(asset.size)) throw invalid("asset size");
    if (typeof asset.sha256 !== "string" || !SHA256_RE.test(asset.sha256)) throw invalid("asset sha256");
    if (!FORMATS.has(asset.format)) throw invalid("asset format");
    return { name: asset.name, size: asset.size, sha256: asset.sha256, format: asset.format };
  });
  return { backend, binary, assets: validated };
}

/** Parses and validates `.kcoder-runtime.json`; returns Map<relativePath, entry>. */
export function parseRuntimeManifest(buffer, { maxEntries = DEFAULT_TUNING.maxEntries, maxTotalBytes = DEFAULT_TUNING.maxTotalBytes } = {}) {
  let document;
  try {
    document = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw corrupt(RUNTIME_MANIFEST_NAME, "json");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) throw corrupt(RUNTIME_MANIFEST_NAME, "shape");
  if (Object.keys(document).some((key) => key !== "version" && key !== "files")) throw corrupt(RUNTIME_MANIFEST_NAME, "keys");
  if (document.version !== 1 || !Array.isArray(document.files) || document.files.length > maxEntries) {
    throw corrupt(RUNTIME_MANIFEST_NAME, "version");
  }
  const entries = new Map();
  let totalBytes = 0;
  for (const raw of document.files) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw corrupt(RUNTIME_MANIFEST_NAME, "entry");
    const allowed = { file: ["path", "kind", "size", "sha256", "executable"], dir: ["path", "kind"], symlink: ["path", "kind", "target"] }[raw.kind];
    if (!allowed || Object.keys(raw).some((key) => !allowed.includes(key))) throw corrupt(RUNTIME_MANIFEST_NAME, "entry keys");
    const parts = runtimeComponents(raw.path);
    if (!parts || raw.path === RUNTIME_MANIFEST_NAME) throw corrupt(RUNTIME_MANIFEST_NAME, "entry path");
    if (entries.has(raw.path)) throw corrupt(raw.path, "duplicate");
    const entry = { path: raw.path, kind: raw.kind };
    if (raw.kind === "file") {
      if (!Number.isSafeInteger(raw.size) || raw.size < 0) throw corrupt(raw.path, "manifest size");
      if (typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256)) throw corrupt(raw.path, "manifest sha256");
      if (raw.executable !== undefined && typeof raw.executable !== "boolean") throw corrupt(raw.path, "manifest executable");
      entry.size = raw.size;
      entry.sha256 = raw.sha256;
      entry.executable = raw.executable === true;
      totalBytes += raw.size;
    } else if (raw.kind === "symlink") {
      const target = raw.target;
      if (typeof target !== "string" || target.length === 0 || target.length > 1024 || target.startsWith("/") || /[\\:\0]/.test(target)) {
        throw corrupt(raw.path, "manifest target");
      }
      const resolved = nodePath.posix.normalize(nodePath.posix.join(nodePath.posix.dirname(raw.path), target));
      if (resolved === ".." || resolved.startsWith("../") || resolved === ".") throw corrupt(raw.path, "target escapes");
      entry.target = target;
    }
    entries.set(raw.path, entry);
  }
  if (totalBytes > maxTotalBytes) throw corrupt(RUNTIME_MANIFEST_NAME, "total size");
  for (const entry of entries.values()) {
    const parent = nodePath.posix.dirname(entry.path);
    if (parent !== "." && entries.get(parent)?.kind !== "dir") throw corrupt(entry.path, "parent not listed");
  }
  return { entries, totalBytes };
}

async function mapWithConcurrency(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index];
      index += 1;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

export function createRuntimeInstaller({
  http,
  hashing,
  statfs = nodeFs.statfs,
  fs = nodeFs,
  spawn = nodeSpawn,
  kcoderBin,
  runtimesDir,
  downloadsDir,
  platform = process.platform,
  onUpdate = () => {},
  now = Date.now,
  timers = globalThis,
  sourceOptions = {},
  tuning = {},
} = {}) {
  if (!http?.fetchFollowing || !hashing?.hashFile || !hashing?.createIncrementalHasher) {
    throw new TypeError("createRuntimeInstaller requires http and hashing");
  }
  const pathApi = platform === "win32" ? nodePath.win32 : nodePath.posix;
  if (typeof runtimesDir !== "string" || !pathApi.isAbsolute(runtimesDir)) throw new TypeError("runtimesDir must be absolute");
  if (typeof downloadsDir !== "string" || !pathApi.isAbsolute(downloadsDir)) throw new TypeError("downloadsDir must be absolute");
  const config = { ...DEFAULT_TUNING, ...tuning };
  const runtimesRoot = pathApi.resolve(runtimesDir);
  const downloadsRoot = pathApi.resolve(downloadsDir);
  const active = new Map();
  const samePath = (a, b) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

  function runtimeDirectoryOf(directory) {
    if (typeof directory !== "string" || !pathApi.isAbsolute(directory)) throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "runtime directory");
    const resolved = pathApi.resolve(directory);
    if (!samePath(pathApi.dirname(resolved), runtimesRoot) || !RUNTIME_DIRECTORY_RE.test(pathApi.basename(resolved))) {
      throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "runtime directory");
    }
    return resolved;
  }

  async function ensurePrivateDirectory(directory) {
    await fs.mkdir(directory, { recursive: true });
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw localModelError("LOCAL_MODEL_PATH_UNSAFE", pathApi.basename(directory));
  }

  // ---- updates -------------------------------------------------------------

  function emit(context, force = false) {
    const elapsed = now() - context.lastEmitAt;
    if (!force && elapsed < config.updateIntervalMs) return;
    context.lastEmitAt = now();
    try {
      onUpdate({
        backend: context.backend,
        phase: context.phase,
        receivedBytes: context.completedBytes + context.currentBytes,
        totalBytes: context.totalBytes,
        bytesPerSecond: context.phase === "downloading" ? context.meter.rate() : null,
        source: context.source,
        error: errorPayload(context.error),
      });
    } catch {
      // Listener failures must not break the install.
    }
  }

  // ---- archive download ----------------------------------------------------

  async function transferFromSource(context, asset, source, partPath, signal) {
    const { handle, size: partSize } = await openNoFollow(fs, partPath, { write: true, create: true });
    let hasher = null;
    const state = { offset: partSize > asset.size ? 0 : partSize };
    try {
      if (partSize !== state.offset) await handle.truncate(state.offset);
      context.currentBytes = state.offset;
      hasher = hashing.createIncrementalHasher({ signal, prefix: state.offset > 0 ? { path: partPath, bytes: state.offset } : null });
      await hasher.ready;
      let consecutiveErrors = 0;
      while (state.offset < asset.size) {
        const before = state.offset;
        try {
          await transferRange({
            http,
            url: source.url,
            allowRedirect: source.allowRedirect,
            handle,
            hasher,
            state,
            size: asset.size,
            signal,
            timeoutMs: config.requestTimeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            onChunk: async () => {
              context.currentBytes = state.offset;
              context.meter.record(context.completedBytes + state.offset);
              emit(context);
            },
          });
        } catch (error) {
          if (signal.aborted) throw abortError();
          if (!(error instanceof TransferError) || error.kind === "fatal") throw transferErrorToLocal(error);
          if (error.kind !== "retryable") return { ok: false, error: transferErrorToLocal(error) };
          consecutiveErrors = state.offset > before ? 1 : consecutiveErrors + 1;
          if (consecutiveErrors >= config.maxConsecutiveErrors) return { ok: false, error: transferErrorToLocal(error) };
          const delays = config.retryDelaysMs;
          await delay(delays[Math.min(consecutiveErrors - 1, delays.length - 1)] ?? 0, signal, timers);
        }
      }
      await handle.sync();
      context.phase = "verifying";
      emit(context, true);
      const digest = await hasher.digest();
      if (digest !== asset.sha256) {
        await handle.close().catch(() => {});
        await unlinkIfExists(fs, partPath);
        context.currentBytes = 0;
        return { ok: false, error: localModelError("LOCAL_MODEL_CHECKSUM_MISMATCH", `${asset.name}@${source.host}`) };
      }
      return { ok: true };
    } finally {
      hasher?.abort();
      await handle.close().catch(() => {});
    }
  }

  async function downloadAsset(context, build, mirrors, asset, signal) {
    const partPath = pathApi.join(downloadsRoot, `${asset.name}.part`);
    const sources = runtimeAssetSources({ mirrors, build, asset: asset.name, ...sourceOptions });
    let lastError = null;
    let sawMismatch = false;
    for (const source of sources) {
      context.source = source.host;
      context.phase = "downloading";
      emit(context, true);
      const outcome = await transferFromSource(context, asset, source, partPath, signal);
      if (outcome.ok) return partPath;
      lastError = outcome.error;
      if (outcome.error.code === "LOCAL_MODEL_CHECKSUM_MISMATCH") sawMismatch = true;
    }
    if (sawMismatch) throw localModelError("LOCAL_MODEL_CHECKSUM_MISMATCH", asset.name, { action: "retry" });
    throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", lastError?.detail ?? asset.name, { action: "retry" });
  }

  // ---- Rust subcommand -----------------------------------------------------

  function runInstallCommand(entry, args) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(kcoderBin, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        resolve({ spawnError: error });
        return;
      }
      entry.child = child;
      const output = { stdout: [], stderr: [], stdoutBytes: 0, stderrBytes: 0 };
      const collect = (stream, key) => {
        stream?.on("data", (chunk) => {
          const sizeKey = `${key}Bytes`;
          const room = config.maxOutputBytes - output[sizeKey];
          if (room <= 0) return;
          const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
          output[key].push(Buffer.from(piece));
          output[sizeKey] += piece.length;
        });
      };
      collect(child.stdout, "stdout");
      collect(child.stderr, "stderr");
      let settled = false;
      let timedOut = false;
      let graceTimer = null;
      const kill = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill();
        } catch {
          // already exited
        }
        graceTimer = timers.setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // already exited
            }
          }
        }, config.killGraceMs);
        graceTimer?.unref?.();
      };
      entry.kill = kill;
      const timeout = timers.setTimeout(() => {
        timedOut = true;
        kill();
      }, config.installTimeoutMs);
      timeout?.unref?.();
      const finish = (result) => {
        if (settled) return;
        settled = true;
        timers.clearTimeout(timeout);
        if (graceTimer) timers.clearTimeout(graceTimer);
        entry.child = null;
        entry.kill = null;
        resolve({
          ...result,
          timedOut,
          stdout: Buffer.concat(output.stdout).toString("utf8"),
          stderr: Buffer.concat(output.stderr).toString("utf8"),
        });
      };
      child.on("error", (error) => finish({ spawnError: error }));
      child.on("close", (code, signal) => finish({ code, signal }));
      if (entry.cancelled) kill();
    });
  }

  function parseInstallOutput(result, target) {
    if (result.spawnError) throw installFailed(`spawn-${result.spawnError.code ?? "error"}`);
    if (result.timedOut) throw installFailed("timeout");
    if (result.code === 0) {
      const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
      if (lines.length !== 1) throw installFailed("invalid-output");
      let document;
      try {
        document = JSON.parse(lines[0]);
      } catch {
        throw installFailed("invalid-output");
      }
      const valid =
        document &&
        document.version === 1 &&
        document.status === "installed" &&
        typeof document.target === "string" &&
        samePath(pathApi.resolve(document.target), target) &&
        typeof document.manifestSha256 === "string" &&
        SHA256_RE.test(document.manifestSha256) &&
        Number.isSafeInteger(document.files) &&
        document.files >= 0 &&
        Number.isSafeInteger(document.bytes) &&
        document.bytes >= 0;
      if (!valid) throw installFailed("invalid-output");
      return document;
    }
    if (result.code === 2) {
      const lines = result.stderr.split(/\r?\n/).reverse();
      for (const line of lines) {
        try {
          const document = JSON.parse(line);
          const code = document?.error?.code;
          if (document?.version === 1 && typeof code === "string" && RUST_ERROR_RE.test(code)) throw installFailed(code);
        } catch (error) {
          if (error?.code === "LOCAL_MODEL_RUNTIME_INSTALL_FAILED") throw error;
        }
      }
      throw installFailed("exit-2");
    }
    throw installFailed(result.code === null ? `signal-${result.signal ?? "unknown"}` : `exit-${result.code}`);
  }

  // ---- public API ----------------------------------------------------------

  /**
   * Downloads, installs and verifies one runtime option.
   * → { backend, build, directory, manifestSha256, bytes, binaryPath }
   */
  async function install({ option, build, mirrors = [], signal } = {}) {
    const validated = validateOption(option);
    if (typeof build !== "string" || !BUILD_RE.test(build)) throw invalid("build");
    if (!Array.isArray(mirrors) || mirrors.length > 8 || mirrors.some((mirror) => typeof mirror !== "string")) {
      throw invalid("mirrors");
    }
    const { backend } = validated;
    if (active.has(backend)) throw localModelError("LOCAL_MODEL_BUSY", backend);
    const target = pathApi.join(runtimesRoot, `${build}-${backend}`);
    const controller = new AbortController();
    const entry = { controller, target, child: null, kill: null, cancelled: false, promise: null };
    const onExternalAbort = () => {
      entry.cancelled = true;
      controller.abort();
      entry.kill?.();
    };
    if (signal?.aborted) throw abortError();
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    const context = {
      backend,
      phase: "downloading",
      completedBytes: 0,
      currentBytes: 0,
      totalBytes: validated.assets.reduce((sum, asset) => sum + asset.size, 0),
      source: null,
      error: null,
      meter: createRateMeter(now),
      lastEmitAt: Number.NEGATIVE_INFINITY,
    };
    const archives = [];
    let committed = false;
    const run = async () => {
      runtimeDirectoryOf(target);
      await ensurePrivateDirectory(downloadsRoot);
      await ensurePrivateDirectory(runtimesRoot);
      if (await lstatOrNull(fs, target)) throw installFailed("target-exists");
      const required = context.totalBytes * config.spaceMultiplier;
      for (const directory of [downloadsRoot, runtimesRoot]) {
        const available = await availableBytes(statfs, directory);
        if (available !== null && available < required) {
          throw localModelError("LOCAL_MODEL_DISK_SPACE", `required=${required} available=${available}`, {
            requiredBytes: required,
            availableBytes: available,
            action: "free-space",
          });
        }
      }
      for (const asset of validated.assets) {
        const partPath = await downloadAsset(context, build, mirrors, asset, controller.signal);
        archives.push({ path: partPath, sha256: asset.sha256, format: asset.format });
        context.completedBytes += asset.size;
        context.currentBytes = 0;
      }
      if (controller.signal.aborted) throw abortError();
      context.phase = "extracting";
      context.source = null;
      emit(context, true);
      const args = ["local-runtime", "install", "--target", target];
      for (const archive of archives) {
        args.push("--archive", archive.path, "--sha256", archive.sha256, "--format", archive.format);
      }
      args.push("--binary", validated.binary);
      const result = await runInstallCommand(entry, args);
      if (entry.cancelled && result.code !== 0) throw abortError();
      const installed = parseInstallOutput(result, target);
      // The runtime is published now; finish verification even if cancel arrived late
      // so the caller can record (or explicitly remove) the directory it owns.
      committed = true;
      const { binaryPath } = await verify({
        directory: target,
        manifestSha256: installed.manifestSha256,
        binary: validated.binary,
      });
      for (const archive of archives) await unlinkIfExists(fs, archive.path);
      return {
        backend,
        build,
        directory: target,
        manifestSha256: installed.manifestSha256,
        bytes: installed.bytes,
        binaryPath,
      };
    };
    entry.promise = run();
    active.set(backend, entry);
    try {
      return await entry.promise;
    } catch (error) {
      if (!committed && (entry.cancelled || controller.signal.aborted)) {
        for (const asset of validated.assets) {
          await unlinkIfExists(fs, pathApi.join(downloadsRoot, `${asset.name}.part`)).catch(() => {});
        }
        throw abortError();
      }
      context.error = toLocalModelError(error, "LOCAL_MODEL_RUNTIME_INSTALL_FAILED");
      emit(context, true);
      throw context.error;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      active.delete(backend);
    }
  }

  /** Cancels the install for `backend` (aborts transfers, kills only our child). */
  async function cancel(backend) {
    const entry = active.get(backend);
    if (!entry) return;
    entry.cancelled = true;
    entry.controller.abort();
    entry.kill?.();
    await entry.promise?.catch(() => {});
  }

  /**
   * Full runtime verification at the llama-server launch boundary.
   * → { binaryPath }; throws LOCAL_MODEL_RUNTIME_MISSING or LOCAL_MODEL_RUNTIME_CORRUPT.
   */
  async function verify({ directory, manifestSha256, binary, signal } = {}) {
    const root = runtimeDirectoryOf(directory);
    if (typeof manifestSha256 !== "string" || !SHA256_RE.test(manifestSha256)) throw invalid("manifestSha256");
    if (!safeRelativeComponents(binary)) throw invalid("binary");
    const rootStat = await lstatOrNull(fs, root);
    if (!rootStat) throw localModelError("LOCAL_MODEL_RUNTIME_MISSING", pathApi.basename(root), { action: "reinstall-runtime" });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw corrupt(".", "not a directory");

    const manifestPath = pathApi.join(root, RUNTIME_MANIFEST_NAME);
    const manifestStat = await lstatOrNull(fs, manifestPath);
    if (!manifestStat) throw corrupt(RUNTIME_MANIFEST_NAME, "missing");
    if (!manifestStat.isFile() || manifestStat.size > config.maxManifestBytes) throw corrupt(RUNTIME_MANIFEST_NAME, "not a bounded file");
    let buffer;
    try {
      const { handle } = await openNoFollow(fs, manifestPath);
      try {
        buffer = await handle.readFile();
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      throw corrupt(RUNTIME_MANIFEST_NAME, "unreadable");
    }
    if (buffer.length > config.maxManifestBytes) throw corrupt(RUNTIME_MANIFEST_NAME, "too large");
    if (createHash("sha256").update(buffer).digest("hex") !== manifestSha256) throw corrupt(RUNTIME_MANIFEST_NAME, "digest");
    const { entries } = parseRuntimeManifest(buffer, { maxEntries: config.maxEntries, maxTotalBytes: config.maxTotalBytes });
    const binaryEntry = entries.get(binary);
    if (binaryEntry?.kind !== "file") throw corrupt(binary, "binary not listed");

    const seen = new Set();
    const toHash = [];
    const walk = async (absolute, relative, depth) => {
      if (depth > config.maxDepth) throw corrupt(relative || ".", "too deep");
      if (signal?.aborted) throw abortError();
      const names = (await fs.readdir(absolute)).sort();
      for (const name of names) {
        if (!relative && name === RUNTIME_MANIFEST_NAME) continue;
        const childRelative = relative ? `${relative}/${name}` : name;
        if (seen.size >= config.maxEntries) throw corrupt(childRelative, "too many entries");
        const expected = entries.get(childRelative);
        if (!expected) throw corrupt(childRelative, "unexpected entry");
        seen.add(childRelative);
        const childAbsolute = pathApi.join(absolute, name);
        const stat = await fs.lstat(childAbsolute);
        const actualKind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
        if (actualKind !== expected.kind) throw corrupt(childRelative, `kind ${actualKind}`);
        if (actualKind === "dir") {
          await walk(childAbsolute, childRelative, depth + 1);
        } else if (actualKind === "symlink") {
          const target = (await fs.readlink(childAbsolute)).replace(/\\/g, "/");
          if (target !== expected.target) throw corrupt(childRelative, "symlink target");
        } else {
          if (stat.size !== expected.size) throw corrupt(childRelative, "size");
          if (platform !== "win32" && expected.executable && (stat.mode & 0o100) === 0) throw corrupt(childRelative, "mode");
          toHash.push({ absolute: childAbsolute, entry: expected });
        }
      }
    };
    await walk(root, "", 0);
    for (const path of entries.keys()) {
      if (!seen.has(path)) throw corrupt(path, "missing");
    }
    // Bounded by the manifest's byte sum: only listed files with matching sizes are read.
    let failure = null;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await mapWithConcurrency(toHash, config.verifyConcurrency, async ({ absolute, entry }) => {
        if (failure) return;
        try {
          const { sha256, bytes } = await hashing.hashFile(absolute, { signal: controller.signal });
          if (bytes !== entry.size) failure ??= corrupt(entry.path, "size changed");
          else if (sha256 !== entry.sha256) failure ??= corrupt(entry.path, "sha256");
        } catch (error) {
          if (signal?.aborted) failure ??= abortError();
          else if (!failure) failure = corrupt(entry.path, error?.code === "HASH_NOT_REGULAR_FILE" ? "not a regular file" : "unreadable");
        }
        if (failure) controller.abort();
      });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (failure) throw failure;
    return { binaryPath: pathApi.join(root, ...binary.split("/")) };
  }

  /** Removes one owner-classified runtime directory (direct child of runtimesDir). */
  async function remove({ directory } = {}) {
    const root = runtimeDirectoryOf(directory);
    for (const entry of active.values()) {
      if (samePath(entry.target, root)) throw localModelError("LOCAL_MODEL_BUSY", pathApi.basename(root));
    }
    const stat = await lstatOrNull(fs, root);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw localModelError("LOCAL_MODEL_PATH_UNSAFE", pathApi.basename(root));
    await fs.rm(root, { recursive: true });
  }

  function isInstalling(backend) {
    return active.has(backend);
  }

  return { install, cancel, verify, remove, isInstalling };
}
