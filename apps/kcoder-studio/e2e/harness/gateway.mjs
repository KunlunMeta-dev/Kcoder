import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { appRoot, repoRoot, waitFor } from "./run-context.mjs";
import { readWindowsCurrentIdentity } from "../../src/windows-current-identity.mjs";
import { captureOwnedRedactedStderr } from "./owned-redacted-stderr.mjs";

export async function startGateway(context, options = {}) {
  if (options.uid !== undefined || options.gid !== undefined) {
    if (process.platform !== 'linux' || !Number.isSafeInteger(options.uid) || options.uid <= 0
      || !Number.isSafeInteger(options.gid) || options.gid < 0) throw new Error('Invalid isolated Gateway UID/GID');
  }
  const label = options.label || "gateway";
  const host = options.host || "127.0.0.1";
  const hasGatewayLocation = options.gatewayRoot !== undefined || options.cwd !== undefined;
  const gatewayRoot = resolve(options.gatewayRoot || appRoot);
  const cwd = resolve(options.cwd || gatewayRoot);
  const scriptPath = resolve(gatewayRoot, "dev-server.mjs");
  const authToken = options.authToken ?? (options.auth ? randomBytes(24).toString("base64url") : "");
  if (authToken) context.registerSecret(authToken);
  const overrides = {
    NODE_ENV: 'test',
    // Upload tests must provide their own receiver through options.env.
    KCODER_TRAINING_UPLOAD_URL: 'disabled-for-test',
    KCODER_STUDIO_HOST: host,
    KCODER_STUDIO_PORT: String(options.port ?? 0),
    KCODER_STUDIO_KCODER_BIN: options.kcoderBin || process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder"),
    KCODER_STUDIO_WORKSPACE: options.workspace,
    KCODER_STUDIO_WEB_ROOT: process.env.KCODER_E2E_RENDERER_ROOT,
    KCODER_STUDIO_SERVERS_FILE: options.serversFile,
    KCODER_STUDIO_SERVERS_STORE: options.serversStore,
    KCODER_STUDIO_AUTH_TOKEN: authToken,
    KCODER_STUDIO_TEST_DISABLE_AUTH: authToken ? '' : '1',
    KCODER_STUDIO_ALLOWED_HOSTS: options.allowedHosts || "127.0.0.1,localhost,::1",
    ...options.env,
  };
  for (const [name, value] of Object.entries(options.env || {})) {
    if (/(?:api[_-]?key|auth(?:entication)?[_-]?token|secret|password|credential|token(?!s))/i.test(name)
      && value) {
      context.registerSecret(String(value));
    }
  }
  if (process.platform === "win32") {
    // Native validates the Windows Known Folder. Keep the account identity
    // consistent and explicitly isolate storage under this run's private state.
    const { userProfile } = await readWindowsCurrentIdentity();
    const profile = overrides.KCODER_CONFIG_DIR ?? overrides.KCODER_HOME ?? context.pathInState("config");
    overrides.KCODER_CONFIG_DIR ??= profile;
    overrides.KCODER_HOME ??= profile;
    overrides.KCODER_CACHE_DIR ??= resolve(profile, "tmp");
    overrides.KCODER_STUDIO_DATA_DIR ??= overrides.KCODER_STUDIO_SERVERS_STORE
      ? resolve(overrides.KCODER_STUDIO_SERVERS_STORE, "..") : context.pathInState("gateway-data");
    overrides.KCODER_STUDIO_DESKTOP_USER_DATA_DIR ??= context.pathInState("desktop-data");
    overrides.APPDATA ??= context.pathInState("home", "AppData", "Roaming");
    overrides.LOCALAPPDATA ??= context.pathInState("home", "AppData", "Local");
    overrides.HOME ??= userProfile;
    overrides.USERPROFILE ??= userProfile;
  }
  const env = context.isolatedEnvironment(overrides, options.passEnv || []);
  if (env.HOME === context.pathInState('home')) await mkdir(env.HOME, { recursive: true, mode: 0o700 });
  if (options.dropSaveReply) {
    env.KCODER_E2E_DROP_SAVE_REPLY = '1';
    env.KCODER_E2E_SAVE_REPLY_FAULT_EVIDENCE = context.pathInArtifacts('save-reply-fault.json');
  }
  if (options.dropSteerReply) {
    env.KCODER_E2E_DROP_STEER_REPLY = '1';
    env.KCODER_E2E_STEER_REPLY_FAULT_EVIDENCE = context.pathInArtifacts('steer-reply-fault.json');
  }
  if (options.delayCancelReply) {
    env.KCODER_E2E_DELAY_CANCEL_REPLY = '1';
    env.KCODER_E2E_CANCEL_REPLY_EVIDENCE = context.pathInArtifacts('cancel-reply-fault.json');
  }
  if (options.delayWorkspaceFileReply) {
    env.KCODER_E2E_DELAY_WORKSPACE_FILE_REPLY = '1';
    env.KCODER_E2E_WORKSPACE_FILE_REPLY_EVIDENCE = context.pathInArtifacts('workspace-file-reply-delay.json');
    env.KCODER_E2E_WORKSPACE_FILE_REPLY_RELEASE = context.pathInArtifacts('workspace-file-reply-release');
  }
  if (options.uiReceiptFault) {
    env.KCODER_E2E_UI_RECEIPT_FAULT = '1';
    env.KCODER_E2E_UI_RECEIPT_DIRECTORY = context.artifactsDir;
  }
  if (options.nativeRemoteDisconnectFault) {
    env.KCODER_E2E_NATIVE_REMOTE_DISCONNECT = '1';
    env.KCODER_E2E_NATIVE_REMOTE_DISCONNECT_KIND = options.nativeRemoteDisconnectFault.kind || 'completion';
    env.KCODER_E2E_NATIVE_REMOTE_DISCONNECT_DIRECTORY = options.nativeRemoteDisconnectFault.directory;
  }
  if (options.peerNotificationDiagnostics) env.KCODER_E2E_PEER_NOTICE_DIAGNOSTICS_FILE = context.pathInArtifacts('peer-notification-diagnostics.json');
  const nodeArgs = [
    ...(options.peerNotificationDiagnostics ? ['--import', new URL('./peer-notification-observer.mjs', import.meta.url).href] : []),
    ...(options.dropSaveReply ? ['--import', new URL('./save-reply-fault.mjs', import.meta.url).href] : []),
    ...(options.dropSteerReply ? ['--import', new URL('./steer-reply-fault.mjs', import.meta.url).href] : []),
    ...(options.delayCancelReply ? ['--import', new URL('./cancel-reply-fault.mjs', import.meta.url).href] : []),
    ...(options.delayWorkspaceFileReply ? ['--import', new URL('./workspace-file-reply-delay.mjs', import.meta.url).href] : []),
    ...(options.uiReceiptFault ? ['--import', new URL('./ui-receipt-fault.mjs', import.meta.url).href] : []),
    ...(options.nativeRemoteDisconnectFault ? ['--import', new URL('./remote-native-disconnect-fault.mjs', import.meta.url).href] : []),
    hasGatewayLocation ? scriptPath : 'dev-server.mjs',
  ];
  const child = context.spawnOwned(label, process.execPath, nodeArgs, {
    cwd,
    env,
    ...(options.uid === undefined ? {} : { uid: options.uid, gid: options.gid }),
  });
  // Subscribe before the first await so preload diagnostics cannot precede the owned capture.
  const stderrDiagnostics = options.redactedStderrDiagnostics
    ? captureOwnedRedactedStderr(context, label, options.redactedStderrDiagnostics === true ? {} : options.redactedStderrDiagnostics)
    : null;
  const logPath = resolve(context.logsDir, `${safeSlug(label)}.log`);
  const port = await waitFor(async () => {
    const log = await readFile(logPath, "utf8").catch(() => "");
    const match = log.match(/KCoder Studio: http:\/\/(?:\[[^\]\s]+\]|[^:\s]+):(\d+)/);
    if (child.exitCode !== null) throw new Error(`gateway exited with code ${child.exitCode}; inspect ${logPath}`);
    return match ? Number(match[1]) : null;
  }, options.startTimeoutMs || 60_000, "gateway startup", 50, context.abortSignal);
  context.registerPort(label, port);
  const connectHost = host === '::' ? '[::1]' : host === '0.0.0.0' ? '127.0.0.1'
    : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return {
    child,
    port,
    host,
    baseUrl: `http://${connectHost}:${port}`,
    wsUrl: `ws://${connectHost}:${port}`,
    authToken,
    logPath,
    gatewayRoot,
    cwd,
    scriptPath,
    scriptArgIndex: nodeArgs.length,
    stderrDiagnostics,
  };
}

export async function waitForGatewayRpcToken(context, gateway, options = {}) {
  const token = await waitFor(async () => {
    const response = await fetch(gateway.baseUrl, {
      redirect: "manual",
      headers: { accept: "text/html", ...options.headers },
    }).catch(() => null);
    if (!response || response.status !== 200) return null;
    const html = await response.text();
    const value = html.match(/name="kcoder-rpc-token" content="([^"]+)"/)?.[1];
    if (!value || (options.expectedToken && value !== options.expectedToken)) return null;
    return value;
  }, options.timeoutMs || 15_000, "gateway HTTP readiness and RPC token injection", 50, context.abortSignal);
  context.registerSecret(token);
  return token;
}

function safeSlug(value) {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "gateway";
}
