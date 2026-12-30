import { isAbsolute, join, resolve } from 'node:path';
import { loadStorageContext, STORAGE_STARTUP_ENV } from './storage-paths.mjs';
import { assertStorageStartupReady } from './storage-startup.mjs';
import { resolveLegacyWindowsTarget } from './windows-legacy-target.mjs';
import { loadServers } from './server-config.js';
import { createDesktopProfileLaunchSpec } from './desktop-profile.mjs';

/** Startup configuration only; catalog publication remains in its original owner. */
export async function createServerLaunchConfiguration({ env, repoRoot, defaultBinary, home, platformConfig, storageSelection }) {
  const suppliedEnv = { ...env }, cwd = process.cwd();
  const { paths: storagePaths, context: storageContext } = storageSelection ?? await loadStorageContext({ env: suppliedEnv, cwd, home, platformConfig, consumer: 'gateway' });
  await assertStorageStartupReady({ context: storageContext, paths: storagePaths });
  env = process.platform === 'win32' ? Object.fromEntries(Object.entries(suppliedEnv)
    .filter(([, value]) => value !== undefined).map(([key, value]) => [key.toUpperCase(), value])) : suppliedEnv;
  if (env.KCODER_TEAM_PILOT === '1' && !env.KCODER_CONFIG_DIR?.trim())
    throw new Error('KCODER_TEAM_PILOT requires an isolated KCODER_CONFIG_DIR');
  const appServerBin = env.KCODER_STUDIO_KCODER_BIN || defaultBinary();
  const workspace = resolve(cwd, env.KCODER_STUDIO_WORKSPACE || repoRoot);
  const serversStore = env.KCODER_STUDIO_SERVERS_STORE ? resolve(cwd, env.KCODER_STUDIO_SERVERS_STORE)
    : storagePaths.selectionRevision !== null || storageContext.consumer === 'desktop'
      ? join(storagePaths.gatewayRoot, 'servers.json') : null;
  const catalogEnv = serversStore ? { ...env, KCODER_STUDIO_SERVERS_STORE: serversStore } : { ...env };
  // Preserve explicit override provenance while fixing paths before a child changes cwd.
  const childStorageEnv = { [STORAGE_STARTUP_ENV]: JSON.stringify(storageContext) };
  for (const [name, value] of [
    ['KCODER_CONFIG_DIR', env.KCODER_CONFIG_DIR && resolve(cwd, env.KCODER_CONFIG_DIR)],
    ['KCODER_HOME', env.KCODER_HOME && resolve(cwd, env.KCODER_HOME)],
    ['KCODER_CACHE_DIR', storagePaths.cacheRoot],
  ]) if (env[name]) {
    // Match the inherited spelling too: Windows spawn must not receive two conflicting aliases.
    for (const key of Object.keys(suppliedEnv)) {
      if ((process.platform === 'win32' ? key.toUpperCase() : key) === name) childStorageEnv[key] = value;
    }
  }
  // Forward only the independent operator approvals and fixed program metadata.
  // API key bytes never enter a launch spec.
  const teamEnv = {};
  if (env.KCODER_TEAM_PILOT === '1') {
    // Older launchers inherited ambient flags. Only the matched local
    // profile may attach this launcher's identity to a pilot process.
    teamEnv.KCODER_TEAM_PILOT_PARENT = String(process.pid);
    // Pin only a public reviewer identity to this local pilot. Never forward
    // arbitrary configuration fields or a key file from the review station.
    const reviewer = env.KCODER_TEAM_FEEDBACK_REVIEWER;
    if (typeof reviewer === 'string' && reviewer.length <= 512) {
      try {
        const role = JSON.parse(reviewer);
        if (role && Object.keys(role).length === 2 && typeof role.id === 'string' &&
            /^[A-Za-z0-9_-]{1,128}$/.test(role.id) && typeof role.publicKey === 'string' &&
            /^[a-f0-9]{64}$/.test(role.publicKey) && !/^0+$/.test(role.publicKey))
          teamEnv.KCODER_TEAM_FEEDBACK_REVIEWER = JSON.stringify({ id: role.id, publicKey: role.publicKey });
      } catch { /* Malformed enrollment keeps this optional workflow disabled. */ }
    }
    for (const suffix of ['PILOT','PREPARE','REVIEW_POLICY','SITE_PILOT','SITE_PORT','VERIFY_PILOT','VERIFY_NODE','VERIFY_TEST','RETAIN_PILOT','LIBRARY_PILOT','ROUTE_POLICY','CAPACITY','EXECUTOR','EXECUTOR_MODEL','EXECUTOR_AUTHORIZED','EXECUTOR_NETWORK_AUTHORIZED',
      'EXECUTOR_PROGRAM','EXECUTOR_KEY_FILE','EXECUTOR_PROVIDER','EXECUTOR_VERSION','EXECUTOR_SHA256','EXECUTOR_TIMEOUT_SECS']) {
      const key = 'KCODER_TEAM_' + suffix;
      if (env[key] !== undefined) teamEnv[key] = env[key];
    }
  }
  const targetLaunchSpec = createDesktopProfileLaunchSpec({ env, appServerBin });
  const serverDefaults = { repoRoot, appServerBin, workspace,
    chromiumBin: env.KCODER_STUDIO_CHROMIUM_BIN,
    chromiumNoSandbox: env.KCODER_STUDIO_CHROMIUM_NO_SANDBOX === '1' };
  return {
    appServerBin, workspace, serverDefaults, serversStore,
    mock: env.KCODER_STUDIO_MOCK === '1', scenario: env.KCODER_STUDIO_SCENARIO || '',
    accountStorageRoot: storagePaths.gatewayRoot, storagePaths, storageContext,
    launchSpec(target, options) {
      const spec = targetLaunchSpec(target, options);
      if (target.transport === 'local' && target.id === 'local' &&
          target.runtime === 'kcoder' && !target.security && !target.profile && !target.settingsFile &&
          isAbsolute(appServerBin) && target.command === appServerBin) {
        if (env.KCODER_TEAM_PILOT === '1')
          return { ...spec, env: { ...spec.env, ...childStorageEnv, ...teamEnv } };
        // Keep ordinary model credentials and storage selection intact. Only
        // the built-in runtime receives the parent binding. No external
        // executor, remote worker, shell or integration permission is implied.
        if (!env.KCODER_STUDIO_DESKTOP_PROFILE?.trim() && !options?.nativeManagementOnly &&
            !options?.dedicatedGroup && !options?.peerSshLaunch && env.KCODER_TEAM_PILOT !== '0') {
          const defaults = {
            KCODER_TEAM_STUDIO_PARENT: String(process.pid),
            KCODER_TEAM_STUDIO_ROOT: storagePaths.dataRoot,
            KCODER_TEAM_PREPARE: '1',
            KCODER_TEAM_LIBRARY_PILOT: '1',
          };
          for (const key of ['KCODER_TEAM_REVIEW_POLICY', 'KCODER_TEAM_CAPACITY', 'KCODER_TEAM_ROUTE_POLICY']) {
            if (env[key] !== undefined) defaults[key] = env[key];
          }
          return { ...spec, env: { ...spec.env, ...childStorageEnv, ...defaults } };
        }
      }
      return target.transport === 'local' && Object.keys(childStorageEnv).length
        ? { ...spec, env: { ...spec.env, ...childStorageEnv } } : spec;
    },
    async loadCatalog() {
      const catalog = await loadServers({ env: catalogEnv, ...serverDefaults });
      const servers = await Promise.all(catalog.map(target => resolveLegacyWindowsTarget(target, catalogEnv, appServerBin)));
      return { servers, serversById: new Map(servers.map(server => [server.id, server])) };
    },
  };
}
