import { desktopOwner, desktopScope, reconnectDesktopGateway, withDesktopControl } from './independent-gateway.mjs';
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGatewayChildEnv, validateDesktopAuthToken } from "./gateway-env.mjs";
import { gatewayLoginStorageError, gatewayStartupExitError } from './gateway-startup-failure.mjs';
import { createGatewayDiagnostics } from './gateway-diagnostics.mjs';
import { loadStoragePaths } from '../src/storage-paths.mjs';
import { GATEWAY_STARTUP_TIMEOUT_MS } from '../shared/gatewayRequestDeadline.js';

const studioRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function gatewayLogin(baseUrl, token, timeoutMs, currentCookie, dataDirectory) {
  const startedAt = performance.now();
  return new Promise((resolveLogin, reject) => {
    const body = new URLSearchParams({ token, ...(currentCookie ? { renewSession: "1" } : {}) }).toString();
    const requestUrl = new URL("/login", baseUrl);
    const loginRequest = request(
      requestUrl,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
          ...(currentCookie ? { cookie: `kcoder_studio_session=${encodeURIComponent(currentCookie)}` } : {}),
        },
      },
      (response) => {
        response.resume();
        if (response.statusCode !== 303) {
          const storageError = response.statusCode === 503
            ? gatewayLoginStorageError(response.headers['x-kcoder-desktop-storage-failure'], dataDirectory) : null;
          reject(storageError || new Error(`KCoder Studio desktop login failed with HTTP ${response.statusCode ?? "unknown"}`));
          return;
        }
        const values = response.headers["set-cookie"] ?? [];
        const cookies = Array.isArray(values) ? values : [values];
        const match = cookies.join("\n").match(/(?:^|\n)kcoder_studio_session=([^;\n]+)/);
        if (!match) {
          reject(new Error("KCoder Studio desktop login did not return a session cookie"));
          return;
        }
        const ttl = Number(response.headers["x-kcoder-session-ttl-ms"]);
        let cookieValue;
        try { cookieValue = decodeURIComponent(match[1]); }
        catch { reject(new Error('KCoder Studio desktop login returned an invalid session cookie')); return; }
        resolveLogin({ cookieValue, elapsedMs: Math.ceil(performance.now() - startedAt),
          ttlMs: Number.isFinite(ttl) && ttl >= 100 ? ttl : 12 * 60 * 60 * 1000 });
      },
    );
    loginRequest.once("error", reject);
    loginRequest.setTimeout(timeoutMs, () => {
      loginRequest.destroy(new Error(`KCoder Studio desktop login timed out after ${timeoutMs}ms`));
    });
    loginRequest.end(body);
  });
}

async function stopChild(child, graceMs = 2_000, viaOwner = false) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (viaOwner && child.connected) {
    // Node emulates SIGTERM by terminating the process on Windows. The
    // inherited private IPC channel lets the Gateway drain its owned Native
    // children and save their turn outcomes before this process exits.
    child.send({ type: 'desktop-gateway-shutdown' }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
  } else child.kill("SIGTERM");
  let timer;
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(null), graceMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
  if (outcome) {
    if (viaOwner && outcome[0] !== 0) throw new Error('Desktop Gateway graceful shutdown was not confirmed');
    return;
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await exited.catch(() => {});
  if (viaOwner) throw new Error('Desktop Gateway graceful shutdown timed out');
}

export async function startGateway(options = {}) {
  const signal = options.signal;
  if (signal?.aborted) throw new Error('KCoder Studio gateway startup cancelled');
  const env = createGatewayChildEnv(options.inheritParentEnv === false ? options.env : { ...process.env, ...options.env });
  const archiveKey = 'KCODER_STUDIO_GATEWAY_MODULE_ARCHIVE_SHA256';
  for (const name of Object.keys(env)) if (name.toUpperCase() === archiveKey) delete env[name];
  if (options.moduleArchiveSha256 !== undefined) {
    if (typeof options.moduleArchiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(options.moduleArchiveSha256)) throw new Error('GATEWAY_MODULE_ARCHIVE_PIN_INVALID');
    env[archiveKey] = options.moduleArchiveSha256;
  }
  // The Gateway now owns Relay startup. Only the Desktop owner's explicit inputs cross this boundary.
  for (const name of ['KCODER_STUDIO_DESKTOP_RELAY_CONFIG_FILE', 'KCODER_STUDIO_DESKTOP_RELAY_REGISTRATION_KEY']) {
    if (typeof options.env?.[name] === 'string') env[name] = options.env[name];
  }
  // Ambient/user env never supplies this native producer's private configuration.
  for (const name of Object.keys(env)) {
    if (["KCODER_NATIVE_OFFICE_BINDING_V1","KCODER_NATIVE_CONNECTIVITY_BINDING_V1","KCODER_NATIVE_COMPONENT_IMAGE_BINDING_V1"].includes(name.toUpperCase())) delete env[name];
  }
  if (options.privateEnvironment !== undefined) {
    const entries = Object.entries(options.privateEnvironment);
    if (entries.some(([name, value]) => !["KCODER_NATIVE_CONNECTIVITY_BINDING_V1","KCODER_NATIVE_COMPONENT_IMAGE_BINDING_V1"].includes(name) || typeof value !== "string" || value.length > 65536 || !/^[A-Za-z0-9_-]+$/.test(value))) throw new Error("Invalid native private environment");
    Object.assign(env, options.privateEnvironment);
  }
  const token = options.token === undefined || options.token === null
    ? randomBytes(32).toString("base64url")
    : validateDesktopAuthToken(options.token);
  const diagnostics = createGatewayDiagnostics({ token, onStdout: options.onStdout, onStderr: options.onStderr });
  const nodeBinary = options.nodeBinary ?? process.execPath;
  const gatewayScript = options.gatewayScript ?? resolve(studioRoot, "dev-server.mjs");
  const cwd = options.cwd ?? studioRoot;
  const paths = await loadStoragePaths({ env, cwd, consumer: 'gateway' });
  const dataDirectory = paths.gatewayRoot;
  const supported = process.platform === 'linux' ||
    (process.platform === 'darwin' && env.KCODER_STUDIO_MACOS_BACKGROUND_PILOT === '1') ||
    (process.platform === 'win32' && env.KCODER_STUDIO_WINDOWS_BACKGROUND_PILOT === '1');
  let independent = options.ownedShutdown &&
    env.KCODER_STUDIO_DESKTOP_HOST === '1' && options.independent;
  for (const key of Object.keys(env))
    if (key.toUpperCase() === 'KCODER_STUDIO_DESKTOP_CONTROL') delete env[key];
  if (independent) {
    const scope = supported
      ? await desktopScope({ options, paths, env, cwd, nodeBinary, gatewayScript, studioRoot })
      : desktopOwner(paths);
    const previous = await reconnectDesktopGateway({ root: dataDirectory, scope, decide: independent.decide, signal });
    if (previous !== undefined) return previous;
    // A profile-only identity can revoke an older grant when this launch
    // lacks a stable Native image. It cannot issue a new background grant.
    independent = scope.includes('.');
    if (independent) env.KCODER_STUDIO_DESKTOP_CONTROL = scope;
  }
  if (signal?.aborted) throw new Error('KCoder Studio gateway startup cancelled');
  const child = spawn(nodeBinary, [gatewayScript], {
    cwd, detached: Boolean(independent),
    env: {
      ...env,
      ELECTRON_RUN_AS_NODE: "1",
      KCODER_STUDIO_HOST: "127.0.0.1",
      KCODER_STUDIO_PORT: String(options.port ?? 0),
      KCODER_STUDIO_DESKTOP_PORT_FALLBACK: options.ownedShutdown && options.allowPortFallback ? "1" : "0",
      KCODER_STUDIO_AUTH_TOKEN: token,
      KCODER_STUDIO_ALLOWED_HOSTS: "127.0.0.1,localhost,::1",
    },
    stdio: options.workspaceTrust || options.ownedShutdown ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const exit = new Promise((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  let rejectCancellation;
  const cancelled = new Promise((_, reject) => { rejectCancellation = reject; });
  const onAbort = () => rejectCancellation(new Error('KCoder Studio gateway startup cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  let stderr = "";
  let forwardStderr = false;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-16_384);
    if (forwardStderr) diagnostics.stderr.write(chunk);
  });
  child.stdout.setEncoding("utf8");

  const ready = new Promise((resolveReady, reject) => {
    let output = "";
    const onData = (chunk) => {
      diagnostics.stdout.write(chunk);
      if (forwardStderr) return;
      output = `${output}${chunk}`.slice(-16_384);
      const match = output.match(/KCoder Studio: (http:\/\/[^\s]+)(?=\s)/);
      if (!match) return;
      let url;
      try { url = new URL(match[1]); }
      catch { reject(new Error('Desktop gateway reported an invalid readiness URL')); return; }
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) {
        reject(new Error('Desktop gateway reported a non-loopback URL'));
        return;
      }
      forwardStderr = true;
      if (stderr) diagnostics.stderr.write(stderr);
      resolveReady(url.origin);
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const error = gatewayStartupExitError({ code, signal, stderr: diagnostics.redact(stderr), dataDirectory });
      if (!forwardStderr && stderr) diagnostics.stderr.write(error.code === 'MOBILE_DEVICE_STORAGE_UNAVAILABLE' ? `${error.message}\n` : stderr);
      reject(error);
    });
  });

  child.once('close', () => { diagnostics.stdout.flush(); diagnostics.stderr.flush(); });

  const timeoutMs = options.timeoutMs ?? GATEWAY_STARTUP_TIMEOUT_MS;
  let timeout;
  try {
    const baseUrl = await Promise.race([
      ready,
      cancelled,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`KCoder Studio gateway did not start within ${timeoutMs}ms`)), timeoutMs);
        timeout.unref?.();
      }),
    ]);
    let authentication = await Promise.race([gatewayLogin(
      baseUrl,
      token,
      options.loginTimeoutMs ?? timeoutMs,
      undefined,
      dataDirectory,
    ), cancelled]);
    if (env.KCODER_STUDIO_DESKTOP_HOST === '1') {
      // Keep this host observation out of the child's incremental redaction stream.
      const line = JSON.stringify({ event: 'gateway-startup', phase: 'desktop_login',
        status: 'completed', elapsedMs: authentication.elapsedMs }) + '\n';
      try { Promise.resolve(options.onStderr?.(line)).catch(() => {}); } catch { /* Optional timing only. */ }
    }
    let renewing;
    let stopping;
    const gateway = {
      baseUrl,
      get cookieValue() { return authentication.cookieValue; },
      get sessionTtlMs() { return authentication.ttlMs; },
      // Reserve observed private-store latency before the next renewal deadline.
      get sessionRenewalDelayMs() { return Math.max(50, Math.floor(authentication.ttlMs / 2) - authentication.elapsedMs); },
      renewSession() {
        renewing ??= gatewayLogin(baseUrl, token, options.loginTimeoutMs ?? timeoutMs, authentication.cookieValue, dataDirectory)
          .then(value => { authentication = value; })
          .finally(() => { renewing = null; });
        return renewing;
      },
      workspaceTrust: options.workspaceTrust ? (operation, params) => new Promise((resolve, reject) => {
        const id = randomBytes(16).toString('hex');
        const done = (error, value) => {
          clearTimeout(timer);
          child.off('message', receive);
          child.off('exit', exited);
          if (error) reject(error); else resolve(value);
        };
        const exited = () => done(new Error('Workspace trust service disconnected'));
        const receive = message => {
          if (message?.type !== 'group-workspace-trust-result' || message.id !== id) return;
          done(message.ok ? null : new Error('Workspace trust request failed'), message.result);
        };
        const timer = setTimeout(exited, 15000);
        child.on('message', receive);
        child.once('exit', exited);
        child.send({ type: 'group-workspace-trust', id, operation, params }, error => { if (error) done(error); });
      }) : undefined,
      pid: child.pid,
      getRecentLogs: () => diagnostics.stdout.snapshot() + diagnostics.stderr.snapshot(),
      exit,
      stop: () => stopping ??= stopChild(child, options.stopGraceMs, options.ownedShutdown),
    };
    return independent ? withDesktopControl(child, gateway) : gateway;
  } catch (error) {
    try { await stopChild(child, options.ownedShutdown ? undefined : options.stopGraceMs); }
    catch (cleanupError) {
      try { Object.defineProperty(error, 'cleanupError', { value: cleanupError }); } catch {}
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
