import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { waitForStdioChildClose } from './app-server-stdio.mjs';

/** Use the same Native trust store as the Windows desktop in an owned fixture. */
export async function trustNativeFixtureWorkspace(context, binary, workspace, profile) {
  const child = context.spawnOwned('trust-group-workspace', binary,
    ['--cwd', workspace, 'trust', 'add', '--path', workspace], {
      cwd: workspace, env: context.isolatedEnvironment({ KCODER_CONFIG_DIR: profile }),
    });
  const result = await waitForStdioChildClose(child, 30_000, 'Native fixture workspace trust');
  assert.equal(result.code, 0, 'Native must persist the fixture workspace trust decision');
}

/** Let Native's atomic writer establish the same private file ACL as normal settings. */
export async function writeNativeFixtureSettings(context, name, document, { binary, workspace }) {
  assert.match(name, /^[a-z0-9][a-z0-9-]*\/settings\.json$/i);
  assert.ok(Number.isSafeInteger(document.max_retries) && document.max_retries >= 0,
    'The fixture must explicitly choose its retry bound');
  // Omit one declared value so config set must write even if the input already has a version.
  const { max_retries: retries, ...initial } = document;
  const settings = await context.writeStateJson(name, initial);
  const profile = dirname(settings);
  const child = context.spawnOwned(`prepare-${name.split('/')[0]}-settings`, binary,
    ['--settings-file', settings, '--cwd', workspace, 'config', 'set', 'max_retries', String(retries)], {
      cwd: workspace,
      env: context.isolatedEnvironment({ KCODER_CONFIG_DIR: profile, XDG_CONFIG_HOME: profile }),
    });
  const closed = await waitForStdioChildClose(child, 30000, 'Native fixture settings preparation');
  assert.equal(closed.code, 0, 'Native must commit the isolated fixture settings');
  const saved = JSON.parse(await readFile(settings, 'utf8'));
  // Native may add its current configuration version, but cannot change fixture behavior.
  const { meta, ...behavior } = saved;
  const { meta: expectedMeta, ...expectedBehavior } = document;
  assert.deepEqual(behavior, expectedBehavior);
  assert.ok(Number.isSafeInteger(meta?.config_version) && meta.config_version > 0);
  if (expectedMeta) assert.deepEqual(meta, expectedMeta);
  return settings;
}
