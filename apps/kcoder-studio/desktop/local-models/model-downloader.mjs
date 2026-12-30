// Resumable, sha256-verified GGUF downloads into the models directory (design §6.3–6.5).
//
// On-disk layout owned by one download (`<id>` = downloadId, `<i>` = file index):
//   <directory>/.kcoder-partial/<id>.json        sidecar (atomic tmp → fsync → rename)
//   <directory>/.kcoder-partial/<id>.<i>.part    partial bytes of files[i]
//   <directory>/.kcoder-partial/<id>.json.<hex>.tmp  transient sidecar temp (removed on failure)
// Sidecar offsets are durable lower bounds: the part is fsync'ed before each
// sidecar write (every 64 MiB or 5 s, and on pause). Resume truncates a part to the
// sidecar offset, re-hashes that prefix once (install boundary) and requests
// `Range: bytes=<offset>-` from a freshly requested resolve URL.
// Publication happens only after every file verified: each part is hard-linked to
// `<directory>/<relativePath>` (link fails atomically with EEXIST, so an existing
// target is never replaced); only after all links succeed are the parts unlinked.
// Filesystems without hard links (EPERM/ENOTSUP/EXDEV, e.g. exFAT) fall back to
// lstat-ENOENT + rename; that fallback has a small check-then-rename race window,
// acceptable because the models directory is guarded by `.kcoder-models.lock`.
// A failure mid-publication rolls back this attempt's links/renames.
// Unknown entries in `.kcoder-partial/` are never deleted; inspectPartial() reports them.
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import nodePath from "node:path";
import {
  GIB,
  MIB,
  MODEL_ID_RE,
  SHA256_RE,
  abortError,
  availableBytes,
  createRateMeter,
  delay,
  errorPayload,
  exactKeys,
  fsyncDirectory,
  isPositiveSafeInteger,
  isSafeComponent,
  localModelError,
  lstatOrNull,
  openNoFollow,
  safeRelativeComponents,
  toLocalModelError,
  unlinkIfExists,
  writeFileAtomic,
} from "./download-common.mjs";
import {
  MODEL_SOURCE_ORDER,
  defaultModelSources,
  modelResolveUrl,
  modelSourceKind,
  validateRepo,
  validateRevision,
} from "./download-sources.mjs";
import { isOwnedRelativePath } from "./paths.mjs";
import { TransferError, huggingfaceHeaderCheck, transferErrorToLocal, transferRange } from "./range-transfer.mjs";

export const PARTIAL_DIRECTORY = ".kcoder-partial";
const SIDECAR_VERSION = 1;
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SOURCE_KINDS = ["huggingface", "modelscope"];
const MODELSCOPE_FIRST = ["modelscope", "huggingface", "hf-mirror"];
const PREFERENCES = new Set(["auto", "huggingface", "modelscope"]);
const ROLES = new Set(["model", "mmproj"]);
const MAX_SIDECAR_BYTES = 1024 * 1024;
const MAX_PARTIAL_ENTRIES = 10_000;
const WINDOWS_MAX_PATH = 259;
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "ENOSYS", "EINVAL"]);

const DEFAULT_TUNING = Object.freeze({
  probeTimeoutMs: 5_000,
  requestTimeoutMs: 30_000,
  stallMs: 60_000,
  maxConsecutiveErrors: 3,
  retryDelaysMs: [1_000, 2_000, 4_000],
  checkpointBytes: 64 * MIB,
  checkpointMs: 5_000,
  updateIntervalMs: 250,
  reserveBytes: GIB,
});

function invalid(detail) {
  return localModelError("LOCAL_MODEL_INVALID_REQUEST", detail);
}

function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > SOURCE_KINDS.length) throw invalid("sources");
  const kinds = new Set();
  return sources.map((source) => {
    if (!exactKeys(source, ["kind", "repo", "revision", "path"])) throw invalid("source keys");
    if (!SOURCE_KINDS.includes(source.kind) || kinds.has(source.kind)) throw invalid("source kind");
    kinds.add(source.kind);
    try {
      validateRepo(source.repo);
      validateRevision(source.revision);
    } catch {
      throw invalid("source repo/revision");
    }
    if (!safeRelativeComponents(source.path, { hidden: true })) throw invalid("source path");
    return { kind: source.kind, repo: source.repo, revision: source.revision, path: source.path };
  });
}

/** Validates one file spec (start input and sidecar entries share this). */
function validateFile(file, { sidecar = false } = {}) {
  const required = ["role", "name", "relativePath", "size", "sha256", "sources"];
  if (!exactKeys(file, sidecar ? [...required, "offset"] : required)) throw invalid("file keys");
  if (!ROLES.has(file.role)) throw invalid("file role");
  if (!isSafeComponent(file.name)) throw invalid("file name");
  // Same rules as paths.mjs ownedModelRelativePath: <owner>/<repo>/<≤3 subdirs>/<file>.gguf.
  if (!isOwnedRelativePath(file.relativePath)) throw invalid("relativePath");
  if (!isPositiveSafeInteger(file.size)) throw invalid("file size");
  if (typeof file.sha256 !== "string" || !SHA256_RE.test(file.sha256)) throw invalid("file sha256");
  const offset = sidecar ? file.offset : 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw invalid("file offset");
  return {
    role: file.role,
    name: file.name,
    relativePath: file.relativePath,
    size: file.size,
    sha256: file.sha256,
    sources: validateSources(file.sources),
    offset,
  };
}

function validateFiles(files, options) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 64) throw invalid("files");
  const validated = files.map((file) => validateFile(file, options));
  const paths = new Set(validated.map((file) => file.relativePath.toLowerCase()));
  if (paths.size !== validated.length) throw invalid("duplicate relativePath");
  return validated;
}

export function createModelDownloader({
  http,
  hashing,
  statfs = nodeFs.statfs,
  fs = nodeFs,
  now = Date.now,
  timers = globalThis,
  onUpdate = () => {},
  platform = process.platform,
  sources = defaultModelSources(),
  randomId = randomUUID,
  tuning = {},
} = {}) {
  if (!http?.fetchFollowing || !hashing?.createIncrementalHasher || !hashing?.hashFile) {
    throw new TypeError("createModelDownloader requires http and hashing");
  }
  const config = { ...DEFAULT_TUNING, ...tuning };
  const pathApi = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const jobs = new Map();
  let disposed = false;

  const partialDirOf = (directory) => pathApi.join(directory, PARTIAL_DIRECTORY);
  const sidecarPathOf = (job) => pathApi.join(job.partialDir, `${job.id}.json`);
  const partPathOf = (job, index) => pathApi.join(job.partialDir, `${job.id}.${index}.part`);
  const finalPathOf = (job, file) => pathApi.join(job.directory, ...file.relativePath.split("/"));

  // ---- updates -------------------------------------------------------------

  function receivedBytes(job) {
    return job.files.reduce((sum, file) => sum + Math.min(file.size, file.liveOffset ?? file.offset), 0);
  }

  function payload(job) {
    return {
      downloadId: job.id,
      modelId: job.modelId,
      phase: job.phase,
      receivedBytes: receivedBytes(job),
      totalBytes: job.totalBytes,
      bytesPerSecond: job.phase === "downloading" ? job.meter.rate() : null,
      source: modelSourceKind(job.endpoint),
      error: errorPayload(job.error),
      result: job.result,
    };
  }

  function emit(job, { force = false } = {}) {
    if (disposed) return;
    const elapsed = now() - job.lastEmitAt;
    if (!force && elapsed < config.updateIntervalMs) {
      if (!job.emitTimer) {
        job.emitTimer = timers.setTimeout(() => {
          job.emitTimer = null;
          emit(job, { force: true });
        }, config.updateIntervalMs - elapsed);
        job.emitTimer?.unref?.();
      }
      return;
    }
    if (job.emitTimer) {
      timers.clearTimeout(job.emitTimer);
      job.emitTimer = null;
    }
    job.lastEmitAt = now();
    try {
      onUpdate(payload(job));
    } catch {
      // Listener failures must not break the transfer.
    }
  }

  function setPhase(job, phase) {
    job.phase = phase;
    emit(job, { force: true });
  }

  // ---- persistence ---------------------------------------------------------

  function sidecarDocument(job) {
    return {
      version: SIDECAR_VERSION,
      downloadId: job.id,
      modelId: job.modelId,
      createdAt: job.createdAt,
      updatedAt: new Date(now()).toISOString(),
      sourcePreference: job.sourcePreference,
      // Resume on the same endpoint while catalog references keep the repository kind.
      source: job.endpoint,
      retrySource: job.retryEndpoint,
      files: job.files.map((file) => ({
        role: file.role,
        name: file.name,
        relativePath: file.relativePath,
        size: file.size,
        sha256: file.sha256,
        sources: file.sources,
        offset: file.offset,
      })),
    };
  }

  async function writeSidecar(job) {
    await writeFileAtomic(fs, sidecarPathOf(job), `${JSON.stringify(sidecarDocument(job), null, 2)}\n`, {
      platform,
      directory: job.partialDir,
    });
  }

  async function ensureDirectory(directoryPath) {
    await fs.mkdir(directoryPath, { recursive: true });
    const stat = await fs.lstat(directoryPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw localModelError("LOCAL_MODEL_PATH_UNSAFE", "partial-directory");
    }
  }

  /** Creates parent directories under the models directory, refusing symlinked components. */
  async function ensureParents(job, file) {
    let current = job.directory;
    const parts = file.relativePath.split("/").slice(0, -1);
    for (const part of parts) {
      current = pathApi.join(current, part);
      const stat = await lstatOrNull(fs, current);
      if (!stat) {
        try {
          await fs.mkdir(current);
        } catch (error) {
          if (error?.code !== "EEXIST") throw error;
        }
        const created = await fs.lstat(current);
        if (created.isSymbolicLink() || !created.isDirectory()) {
          throw localModelError("LOCAL_MODEL_PATH_UNSAFE", file.relativePath);
        }
      } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw localModelError("LOCAL_MODEL_PATH_UNSAFE", file.relativePath);
      }
    }
  }

  async function deleteOwnedFiles(job) {
    for (let index = 0; index < job.files.length; index += 1) {
      await unlinkIfExists(fs, partPathOf(job, index));
    }
    await unlinkIfExists(fs, sidecarPathOf(job));
  }

  // ---- preflight -----------------------------------------------------------

  function checkPathLengths(job) {
    if (platform !== "win32") return;
    const candidates = [sidecarPathOf(job) + ".0123456789abcdef.tmp"];
    job.files.forEach((file, index) => {
      candidates.push(finalPathOf(job, file), partPathOf(job, index));
    });
    const tooLong = candidates.find((candidate) => candidate.length > WINDOWS_MAX_PATH);
    if (tooLong) throw localModelError("LOCAL_MODEL_PATH_TOO_LONG", tooLong.length, { action: "choose-directory" });
  }

  async function preflightSpace(job) {
    const remaining = job.files.reduce((sum, file) => sum + (file.size - file.offset), 0);
    const required = remaining + config.reserveBytes;
    const available = await availableBytes(statfs, job.directory);
    if (available !== null && available < required) {
      throw localModelError("LOCAL_MODEL_DISK_SPACE", `required=${required} available=${available}`, {
        requiredBytes: required,
        availableBytes: available,
        action: "free-space",
      });
    }
  }

  // ---- source selection ----------------------------------------------------

  function sourceRef(file, endpoint) {
    return file.sources.find((source) => source.kind === modelSourceKind(endpoint)) ?? null;
  }

  function endpointOrder(job) {
    return job.sourcePreference === "modelscope" ? MODELSCOPE_FIRST : MODEL_SOURCE_ORDER;
  }

  function availableEndpoints(job, file) {
    return endpointOrder(job).filter((endpoint) => sources[endpoint] && !job.deadEndpoints.has(endpoint) && sourceRef(file, endpoint));
  }

  function responseCheck(file, ref) {
    return ref.kind === "huggingface"
      ? huggingfaceHeaderCheck({ sha256: file.sha256, size: file.size, revision: ref.revision })
      : null;
  }

  function deadError(job) {
    const codes = [...job.deadEndpoints.values()];
    const code = codes.includes("LOCAL_MODEL_SOURCE_CHANGED")
      ? "LOCAL_MODEL_SOURCE_CHANGED"
      : codes.includes("LOCAL_MODEL_SOURCE_UNAUTHORIZED")
        ? "LOCAL_MODEL_SOURCE_UNAUTHORIZED"
        : "LOCAL_MODEL_SOURCE_UNAVAILABLE";
    return localModelError(code, job.lastErrorDetail ?? null, { action: "retry" });
  }

  async function probe(endpoint, file, signal) {
    if (signal.aborted) throw abortError();
    const ref = sourceRef(file, endpoint);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = timers.setTimeout(() => controller.abort(), config.probeTimeoutMs);
    try {
      const check = responseCheck(file, ref);
      const response = await http.fetchFollowing(modelResolveUrl(endpoint, ref, sources), {
        headers: { range: "bytes=0-0" },
        allowRedirect: sources[endpoint].allowRedirect,
        inspectRedirect: check ? (hop) => check(hop.headers) : undefined,
        timeoutMs: config.probeTimeoutMs,
        idleTimeoutMs: config.probeTimeoutMs,
        signal: controller.signal,
      });
      response.abort();
      check?.(response.headers);
      if (response.status === 404 || response.status === 410) {
        return { ok: false, code: "LOCAL_MODEL_SOURCE_UNAVAILABLE", detail: `http-${response.status}` };
      }
      if ((response.status === 401 || response.status === 403) && response.redirects.length === 0) {
        return { ok: false, code: "LOCAL_MODEL_SOURCE_UNAUTHORIZED", detail: `http-${response.status}` };
      }
      if (response.status !== 206 && response.status !== 200) {
        return { ok: false, detail: `http-${response.status}` };
      }
      return { ok: true };
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (error instanceof TransferError) return { ok: false, code: error.code, detail: error.detail };
      return { ok: false, detail: error?.code ?? "network" };
    } finally {
      timers.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async function chooseEndpoint(job, signal) {
    const file = job.files.find((candidate) => candidate.offset < candidate.size) ?? job.files[0];
    const endpoints = availableEndpoints(job, file);
    if (endpoints.length === 0) throw deadError(job);
    const retryEndpoint = job.retryEndpoint;
    job.retryEndpoint = null;
    if (endpoints.includes(retryEndpoint)) return retryEndpoint;
    if (job.sourcePreference !== "auto" || endpoints.length === 1) return endpoints[0];
    setPhase(job, "probing");
    for (const endpoint of endpoints) {
      const result = await probe(endpoint, file, signal);
      if (result.ok) return endpoint;
      if (result.code) job.deadEndpoints.set(endpoint, result.code);
      job.lastErrorDetail = `${endpoint}:${result.detail}`;
    }
    // Let the transfer retry transient probe failures in the same order.
    const [endpoint] = availableEndpoints(job, file);
    if (!endpoint) throw deadError(job);
    return endpoint;
  }

  function nextEndpoint(job, file, current) {
    const order = endpointOrder(job);
    const available = availableEndpoints(job, file);
    return order.slice(order.indexOf(current) + 1).find((endpoint) => available.includes(endpoint))
      ?? available.find((endpoint) => endpoint !== current)
      ?? null;
  }

  // ---- transfer ------------------------------------------------------------

  async function checkpoint(job, file, handle, state, force = false) {
    const bytesSince = state.offset - file.offset;
    if (!force && bytesSince < config.checkpointBytes && now() - job.lastCheckpointAt < config.checkpointMs) return;
    if (bytesSince > 0) {
      await handle.datasync();
      file.offset = state.offset;
    }
    job.lastCheckpointAt = now();
    await writeSidecar(job);
  }

  async function transferWithFailover(job, file, handle, hasher, state, signal) {
    let consecutiveErrors = 0;
    let switchesWithoutProgress = 0;
    let lastProgressAt = now();
    while (state.offset < file.size) {
      let endpoint = job.endpoint;
      const alive = availableEndpoints(job, file);
      if (!alive.includes(endpoint)) {
        if (alive.length === 0) throw deadError(job);
        endpoint = alive[0];
        job.endpoint = endpoint;
        emit(job, { force: true });
      }
      const ref = sourceRef(file, endpoint);
      const before = state.offset;
      try {
        await transferRange({
          http,
          url: modelResolveUrl(endpoint, ref, sources),
          allowRedirect: sources[endpoint].allowRedirect,
          handle,
          hasher,
          state,
          size: file.size,
          signal,
          timeoutMs: config.requestTimeoutMs,
          idleTimeoutMs: config.stallMs,
          checkHeaders: responseCheck(file, ref),
          onChunk: async () => {
            lastProgressAt = now();
            file.liveOffset = state.offset;
            job.meter.record(receivedBytes(job));
            emit(job);
            await checkpoint(job, file, handle, state);
          },
        });
        return;
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (!(error instanceof TransferError)) throw error;
        if (error.kind === "fatal") throw transferErrorToLocal(error);
        job.lastErrorDetail = `${endpoint}:${error.detail}`;
        if (error.kind !== "retryable") {
          job.deadEndpoints.set(endpoint, error.code);
          const next = nextEndpoint(job, file, endpoint);
          if (!next) throw deadError(job);
          job.endpoint = next;
          consecutiveErrors = 0;
          emit(job, { force: true });
          continue;
        }
        const progressed = state.offset > before;
        if (progressed) {
          consecutiveErrors = 1;
          switchesWithoutProgress = 0;
        } else {
          consecutiveErrors += 1;
        }
        const stalled = error.detail === "HTTP_IDLE_TIMEOUT" || now() - lastProgressAt >= config.stallMs;
        if (consecutiveErrors >= config.maxConsecutiveErrors || stalled) {
          switchesWithoutProgress += 1;
          if (switchesWithoutProgress > 2 * Math.max(1, alive.length)) {
            throw localModelError("LOCAL_MODEL_SOURCE_UNAVAILABLE", job.lastErrorDetail, { action: "retry" });
          }
          const next = nextEndpoint(job, file, endpoint);
          if (next) {
            job.endpoint = next;
            emit(job, { force: true });
          }
          consecutiveErrors = 0;
          lastProgressAt = now();
        }
        const delays = config.retryDelaysMs;
        await delay(delays[Math.min(Math.max(consecutiveErrors - 1, 0), delays.length - 1)] ?? 0, signal, timers);
      }
    }
  }

  /** Adopts an already present target with equal size and sha256; throws on conflict. */
  async function adoptExisting(job, file, signal) {
    const finalPath = finalPathOf(job, file);
    const existing = await lstatOrNull(fs, finalPath);
    if (!existing) return false;
    if (existing.isSymbolicLink() || !existing.isFile() || existing.size !== file.size) {
      throw localModelError("LOCAL_MODEL_PATH_UNSAFE", `target-exists:${file.relativePath}`, { action: "choose-directory" });
    }
    const { sha256 } = await hashing.hashFile(finalPath, { signal });
    if (sha256 !== file.sha256) {
      throw localModelError("LOCAL_MODEL_PATH_UNSAFE", `target-exists:${file.relativePath}`, { action: "choose-directory" });
    }
    return true;
  }

  async function downloadFile(job, index, signal) {
    const file = job.files[index];
    file.adopted = false;
    if (await adoptExisting(job, file, signal)) {
      file.adopted = true;
      await unlinkIfExists(fs, partPathOf(job, index));
      file.offset = file.size;
      file.liveOffset = file.size;
      emit(job);
      return;
    }
    const partPath = partPathOf(job, index);
    const { handle, size: partSize } = await openNoFollow(fs, partPath, { write: true, create: true });
    let mismatch = false;
    let hasher = null;
    const state = { offset: Math.min(file.offset, partSize) };
    try {
      if (partSize !== state.offset) await handle.truncate(state.offset);
      file.offset = state.offset;
      file.liveOffset = state.offset;
      hasher = hashing.createIncrementalHasher({
        signal,
        prefix: state.offset > 0 ? { path: partPath, bytes: state.offset } : null,
      });
      await hasher.ready;
      await transferWithFailover(job, file, handle, hasher, state, signal);
      await handle.sync();
      file.offset = state.offset;
      const digest = await hasher.digest();
      if (digest !== file.sha256) {
        mismatch = true;
        job.retryEndpoint = nextEndpoint(job, file, job.endpoint) ?? job.endpoint;
        throw localModelError("LOCAL_MODEL_CHECKSUM_MISMATCH", file.relativePath, { action: "redownload" });
      }
    } finally {
      hasher?.abort();
      if (!mismatch) {
        // Durable offset for pause/failure: everything written so far.
        try {
          await handle.sync();
          file.offset = state.offset;
        } catch {
          // keep the previous durable checkpoint
        }
      }
      await handle.close().catch(() => {});
      if (mismatch) {
        await unlinkIfExists(fs, partPath);
        file.offset = 0;
        file.liveOffset = 0;
        await writeSidecar(job).catch(() => {});
      }
    }
  }

  // ---- publication ---------------------------------------------------------

  async function identityOf(filePath) {
    const stat = await fs.lstat(filePath, { bigint: true });
    return { size: Number(stat.size), mtimeNs: stat.mtimeNs.toString(), dev: stat.dev.toString(), ino: stat.ino.toString() };
  }

  async function publish(job, signal) {
    const published = [];
    try {
      for (let index = 0; index < job.files.length; index += 1) {
        const file = job.files[index];
        if (file.adopted) continue;
        await ensureParents(job, file);
        const finalPath = finalPathOf(job, file);
        const partPath = partPathOf(job, index);
        try {
          await fs.link(partPath, finalPath);
          published.push({ mode: "link", partPath, finalPath });
        } catch (error) {
          if (error?.code === "EEXIST") {
            if (await adoptExisting(job, file, signal)) {
              file.adopted = true;
              continue;
            }
            throw localModelError("LOCAL_MODEL_PATH_UNSAFE", `target-exists:${file.relativePath}`);
          }
          if (!LINK_UNSUPPORTED.has(error?.code)) throw error;
          if (await lstatOrNull(fs, finalPath)) {
            throw localModelError("LOCAL_MODEL_PATH_UNSAFE", `target-exists:${file.relativePath}`);
          }
          await fs.rename(partPath, finalPath);
          published.push({ mode: "rename", partPath, finalPath });
        }
      }
    } catch (error) {
      for (const entry of published.reverse()) {
        try {
          if (entry.mode === "link") {
            const [part, target] = await Promise.all([
              fs.lstat(entry.partPath, { bigint: true }),
              fs.lstat(entry.finalPath, { bigint: true }),
            ]);
            if (part.ino === target.ino && part.dev === target.dev) await fs.unlink(entry.finalPath);
          } else {
            await fs.rename(entry.finalPath, entry.partPath);
          }
        } catch {
          // Leave the published file in place rather than risk deleting foreign data.
        }
      }
      throw error;
    }
    for (const entry of published) {
      if (entry.mode === "link") await unlinkIfExists(fs, entry.partPath);
    }
    for (let index = 0; index < job.files.length; index += 1) {
      if (job.files[index].adopted) await unlinkIfExists(fs, partPathOf(job, index));
    }
    const parents = new Set(job.files.map((file) => pathApi.dirname(finalPathOf(job, file))));
    for (const parent of parents) await fsyncDirectory(fs, parent, platform);
    const files = [];
    for (const file of job.files) {
      files.push({
        role: file.role,
        name: file.name,
        relativePath: file.relativePath,
        size: file.size,
        sha256: file.sha256,
        identity: await identityOf(finalPathOf(job, file)),
      });
    }
    return { files };
  }

  // ---- job lifecycle -------------------------------------------------------

  function createJob({ id, modelId, directory, files, sourcePreference, createdAt, endpoint = null, retryEndpoint = null }) {
    return {
      id,
      modelId,
      directory,
      partialDir: partialDirOf(directory),
      files: files.map((file) => ({ ...file, liveOffset: file.offset, adopted: false })),
      totalBytes: files.reduce((sum, file) => sum + file.size, 0),
      sourcePreference,
      createdAt,
      endpoint,
      retryEndpoint,
      deadEndpoints: new Map(),
      lastErrorDetail: null,
      phase: "paused",
      error: null,
      result: null,
      controller: null,
      running: null,
      intent: null,
      publishing: false,
      meter: createRateMeter(now),
      lastEmitAt: Number.NEGATIVE_INFINITY,
      lastCheckpointAt: now(),
      emitTimer: null,
      op: Promise.resolve(),
    };
  }

  function serialize(job, operation) {
    const next = job.op.then(operation, operation);
    job.op = next.catch(() => {});
    return next;
  }

  async function settleInterrupted(job) {
    const intent = job.intent;
    if (intent === "cancel") {
      await deleteOwnedFiles(job).catch(() => {});
      job.phase = "cancelled";
      emit(job, { force: true });
      jobs.delete(job.id);
      return;
    }
    await writeSidecar(job).catch(() => {});
    job.phase = "paused";
    job.meter.reset();
    if (intent !== "dispose") emit(job, { force: true });
  }

  async function runJob(job) {
    const signal = job.controller.signal;
    try {
      job.deadEndpoints.clear();
      job.lastErrorDetail = null;
      if (!job.endpoint || job.retryEndpoint) job.endpoint = await chooseEndpoint(job, signal);
      setPhase(job, "downloading");
      await writeSidecar(job);
      for (let index = 0; index < job.files.length; index += 1) {
        await downloadFile(job, index, signal);
      }
      if (signal.aborted) throw abortError();
      job.publishing = true;
      setPhase(job, "verifying");
      const result = await publish(job, signal);
      await unlinkIfExists(fs, sidecarPathOf(job));
      job.result = result;
      job.error = null;
      setPhase(job, "completed");
      jobs.delete(job.id);
    } catch (error) {
      if (signal.aborted && job.intent && !job.publishing) {
        await settleInterrupted(job);
        return;
      }
      job.error = toLocalModelError(error);
      job.phase = "failed";
      job.meter.reset();
      await writeSidecar(job).catch(() => {});
      emit(job, { force: true });
    } finally {
      job.publishing = false;
    }
  }

  function launch(job) {
    job.controller = new AbortController();
    job.intent = null;
    job.error = null;
    job.result = null;
    job.meter.reset();
    job.lastCheckpointAt = now();
    job.running = runJob(job).finally(() => {
      job.running = null;
    });
  }

  function requireJob(downloadId) {
    if (typeof downloadId !== "string" || !ID_RE.test(downloadId)) throw invalid("downloadId");
    const job = jobs.get(downloadId);
    if (!job) throw localModelError("LOCAL_MODEL_NOT_FOUND", downloadId);
    return job;
  }

  async function prepareAndLaunch(job) {
    checkPathLengths(job);
    await ensureDirectory(job.directory);
    await ensureDirectory(job.partialDir);
    await preflightSpace(job);
    await writeSidecar(job);
    launch(job);
  }

  function ensureActive() {
    if (disposed) throw localModelError("LOCAL_MODEL_BUSY", "disposed");
  }

  // ---- public API ----------------------------------------------------------

  /**
   * Validates, preflights (path length, disk space) and starts a download.
   * Resolves with the downloadId once the sidecar exists and the transfer runs;
   * rejects with a coded error (a `failed` update is emitted for preflight failures).
   */
  async function start(input) {
    ensureActive();
    if (!exactKeys(input, ["modelId", "directory", "files"], ["downloadId", "sourcePreference"])) {
      throw invalid("start keys");
    }
    if (typeof input.modelId !== "string" || !MODEL_ID_RE.test(input.modelId)) throw invalid("modelId");
    if (
      typeof input.directory !== "string" ||
      input.directory.length > 4096 ||
      input.directory.includes("\0") ||
      !pathApi.isAbsolute(input.directory)
    ) {
      throw invalid("directory");
    }
    const sourcePreference = input.sourcePreference ?? "auto";
    if (!PREFERENCES.has(sourcePreference)) throw invalid("sourcePreference");
    const id = input.downloadId ?? `dl-${randomId()}`;
    if (typeof id !== "string" || !ID_RE.test(id)) throw invalid("downloadId");
    if (jobs.has(id)) throw localModelError("LOCAL_MODEL_BUSY", id);
    const files = validateFiles(input.files);
    const job = createJob({
      id,
      modelId: input.modelId,
      directory: pathApi.resolve(input.directory),
      files,
      sourcePreference,
      createdAt: new Date(now()).toISOString(),
    });
    checkPathLengths(job);
    if (await lstatOrNull(fs, sidecarPathOf(job))) throw localModelError("LOCAL_MODEL_BUSY", id);
    jobs.set(id, job);
    try {
      await prepareAndLaunch(job);
    } catch (error) {
      jobs.delete(id);
      job.error = toLocalModelError(error);
      job.phase = "failed";
      emit(job, { force: true });
      throw job.error;
    }
    return id;
  }

  async function pause(downloadId) {
    const job = requireJob(downloadId);
    return serialize(job, async () => {
      if (!job.running) return;
      if (job.publishing) {
        await job.running;
        return;
      }
      job.intent = "pause";
      job.controller.abort();
      await job.running;
    });
  }

  async function resume(downloadId) {
    ensureActive();
    const job = requireJob(downloadId);
    return serialize(job, async () => {
      if (job.running) return;
      if (job.phase !== "paused" && job.phase !== "failed") throw localModelError("LOCAL_MODEL_BUSY", job.phase);
      try {
        await prepareAndLaunch(job);
      } catch (error) {
        job.error = toLocalModelError(error);
        job.phase = "failed";
        emit(job, { force: true });
        throw job.error;
      }
    });
  }

  async function cancel(downloadId) {
    const job = requireJob(downloadId);
    return serialize(job, async () => {
      if (job.running) {
        if (job.publishing) {
          await job.running;
          if (!jobs.has(job.id)) return;
        } else {
          job.intent = "cancel";
          job.controller.abort();
          await job.running;
          return;
        }
      }
      job.intent = "cancel";
      await settleInterrupted(job);
    });
  }

  async function readSidecar(directory, id, filePath) {
    const stat = await lstatOrNull(fs, filePath);
    if (!stat || !stat.isFile() || stat.size > MAX_SIDECAR_BYTES) return { error: "sidecar-unreadable" };
    let document;
    try {
      const { handle } = await openNoFollow(fs, filePath);
      try {
        document = JSON.parse(await handle.readFile("utf8"));
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      return { error: "sidecar-invalid" };
    }
    const keys = ["version", "downloadId", "modelId", "createdAt", "updatedAt", "sourcePreference", "source", "retrySource", "files"];
    if (!exactKeys(document, keys) || document.version !== SIDECAR_VERSION || document.downloadId !== id) {
      return { error: "sidecar-version" };
    }
    try {
      if (!MODEL_ID_RE.test(document.modelId)) throw invalid("modelId");
      if (!PREFERENCES.has(document.sourcePreference)) throw invalid("sourcePreference");
      for (const value of [document.source, document.retrySource]) {
        if (value !== null && !MODEL_SOURCE_ORDER.includes(value)) throw invalid("source");
      }
      if (typeof document.createdAt !== "string" || document.createdAt.length > 64) throw invalid("createdAt");
      const files = validateFiles(document.files, { sidecar: true });
      return {
        job: createJob({
          id,
          modelId: document.modelId,
          directory,
          files,
          sourcePreference: document.sourcePreference,
          createdAt: document.createdAt,
          endpoint: document.source,
          retryEndpoint: document.retrySource,
        }),
      };
    } catch {
      return { error: "sidecar-invalid" };
    }
  }

  /**
   * Lists sidecars in `<directory>/.kcoder-partial/` and loads valid ones as paused jobs
   * (so resume(downloadId) works after restart). Unknown or invalid entries are
   * reported, never deleted. → { resumable: [...], unknownEntries: [{ name, reason }] }
   */
  async function inspectPartial(directory) {
    if (typeof directory !== "string" || !pathApi.isAbsolute(directory)) throw invalid("directory");
    const resolved = pathApi.resolve(directory);
    const partialDir = partialDirOf(resolved);
    const stat = await lstatOrNull(fs, partialDir);
    if (!stat) return { resumable: [], unknownEntries: [] };
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw localModelError("LOCAL_MODEL_PATH_UNSAFE", PARTIAL_DIRECTORY);
    const names = (await fs.readdir(partialDir)).slice(0, MAX_PARTIAL_ENTRIES);
    const sidecars = new Map();
    for (const name of names) {
      const match = /^([A-Za-z0-9-]{8,64})\.json$/.exec(name);
      if (match) sidecars.set(match[1], name);
    }
    const resumable = [];
    const unknownEntries = [];
    const ownedNames = new Set();
    // Sidecars already reported with a specific reason are not reported again as "unknown".
    const reportedNames = new Set();
    for (const [id, name] of sidecars) {
      let job = jobs.get(id);
      if (job && job.directory !== resolved) {
        unknownEntries.push({ name, reason: "id-in-use" });
        reportedNames.add(name);
        continue;
      }
      if (!job) {
        const loaded = await readSidecar(resolved, id, pathApi.join(partialDir, name));
        if (loaded.error) {
          unknownEntries.push({ name, reason: loaded.error });
          reportedNames.add(name);
          continue;
        }
        job = loaded.job;
        for (let index = 0; index < job.files.length; index += 1) {
          const part = await lstatOrNull(fs, partPathOf(job, index));
          const partSize = part?.isFile() ? Number(part.size) : 0;
          job.files[index].offset = Math.min(job.files[index].offset, partSize);
          job.files[index].liveOffset = job.files[index].offset;
        }
        jobs.set(id, job);
      }
      ownedNames.add(name);
      job.files.forEach((_, index) => ownedNames.add(`${id}.${index}.part`));
      if (!job.running) {
        resumable.push({
          downloadId: id,
          modelId: job.modelId,
          receivedBytes: receivedBytes(job),
          totalBytes: job.totalBytes,
          phase: job.phase === "failed" ? "failed" : "paused",
        });
      }
    }
    for (const name of names) {
      if (ownedNames.has(name) || reportedNames.has(name)) continue;
      if (/^[A-Za-z0-9-]{8,64}\.json\.[0-9a-f]{16}\.tmp$/.test(name) && jobs.get(name.split(".")[0])?.running) continue;
      unknownEntries.push({ name, reason: "unknown" });
    }
    return { resumable, unknownEntries };
  }

  async function listResumable(directory) {
    return (await inspectPartial(directory)).resumable;
  }

  /** Aborts transfers and keeps partial files + sidecars for a later resume. */
  async function dispose() {
    if (disposed) return;
    const running = [];
    for (const job of jobs.values()) {
      if (job.emitTimer) timers.clearTimeout(job.emitTimer);
      if (job.running && !job.publishing) {
        job.intent = "dispose";
        job.controller.abort();
      }
      if (job.running) running.push(job.running);
    }
    disposed = true;
    await Promise.allSettled(running);
  }

  function getUpdate(downloadId) {
    const job = jobs.get(downloadId);
    return job ? payload(job) : null;
  }

  return { start, pause, resume, cancel, listResumable, inspectPartial, dispose, getUpdate };
}
