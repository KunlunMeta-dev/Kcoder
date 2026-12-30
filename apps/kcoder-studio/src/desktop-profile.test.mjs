import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopProfileLaunchSpec, desktopMcpPreparation } from './desktop-profile.mjs';
import { launchSpec, normalizeServer, storedServer } from './server-config.js';
import { targetWorkspaceBrokerKey } from './remotes/target-workspace-path.mjs';

const defaults = { repoRoot: '/owned', appServerBin: '/owned/kcoder', workspace: '/owned/work' };
const env = { KCODER_STUDIO_DESKTOP_HOST: '1', KCODER_STUDIO_DESKTOP_PROFILE: 'owned-default' };
test('only the owned unset built-in local launch receives a default; every stored projection remains unchanged', () => {
  const makeSpec = createDesktopProfileLaunchSpec({ env, appServerBin: defaults.appServerBin });
  for (const patch of [{}, { profile: 'explicit' }, { settingsFile: '/owned/original.jsonc' },
    { id: 'renamed' }, { command: '/owned/custom-kcoder' }, { transport: 'ssh', host: 'owned.invalid' },
    { transport: 'ssh', host: 'owned.invalid', security: { identity: { mode: 'kcoder-account' } } }]) {
    const target = normalizeServer({ id: 'local', label: 'Owned', transport: 'local', ...patch }, defaults);
    const original = structuredClone(target), projection = storedServer(target);
    const spec = makeSpec(target), baseline = launchSpec(target);
    if (Object.keys(patch).length === 0) assert.deepEqual(spec.args, ['--profile', 'owned-default', 'app-server']);
    else assert.deepEqual(spec, baseline);
    assert.deepEqual(target, original); assert.deepEqual(storedServer(target), projection);
  }
});
test('the profile default requires the Desktop gate and a valid explicit local CLI', () => {
  assert.equal(createDesktopProfileLaunchSpec({ env: { KCODER_STUDIO_DESKTOP_PROFILE: 'ignored' } }), launchSpec);
  assert.equal(createDesktopProfileLaunchSpec({ env: {} }), launchSpec);
  for (const profile of ['unsafe;profile', 'a'.repeat(65)]) assert.throws(() => createDesktopProfileLaunchSpec({ env: { ...env, KCODER_STUDIO_DESKTOP_PROFILE: profile }, appServerBin: defaults.appServerBin }), /DESKTOP_PROFILE_INVALID/);
  assert.throws(() => createDesktopProfileLaunchSpec({ env, appServerBin: 'kcoder' }), /LOCAL_CLI_REQUIRED/);
});
test('Windows command normalization preserves the requested workspace and explicit target profile', () => {
  const appServerBin = 'D:\\Owned CLI\\kcoder.exe', workspace = 'D:\\Workspace';
  const makeSpec = createDesktopProfileLaunchSpec({ env, appServerBin, platform: 'win32' });
  const target = normalizeServer({ id: 'local', label: 'Owned', transport: 'local', command: 'd:\\OWNED CLI\\kcoder.exe' }, { ...defaults, platform: 'win32', appServerBin, workspace });
  assert.deepEqual(makeSpec(target, { workspacePath: 'D:\\Other workspace' }).args, ['--profile', 'owned-default', '--cwd', 'D:\\Other workspace', 'app-server']);
  assert.deepEqual(makeSpec({ ...target, profile: 'chosen' }).args, ['--profile', 'chosen', 'app-server']);
});

test('only an installed local Studio backend prepares desktop MCP at startup', () => {
  const target = { id: 'local', runtime: 'kcoder', transport: 'local' };
  const installed = { installedDesktop: true };
  assert.deepEqual(desktopMcpPreparation(target, installed), { KCODER_STUDIO_DESKTOP_MCP_PREWARM: 'startup' });
  assert.deepEqual(desktopMcpPreparation(target, { ...installed, workspacePath: 'D:/project' }),
    { KCODER_STUDIO_DESKTOP_MCP_PREWARM: 'after-use' });
  for (const variant of [{ security: {} }, { id: 'peer' }, { transport: 'ssh' }, { runtime: 'other' }])
    assert.deepEqual(desktopMcpPreparation({ ...target, ...variant }, installed), {});
  for (const variant of [{ installedDesktop: false }, { dedicatedGroup: true }, { peerSshLaunch: {} }, { nativeManagementOnly: true }])
    assert.deepEqual(desktopMcpPreparation(target, { ...installed, ...variant }), {});
});

test('explicitly restoring the default Windows directory prepares the same broker as startup', () => {
  const target = { id: 'local', runtime: 'kcoder', transport: 'local', cwd: 'C:\\Users\\Owned' };
  const key = cwd => targetWorkspaceBrokerKey(target, cwd, 'installed', {
    platform: 'win32', realpath: path => path === 'D:\\Alias' ? target.cwd : path,
  });
  for (const workspacePath of [undefined, target.cwd, 'D:\\Alias', 'D:\\Project']) {
    const preparation = desktopMcpPreparation(target, {
      installedDesktop: true, workspacePath, isDefaultWorkspace: () => key(workspacePath) === key(),
    });
    assert.equal(preparation.KCODER_STUDIO_DESKTOP_MCP_PREWARM,
      workspacePath === 'D:\\Project' ? 'after-use' : 'startup');
  }
  const missingDefault = { installedDesktop: true, workspacePath: 'D:\\Project',
    isDefaultWorkspace: () => { throw new Error('missing default'); } };
  assert.equal(desktopMcpPreparation(target, missingDefault).KCODER_STUDIO_DESKTOP_MCP_PREWARM, 'after-use');
  assert.deepEqual(desktopMcpPreparation(target, { ...missingDefault, dedicatedGroup: true }), {});
});
