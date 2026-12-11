// Lifecycle of one llama-server process: port allocation, owned spawn, run record,
// bounded log tee, /health readiness, context and speculative state verification and stop.
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import * as nodeHttp from 'node:http';
import * as nodeNet from 'node:net';
import { join } from 'node:path';
import { buildLlamaServerLaunch, assertModelId } from './launch-args.mjs';
import { classifyLlamaFailure, createLineSplitter, isBindFailure, redactLine } from './llama-output.mjs';
import { spawnOwnedProcess } from './owned-process.mjs';
import { removeRunRecord, writeRunRecord } from './orphan-records.mjs';
import { abortError, localModelError } from './process-errors.mjs';

export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOGS_KEPT_PER_MODEL = 3;
export const LOG_TAIL_LINES = 200;
const LOG_TRUNCATED_MARKER = '[kcoder] log truncated at 5 MiB; further output is not written\n';
const MAX_PROBE_RESPONSE_BYTES = 1024 * 1024;

/** Allocates a loopback port with listen(0) + close (TOCTOU is handled by bind retries). */
export function allocateLoopbackPort({ net = nodeNet } = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Deletes this model's older `<modelId>-<32 hex>.log` files beyond the newest `keep`. */
export async function pruneModelLogs({ fs = nodeFs, logsDir, modelId, keep = LOGS_KEPT_PER_MODEL, current = null }) {
  assertModelId(modelId);
  const pattern = new RegExp(`^${escapeRegExp(modelId)}-[0-9a-f]{32}\\.log$`);
  let names;
  try { names = await fs.readdir(logsDir); } catch { return []; }
  const entries = [];
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const stat = await fs.lstat(join(logsDir, name)).catch(() => null);
    if (stat?.isFile()) entries.push({ name, mtimeMs: stat.mtimeMs });
  }
  entries.sort((a, b) => (b.name === current) - (a.name === current) || b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const removed = [];
  for (const entry of entries.slice(keep)) {
    if (entry.name === current) continue;
    await fs.unlink(join(logsDir, entry.name)).then(() => removed.push(entry.name), () => {});
  }
  return removed;
}

async function openInstanceLog({ fs, logsDir, modelId, launchNonce, maxBytes, keep, home }) {
  await fs.mkdir(logsDir, { recursive: true, mode: 0o700 });
  const name = `${modelId}-${launchNonce}.log`;
  const path = join(logsDir, name);
  const handle = await fs.open(path, 'wx', 0o600);
  await pruneModelLogs({ fs, logsDir, modelId, keep, current: name });
  const ring = [];
  const splitters = { stdout: createLineSplitter(), stderr: createLineSplitter() };
  let written = 0;
  let truncated = false;
  let closed = false;
  let chain = Promise.resolve();
  const enqueue = text => {
    if (closed || truncated || !text) return;
    const bytes = Buffer.byteLength(text);
    if (written + bytes > maxBytes) {
      truncated = true;
      chain = chain.then(() => handle.write(LOG_TRUNCATED_MARKER)).catch(() => {});
      return;
    }
    written += bytes;
    chain = chain.then(() => handle.write(text)).catch(() => {});
  };
  const accept = lines => {
    if (lines.length === 0) return;
    let text = '';
    for (const line of lines) {
      // The file keeps local paths for the user; the ring (diagnostics) also hides home.
      text += `${redactLine(line)}\n`;
      ring.push(redactLine(line, { home }));
      if (ring.length > LOG_TAIL_LINES) ring.shift();
    }
    enqueue(text);
  };
  return {
    path,
    write(stream, chunk) { if (!closed) accept(splitters[stream].push(chunk)); },
    flush() { for (const splitter of Object.values(splitters)) accept(splitter.flush()); },
    tail: () => ring.slice(),
    async close() {
      if (closed) return chain;
      this.flush();
      closed = true;
      chain = chain.then(() => handle.close()).catch(() => {});
      return chain;
    },
  };
}

function httpRequest(http, { port, path, headers = {}, timeoutMs = 2_000 }) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers, agent: false }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_PROBE_RESPONSE_BYTES) { request.destroy(new Error('response too large')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('request timed out')));
    request.on('error', reject);
    request.end();
  });
}

async function readStartupJson(http, { port, path, internalKey }) {
  const response = await httpRequest(http, { port, path, headers: { authorization: `Bearer ${internalKey}` }, timeoutMs: 5_000 }).catch(() => null);
  if (response?.status !== 200) return null;
  try { return JSON.parse(response.body); } catch { return null; }
}

function delay(ms, timers, signal) {
  return new Promise(resolve => {
    const timer = timers.setTimeout(done, Math.max(0, ms));
    function done() { timers.clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function waitForHealth({ http, port, exitState, deadline, signal, timers, now }) {
  let wait = 250;
  for (;;) {
    if (signal?.aborted) return { kind: 'aborted' };
    if (exitState.exit) return { kind: 'exit' };
    const response = await httpRequest(http, { port, path: '/health', timeoutMs: 2_000 }).catch(() => null);
    if (response?.status === 200) return { kind: 'ready' };
    if (exitState.exit) return { kind: 'exit' };
    const remaining = deadline - now();
    if (remaining <= 0) return { kind: 'timeout' };
    await Promise.race([delay(Math.min(wait, remaining), timers, signal), exitState.promise]);
    wait = Math.min(1_000, Math.round(wait * 1.5));
  }
}

function fail(code, detail, attempt) {
  return localModelError(code, detail, {
    action: code === 'LOCAL_MODEL_CONTEXT_MISMATCH' ? null : 'view-log',
    extra: { logTail: attempt.log?.tail() ?? [], launchArgs: attempt.launchArgs ?? null, lastExit: attempt.lastExit ?? null, logPath: attempt.log?.path ?? null },
  });
}

/**
 * Starts one llama-server and resolves when it is healthy and its context verified.
 * `launch` is the buildLlamaServerLaunch input without `port`/`internalKey`.
 * Rejects with a coded LocalModel error carrying `{ logTail, launchArgs, lastExit, logPath }`.
 */
export async function startLlamaInstance({
  launch, buildLaunch = buildLlamaServerLaunch, allocatePort = allocateLoopbackPort,
  spawnOwned = spawnOwnedProcess, spawnOptions = {}, http = nodeHttp, fs = nodeFs, logsDir, runDir,
  modelId, loadTimeoutMs = 600_000, expectedContextTokens, onState = () => {}, now = () => Date.now(),
  timers = globalThis, home = null, maxBindAttempts = 3, signal = null, logMaxBytes = LOG_MAX_BYTES,
  keepLogs = LOGS_KEPT_PER_MODEL,
} = {}) {
  assertModelId(modelId);
  if (launch?.modelId !== undefined && launch.modelId !== modelId) throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'model id mismatch');
  if (!Number.isSafeInteger(expectedContextTokens) || expectedContextTokens < 1) {
    throw localModelError('LOCAL_MODEL_INVALID_REQUEST', 'expected context tokens required');
  }
  const deadline = now() + loadTimeoutMs;
  for (let attemptNumber = 1; ; attemptNumber += 1) {
    if (signal?.aborted) throw abortError();
    const result = await launchAttempt({
      attemptNumber, launch, buildLaunch, allocatePort, spawnOwned, spawnOptions, http, fs, logsDir, runDir,
      modelId, deadline, loadTimeoutMs, expectedContextTokens, onState, now, timers, home, signal, logMaxBytes, keepLogs,
    });
    if (result.retryBind && attemptNumber < maxBindAttempts) continue;
    if (result.error) throw result.error;
    return result.handle;
  }
}

async function launchAttempt(options) {
  const { attemptNumber, launch, buildLaunch, allocatePort, spawnOwned, spawnOptions, http, fs, logsDir, runDir,
    modelId, deadline, loadTimeoutMs, expectedContextTokens, onState, now, timers, home, signal, logMaxBytes, keepLogs } = options;
  const port = await allocatePort();
  const internalKey = randomBytes(32).toString('base64url');
  const launchNonce = randomBytes(16).toString('hex');
  const spec = buildLaunch({ ...launch, modelId, port, internalKey });
  const attempt = { launchArgs: spec.args.slice(), lastExit: null, log: null };
  attempt.log = await openInstanceLog({ fs, logsDir, modelId, launchNonce, maxBytes: logMaxBytes, keep: keepLogs, home });
  let recordWritten = false;
  let proc;
  try {
    proc = await spawnOwned({
      ...spawnOptions,
      platform: spawnOptions.platform ?? launch.platform,
      command: spec.command, args: spec.args, env: spec.env, cwd: spec.cwd,
      onStdout: chunk => attempt.log.write('stdout', chunk),
      onStderr: chunk => attempt.log.write('stderr', chunk),
      beforeStart: async identity => {
        await writeRunRecord({ runDir, fs, record: { ...identity, port, modelId, launchNonce, createdAt: new Date(now()).toISOString() } });
        recordWritten = true;
      },
    });
  } catch (error) {
    if (recordWritten) await removeRunRecord({ runDir, launchNonce, fs }).catch(() => {});
    await attempt.log.close();
    if (error?.code?.startsWith?.('LOCAL_MODEL_')) {
      return { error: Object.assign(error, { logTail: attempt.log.tail(), launchArgs: attempt.launchArgs, logPath: attempt.log.path }) };
    }
    return { error: fail('LOCAL_MODEL_START_FAILED', error?.message ?? 'spawn failed', attempt) };
  }
  const exitState = { exit: null };
  exitState.promise = proc.exited.then(async exit => {
    exitState.exit = exit;
    attempt.lastExit = { code: exit.code, signal: exit.signal, at: new Date(now()).toISOString() };
    await attempt.log.close();
    await removeRunRecord({ runDir, launchNonce, fs }).catch(() => {});
    return exit;
  });
  onState({ phase: 'loading', attempt: attemptNumber, port, pid: proc.pid });
  const stopOwned = async graceMs => {
    const result = await proc.stop({ graceMs });
    if (result.confirmed) await exitState.promise;
    return result;
  };
  function retainUnconfirmedStop(error, stopped) {
    error.stopConfirmed = stopped.confirmed;
    if (!stopped.confirmed) {
      error.unconfirmedInstance = { exited: exitState.promise, stop: ({ graceMs }) => stopOwned(graceMs) };
    }
    return { error };
  }
  const stopAfterFailedReadiness = () => stopOwned(2_000).catch(() => ({ confirmed: false }));

  const waited = await waitForHealth({ http, port, exitState, deadline, signal, timers, now });
  if (waited.kind === 'aborted') {
    return retainUnconfirmedStop(abortError(), await stopAfterFailedReadiness());
  }
  if (waited.kind === 'timeout') {
    const stopped = await stopAfterFailedReadiness();
    return retainUnconfirmedStop(fail('LOCAL_MODEL_LOAD_TIMEOUT', `not healthy within ${Math.round(loadTimeoutMs / 1000)}s`, attempt), stopped);
  }
  if (waited.kind === 'exit') {
    await exitState.promise;
    const lines = attempt.log.tail();
    if (isBindFailure(lines)) {
      return { retryBind: true, error: fail('LOCAL_MODEL_START_FAILED', `could not bind port ${port}`, attempt) };
    }
    const classified = classifyLlamaFailure(lines, { exitCode: exitState.exit.code });
    const detail = classified?.detail ?? `exit ${exitState.exit.code ?? exitState.exit.signal}`;
    return { error: fail(classified?.code ?? 'LOCAL_MODEL_START_FAILED', detail, attempt) };
  }

  const props = await readStartupJson(http, { port, path: '/props', internalKey });
  const actual = props?.default_generation_settings?.n_ctx;
  if (signal?.aborted) return retainUnconfirmedStop(abortError(), await stopAfterFailedReadiness());
  if (!Number.isSafeInteger(actual) || actual <= 0) {
    const stopped = await stopAfterFailedReadiness();
    return retainUnconfirmedStop(fail('LOCAL_MODEL_START_FAILED', 'context size unavailable from /props', attempt), stopped);
  }
  if (actual < expectedContextTokens) {
    const stopped = await stopAfterFailedReadiness();
    return retainUnconfirmedStop(fail('LOCAL_MODEL_CONTEXT_MISMATCH', `actual ${actual} < declared ${expectedContextTokens}`, attempt), stopped);
  }

  const speculativeDecoding = launch.speculativeDecoding ?? 'none';
  if (speculativeDecoding !== 'none') {
    // The requested parameters can survive an upstream fallback. /slots exposes the actual speculator.
    const slots = await readStartupJson(http, { port, path: '/slots', internalKey });
    if (signal?.aborted) return retainUnconfirmedStop(abortError(), await stopAfterFailedReadiness());
    if (!Array.isArray(slots) || slots.length === 0 || !slots.every(slot => slot?.speculative === true)) {
      const stopped = await stopAfterFailedReadiness();
      return retainUnconfirmedStop(fail('LOCAL_MODEL_SPECULATIVE_UNAVAILABLE', speculativeDecoding, attempt), stopped);
    }
  }

  const startedAt = new Date(now()).toISOString();
  onState({ phase: 'ready', attempt: attemptNumber, port, pid: proc.pid });
  return {
    handle: {
      modelId, port, internalKey, pid: proc.pid, launchNonce, startedAt, contextTokens: actual, speculativeDecoding,
      identity: proc.identity, supervised: proc.supervised === true,
      exited: exitState.promise,
      stop: ({ graceMs = 5_000 } = {}) => stopOwned(graceMs),
      logTail: () => attempt.log.tail(),
      lastExit: () => attempt.lastExit,
      launchArgs: attempt.launchArgs.slice(),
      logPath: attempt.log.path,
      healthCheck: async ({ timeoutMs = 3_000 } = {}) => {
        if (exitState.exit) return false;
        const response = await httpRequest(http, { port, path: '/health', timeoutMs }).catch(() => null);
        return response?.status === 200;
      },
    },
  };
}
