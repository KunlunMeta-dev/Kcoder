import { nativeComponentImageEnvironmentKey } from './integrations/native-component-image.mjs';
import { nativeConnectivityEnvironmentKey, nativeConnectivitySpawnEnvironment } from './integrations/connectivity/resource-host.mjs';
import { captureNativeOfficeStartupConfiguration, nativeOfficeEnvironmentKey, nativeOfficeSpawnEnvironment } from './integrations/office/resource-host.mjs';
import { readFile } from "node:fs/promises";
import { resolve, posix, win32 } from "node:path";
import { remoteTargetPlatform, validateRemoteExecutable, validateRemoteWorkspace, remoteSshCommand } from './remotes/ssh-launch.mjs';
import { peerSshLaunchArguments } from './remotes/peer-ssh-transport.mjs';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_HOST = /^[a-zA-Z0-9][a-zA-Z0-9.:%_-]{0,252}$/;
const SAFE_COMMAND = /^[a-zA-Z0-9_./-]+$/;
const launchOrigins = new WeakMap();
const rememberLaunchOrigin = (server, explicit) => { launchOrigins.set(server, explicit ? 'target_explicit' : 'gateway_default'); return server; };
export const serverLaunchOrigin = server => launchOrigins.get(server) ?? 'unknown';

export async function loadServers({
  env = process.env,
  repoRoot,
  appServerBin,
  workspace,
  chromiumBin,
  chromiumNoSandbox,
  platform = process.platform,
}) {
  let raw;
  const serversStore = env.KCODER_STUDIO_SERVERS_STORE;
  const inlineServers = env.KCODER_STUDIO_SERVERS;
  const serversFile = env.KCODER_STUDIO_SERVERS_FILE;
  if (serversStore) {
    try {
      raw = JSON.parse(await readFile(resolve(serversStore), "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (!raw) {
    if (inlineServers) raw = JSON.parse(inlineServers);
    else if (serversFile) {
      raw = JSON.parse(await readFile(resolve(serversFile), "utf8"));
    } else {
      raw = [{ id: "local", label: "当前计算机", labelKey: "currentComputer", transport: "local" }];
    }
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) throw new Error("servers configuration must contain 1-32 entries");
  const seen = new Set();
  return raw.map((entry) => {
    const server = normalizeServer(entry, {
      repoRoot,
      appServerBin,
      workspace,
      chromiumBin,
      chromiumNoSandbox,
      platform,
    });
    if (seen.has(server.id)) throw new Error(`duplicate server id: ${server.id}`);
    seen.add(server.id);
    return server;
  });
}

export function normalizeServer(entry, defaults) {
  const localPaths = defaults.platform === "win32" || (!defaults.platform && process.platform === "win32") ? win32 : posix;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("server entry must be an object");
  const id = requiredString(entry.id, "server id");
  if (!SAFE_ID.test(id)) throw new Error(`invalid server id: ${id}`);
  const label = requiredString(entry.label, `label for ${id}`, 80);
  const runtime = entry.runtime || "kcoder";
  if (runtime !== "kcoder") throw new Error(`unsupported runtime for ${id}: ${runtime}`);
  const transport = entry.transport || "ssh";
  if (transport !== "local" && transport !== "ssh") throw new Error(`invalid transport for ${id}`);
  const labelKey = entry.labelKey === "currentComputer" && transport === "local"
    ? "currentComputer" : undefined;
  let security;
  if (entry.security !== undefined) {
    const value = entry.security;
    const identity = value?.identity;
    if (transport !== 'ssh' || !value || typeof value !== 'object' || Object.keys(value).some(key => key !== 'identity') ||
        !identity || typeof identity !== 'object' || Array.isArray(identity) || Object.keys(identity).some(key => !['mode', 'username'].includes(key)) ||
        identity.mode !== 'kcoder-account' ||
        (identity.username !== undefined && (typeof identity.username !== 'string' || !/^[a-z][a-z0-9_.-]{1,31}$/.test(identity.username)))) {
      throw new Error('invalid KCoder account identity configuration');
    }
    if (entry.settingsFile || entry.profile || entry.chromiumBin || entry.chromiumNoSandbox) {
      throw new Error('KCoder account targets manage runtime settings inside the authenticated account');
    }
    // The stored username is only a "last used" hint for the login form; the
    // authenticated identity is decided per login context, never by the
    // connection configuration.
    security = { identity: { mode: 'kcoder-account', ...(identity.username ? { username: identity.username } : {}) } };
  }
  const description = optionalString(entry.description, 120) || `${transport === "local" ? "本机" : "SSH"} KCoder app-server`;
  const profile = optionalString(entry.profile, 64);
  if (profile && !SAFE_ID.test(profile)) throw new Error(`invalid provider profile: ${profile}`);
  const chromiumBin = optionalString(entry.chromiumBin, 512)
    || (transport === "local" ? optionalString(defaults.chromiumBin, 512) : undefined);
  if (chromiumBin && !(transport === "local" ? safeLocalExecutable(chromiumBin, localPaths) : SAFE_COMMAND.test(chromiumBin))) throw new Error(`invalid Chromium command for ${id}`);
  const configuredChromiumNoSandbox = entry.chromiumNoSandbox === undefined
    ? undefined
    : optionalBoolean(entry.chromiumNoSandbox, `chromiumNoSandbox for ${id}`);
  const chromiumNoSandbox = configuredChromiumNoSandbox ?? (transport === "local" ? defaults.chromiumNoSandbox : undefined);
  if (transport === "local") {
    const command = optionalString(entry.command, 512) || defaults.appServerBin;
    if (!safeLocalExecutable(command, localPaths)) throw new Error(`invalid local command for ${id}`);
    const configuredWorkspace = optionalString(entry.workspace, 2048)
      || optionalString(entry.workspacePath, 2048);
    if (configuredWorkspace && !localPaths.isAbsolute(configuredWorkspace)) throw new Error(`local workspace must be absolute for ${id}`);
    const cwd = localPaths.resolve(configuredWorkspace || defaults.workspace);
    const settingsFile = entry.settingsFile ? localPaths.resolve(optionalString(entry.settingsFile, 2048)) : undefined;
    return rememberLaunchOrigin({ id, label, ...(labelKey ? { labelKey } : {}), description, runtime, transport, command, cwd, settingsFile, profile, chromiumBin, chromiumNoSandbox }, Boolean(entry.command));
  }

  const host = requiredString(entry.host, `host for ${id}`, 253);
  const remotePlatform = entry.remotePlatform === undefined ? undefined : remoteTargetPlatform(entry.remotePlatform);
  const windowsRemote = remotePlatform === 'windows';
  if (windowsRemote && security) throw new Error('Windows account-entry targets are not supported');
  if (!SAFE_HOST.test(host) || host.startsWith("-")) throw new Error(`invalid SSH host for ${id}`);
  const user = optionalString(entry.user, 64);
  if (user && !/^[a-zA-Z0-9._-]+$/.test(user)) throw new Error(`invalid SSH user for ${id}`);
  const port = entry.port === undefined ? undefined : Number(entry.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error(`invalid SSH port for ${id}`);
  const command = security ? 'kcoder-account' : optionalString(entry.command, 512) || "kcoder";
  if (windowsRemote) validateRemoteExecutable(command, remotePlatform);
  else if (!SAFE_COMMAND.test(command)) throw new Error(`invalid remote command for ${id}`);
  const remoteCwd = optionalString(entry.workspace, 2048)
    || optionalString(entry.workspacePath, 2048);
  if (windowsRemote && remoteCwd) validateRemoteWorkspace(remoteCwd, remotePlatform);
  else {
    if (remoteCwd && !security && !SAFE_COMMAND.test(remoteCwd)) throw new Error(`invalid remote workspace for ${id}`);
    if (remoteCwd && !posix.isAbsolute(remoteCwd)) throw new Error(`remote workspace must be absolute for ${id}`);
  }
  const settingsFile = optionalString(entry.settingsFile, 2048);
  if (windowsRemote && settingsFile) validateRemoteWorkspace(settingsFile, remotePlatform);
  else if (settingsFile && !SAFE_COMMAND.test(settingsFile)) throw new Error(`invalid remote settings file for ${id}`);
  const acceptNewHostKey = optionalBoolean(entry.acceptNewHostKey, `acceptNewHostKey for ${id}`);
  return rememberLaunchOrigin({ id, label, description, runtime, transport, host, user, port, command, remoteCwd, settingsFile, profile, chromiumBin, chromiumNoSandbox, acceptNewHostKey, ...(remotePlatform ? { remotePlatform } : {}), ...(security ? { security } : {}) }, Boolean(entry.command));
}

/**
 * Strip a Win32 namespace prefix from a configured path. `\\?\UNC\` is
 * rewritten to the plain UNC share form; any other `\\?\` verbatim path keeps
 * its body.
 */
export function stripWindowsNamespace(value) {
  if (typeof value !== "string") return value;
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice("\\\\?\\UNC\\".length)}`;
  if (value.startsWith("\\\\?\\")) return value.slice("\\\\?\\".length);
  return value;
}

/**
 * Save-side normalization seam: the desktop host persists entries with
 * `JSON.stringify(values.map(storedServer))`, so this runs immediately before
 * persistence and keeps verbatim spellings out of the stored profile.
 */
export function normalizeServerEntryForSave(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const normalized = { ...entry };
  for (const key of ["cwd", "remoteCwd", "workspace"]) {
    if (typeof normalized[key] === "string") normalized[key] = stripWindowsNamespace(normalized[key]);
  }
  return normalized;
}

export function publicServer(server) {
  return {
    id: server.id,
    label: server.label,
    ...(server.labelKey ? { labelKey: server.labelKey } : {}),
    description: server.description,
    runtime: server.runtime,
    capabilities: runtimeCapabilities(server.runtime),
    transport: server.transport,
    host: server.transport === "ssh" ? server.host : undefined,
    workspacePath: stripWindowsNamespace(
      server.transport === "local" ? server.cwd : server.remoteCwd
    ),
    command: server.command,
    ...(server.security ? { security: server.security } : {}),
    ...(server.profile ? { profile: server.profile } : {}),
    ...(server.settingsFile ? { settingsFile: server.settingsFile } : {}),
    ...(server.chromiumBin ? { chromiumBin: server.chromiumBin } : {}),
    ...(server.chromiumNoSandbox ? { chromiumNoSandbox: true } : {}),
    ...(server.transport === "ssh" ? {
      user: server.user,
      port: server.port,
      acceptNewHostKey: server.acceptNewHostKey,
      ...(server.remotePlatform ? { remotePlatform: server.remotePlatform } : {}),
    } : {}),
  };
}

export function runtimeCapabilities(runtime) {
  if (runtime !== "kcoder") throw new Error(`unsupported runtime capabilities: ${runtime}`);
  return {
    browserSessions: true,
    fileChangesRevert: true,
    terminalSessions: true,
    workspaceFiles: true,
  };
}

export function storedServer(server) {
  const common = {
    id: server.id,
    label: server.label,
    ...(server.labelKey ? { labelKey: server.labelKey } : {}),
    description: server.description,
    runtime: server.runtime,
    transport: server.transport,
    ...(server.security ? { security: server.security } : {}),
  };
  if (server.transport === "local") {
    return normalizeServerEntryForSave({
      ...common,
      command: server.command,
      workspace: server.cwd,
      ...(server.settingsFile ? { settingsFile: server.settingsFile } : {}),
      ...(server.profile ? { profile: server.profile } : {}),
      ...(server.chromiumBin ? { chromiumBin: server.chromiumBin } : {}),
      ...(server.chromiumNoSandbox ? { chromiumNoSandbox: true } : {}),
    });
  }
  return normalizeServerEntryForSave({
    ...common,
    host: server.host,
    ...(server.user ? { user: server.user } : {}),
    ...(server.port ? { port: server.port } : {}),
    command: server.command,
    ...(server.remoteCwd ? { workspace: server.remoteCwd } : {}),
    ...(server.settingsFile ? { settingsFile: server.settingsFile } : {}),
    ...(server.profile ? { profile: server.profile } : {}),
    ...(server.chromiumBin ? { chromiumBin: server.chromiumBin } : {}),
    ...(server.chromiumNoSandbox ? { chromiumNoSandbox: true } : {}),
    ...(server.acceptNewHostKey ? { acceptNewHostKey: true } : {}),
    ...(server.remotePlatform ? { remotePlatform: server.remotePlatform } : {}),
  });
}

export function launchSpec(server, { scenario = "", workspacePath, platform = process.platform, retentionParentV1 = false,
  migrationSourceParentV1 = false, migrationSourceTransferParentLaunchV1 = false, peerSshLaunch } = {}) {
  const windowsRemote = server.transport === 'ssh' && remoteTargetPlatform(server.remotePlatform) === 'windows';
  const paths = windowsRemote || (server.transport !== 'ssh' && platform === 'win32') ? win32 : posix;
  if (scenario && !SAFE_ID.test(scenario)) throw new Error("invalid app-server scenario");
  if (workspacePath !== undefined && (typeof workspacePath !== "string" || workspacePath.length === 0 || workspacePath.length > 2048 || !paths.isAbsolute(workspacePath))) {
    throw new Error("invalid task workspace");
  }
  if (server.transport === "ssh" && workspacePath && !server.security && !windowsRemote && !SAFE_COMMAND.test(workspacePath)) {
    throw new Error("invalid remote task workspace");
  }
  const appArgs = [];
  if (server.security && scenario) throw new Error('scenarios are not allowed through account authentication');
  if (server.settingsFile) appArgs.push("--settings-file", server.settingsFile);
  if (server.profile) appArgs.push("--profile", server.profile);
  const effectiveWorkspace = workspacePath || server.remoteCwd;
  if (effectiveWorkspace) appArgs.push("--cwd", effectiveWorkspace);
  appArgs.push("app-server");
  if (scenario) appArgs.push("--scenario", scenario);
  if (typeof retentionParentV1 !== "boolean") throw new Error("invalid retention parent launch option");
  if (typeof migrationSourceParentV1 !== 'boolean' || typeof migrationSourceTransferParentLaunchV1 !== 'boolean') {
    throw new Error('invalid migration source parent launch option');
  }
  if (migrationSourceParentV1) {
    if (!migrationSourceTransferParentLaunchV1) throw new Error('migration source parent launch was not negotiated');
    if (server.security || retentionParentV1 || server.runtime !== 'kcoder') throw new Error('migration source local parent is not valid for this target');
    // This option belongs only to a dedicated, negotiated migration broker.
    // Ordinary sessions and managed-account launch contracts retain their argv.
    appArgs.push('--migration-source-parent-local-v1');
  }
  if (retentionParentV1 && !server.security) {
    if (server.transport === "local" && platform !== "linux") throw new Error("retention parent unavailable on this platform");
    appArgs.push("--retention-parent-v1", "local-os");
  }
  if (peerSshLaunch !== undefined) {
    if (retentionParentV1 || migrationSourceParentV1 || server.security || windowsRemote)
      throw new Error('Peer SSH parent is independent of other native parent purposes');
    appArgs.push(...peerSshLaunchArguments(peerSshLaunch, server));
  }
  const childEnv = {};
  if (server.chromiumBin) childEnv.KCODER_CHROMIUM_BIN = server.chromiumBin;
  if (server.chromiumNoSandbox) childEnv.KCODER_CHROMIUM_NO_SANDBOX = "1";
  if (server.transport === "local") {
    return {
      command: server.command,
      args: appArgs,
      cwd: stripWindowsNamespace(workspacePath ? paths.resolve(workspacePath) : server.cwd),
      ...(Object.keys(childEnv).length ? { env: childEnv } : {}),
    };
  }

  const destination = server.user ? `${server.user}@${server.host}` : server.host;
  const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  if (server.acceptNewHostKey) args.push("-o", "StrictHostKeyChecking=accept-new");
  if (server.port) args.push("-p", String(server.port));
  args.push(destination);
  if (Object.keys(childEnv).length) {
    args.push("env", ...Object.entries(childEnv).map(([name, value]) => `${name}=${value}`));
  }
  if (windowsRemote) {
    if (server.security || Object.keys(childEnv).length) throw new Error('Windows SSH startup requires its supported native environment');
    args.push(...remoteSshCommand(server.command, appArgs, 'windows'));
  } else args.push(server.command, ...(server.security ? [] : appArgs));
  return {
    command: "ssh", args, cwd: undefined,
    // Win32 OpenSSH requires overlapped pipe handles to read Node child stdin.
    ...(platform === "win32" ? { stdio: ["overlapped", "overlapped", "overlapped"] } : {}),
  };
}

function safeLocalExecutable(command, paths) {
  // Local children use spawn(argv), never a shell. Absolute executable paths may
  // contain spaces and Unicode; SSH command strings retain their stricter rules.
  return typeof command === "string" && !/[\x00-\x1f\x7f]/.test(command)
    && (SAFE_COMMAND.test(command) || paths.isAbsolute(command));
}

export const PRIVATE_RETENTION_PARENT_ENV_V1 = "KCODER_PRIVATE_RETENTION_PARENT_V1";

// Called only by the Gateway composition root over a normalized target. This
// attempt is not backend capability evidence or authority from a request body.
export function workspaceReceiptParentAttempt(target, platform = process.platform) {
  return target.runtime === "kcoder" && (
    target.transport === "local" && platform === "linux" && !target.security ||
    target.transport === "ssh" && target.security?.identity?.mode === "kcoder-account"
  );
}

// Local component ownership is separate from retained-receipt/migration support.
export function nativeComponentParentAttempt(target, platform = process.platform) {
  return workspaceReceiptParentAttempt(target, platform) || (platform === 'darwin'
    && target.runtime === 'kcoder' && target.transport === 'local' && !target.security);
}

/** Consume native launch input once before ordinary Gateway children can inherit it. */
export async function captureGatewayNativeOfficeStartup(environment = process.env) {
  const raw = environment[nativeOfficeEnvironmentKey];
  for (const name of Object.keys(environment)) {
    if ([PRIVATE_RETENTION_PARENT_ENV_V1, "KCODER_PRIVATE_RETENTION_VERIFIER_V1", nativeOfficeEnvironmentKey].includes(name.toUpperCase())) delete environment[name];
  }
  if (!raw) return null;
  try {
    return await captureNativeOfficeStartupConfiguration(raw);
  } catch {
    console.warn("OFFICE_NATIVE_UNAVAILABLE");
    return null;
  }
}

export function appServerEnvironment(baseEnv, overrides = {}, parentMode, revocationVerifier, nativeOfficeBinding, nativeConnectivityBinding) {
  if (parentMode !== undefined && parentMode !== "localOs") throw new Error("invalid internal parent mode");
  // A configured host cannot inherit the operator's local team pilot.
  // Only the owned launch spec may opt its child into these settings.
  const childEnv = { ...baseEnv, ...overrides };
  for (const name of Object.keys(baseEnv)) {
    if (name.toUpperCase().startsWith('KCODER_TEAM_') && !Object.hasOwn(overrides, name)) delete childEnv[name];
  }
  if (childEnv.KCODER_TEAM_PILOT === '1') {
    for (const name of Object.keys(childEnv)) {
      if (/^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|CODEX_API_KEY|KCODER_TRAINING_.*TOKEN)$/i.test(name))
        delete childEnv[name];
    }
  }
  for (const name of Object.keys(childEnv)) {
    if ([nativeOfficeEnvironmentKey,nativeConnectivityEnvironmentKey,nativeComponentImageEnvironmentKey].includes(name.toUpperCase()) || name.toUpperCase().startsWith("KCODER_STUDIO_") || name.toUpperCase() === "ELECTRON_RUN_AS_NODE" || [PRIVATE_RETENTION_PARENT_ENV_V1, "KCODER_PRIVATE_RETENTION_VERIFIER_V1"].includes(name.toUpperCase())) delete childEnv[name];
  }
  if (parentMode === "localOs") {
    childEnv[PRIVATE_RETENTION_PARENT_ENV_V1] = "v1." + Buffer.from(JSON.stringify({ version: 1, mode: "localOs" })).toString("base64url");
    if (revocationVerifier) {
      if (revocationVerifier.version !== 1 || !/^[0-9a-f]{64}$/.test(revocationVerifier.gatewayNamespaceId) || !/^[0-9a-f]{64}$/.test(revocationVerifier.key)) throw new Error("invalid private retention verifier");
      childEnv.KCODER_PRIVATE_RETENTION_VERIFIER_V1 = "v1." + Buffer.from(JSON.stringify(revocationVerifier)).toString("base64url");
    }
  }
  if (nativeOfficeBinding !== undefined && nativeOfficeBinding !== null) {
    if (parentMode !== "localOs" || !revocationVerifier) throw new Error("Office requires the verified native parent launch");
    Object.assign(childEnv, nativeOfficeSpawnEnvironment(nativeOfficeBinding));
  }
  if (nativeConnectivityBinding !== undefined && nativeConnectivityBinding !== null) {
    if (parentMode !== "localOs" || !revocationVerifier) throw new Error("Connectivity requires the verified native parent launch");
    Object.assign(childEnv, nativeConnectivitySpawnEnvironment(nativeConnectivityBinding));
  }
  return childEnv;
}

function requiredString(value, name, max = 128) {
  const normalized = optionalString(value, max);
  if (!normalized) throw new Error(`${name} is required`);
  return normalized;
}

function optionalString(value, max = 128) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw new Error("invalid string value");
  return value.trim();
}

function optionalBoolean(value, name) {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}


export function hasFullServerAccess(session, servers) {
  return Boolean(session?.allowedServerIds && servers.every(target => session.allowedServerIds.has(target.id)));
}

export function reconcileServerAccess(session, previousIds, currentIds) {
  return previousIds.every(id => session.allowedServerIds?.has(id))
    ? new Set(currentIds)
    : new Set(currentIds.filter(id => session.allowedServerIds?.has(id)));
}
