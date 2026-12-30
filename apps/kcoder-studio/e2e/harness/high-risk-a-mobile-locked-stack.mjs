import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { repoRoot, runE2E, waitFor } from './run-context.mjs';

await runE2E(import.meta.url, {
  testId: 'mobile-current-lock-a', tier: 'contract', cleanupTimeoutMs: 60_000, retainSuccessLogs: true,
  modelPolicy: 'owned current-source snapshot and offline locked npm install; full Mobile typecheck and deterministic regression only',
}, async context => {
  const sourceRoot = context.pathInState('source');
  const mobile = resolve(sourceRoot, 'apps/kcoder-studio/mobile');
  const scopes = ['apps/kcoder-studio/mobile', 'apps/kcoder-studio/shared',
    'apps/kcoder-studio/e2e/harness', 'apps/kcoder-studio/src', 'apps/kcoder-studio/package.json',
    'apps/kcoder-studio/integration/build/mobile-native-build.integration.mjs'];
  const paths = execFileSync('git', ['ls-files', '-z', '--', ...scopes], { cwd: repoRoot, encoding: 'utf8' }).split('\0').filter(Boolean);
  const newSource = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', 'apps/kcoder-studio/src'],
    { cwd: repoRoot, encoding: 'utf8' }).split('\0').filter(path => /\.[cm]?[jt]sx?$/.test(path));
  paths.push(...newSource);
  paths.push('apps/kcoder-studio/mobile/.npmignore');
  const identities = [];
  for (const path of [...new Set(paths)]) {
    const input = resolve(repoRoot, path), output = resolve(sourceRoot, path);
    const inside = relative(sourceRoot, output);
    assert.ok(inside && inside !== '..' && !inside.startsWith(`..${sep}`));
    const info = await lstat(input);
    assert.ok(info.isFile() && !info.isSymbolicLink(), 'Current-source snapshot requires ordinary tracked source files');
    const before = createHash('sha256').update(await readFile(input)).digest('hex');
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    await copyFile(input, output, constants.COPYFILE_EXCL);
    const copied = createHash('sha256').update(await readFile(output)).digest('hex');
    const after = createHash('sha256').update(await readFile(input)).digest('hex');
    assert.equal(copied, before, 'Source copy changed bytes');
    assert.equal(after, before, 'Source changed during its snapshot');
    identities.push({ path, sha256: copied });
  }
  await context.writeArtifactJson('source-identities.json', identities);
  const env = context.isolatedEnvironment({
    npm_config_cache: process.env.npm_config_cache || resolve(homedir(), '.npm'),
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false',
  });
  const phase = async (label, args, timeoutMs, command = 'npm') => {
    const child = context.spawnOwned(label, command, args, { cwd: mobile, env });
    let spawnError;
    child.once('error', error => { spawnError = error; });
    await waitFor(() => spawnError || child.exitCode !== null || child.signalCode !== null,
      timeoutMs, label, 100, context.abortSignal);
    if (spawnError) throw new Error(`${label} did not start`, { cause: spawnError });
    assert.equal(child.exitCode, 0, `${label} failed; see its owned redacted log`);
    await context.stopOwned(label);
  };
  await phase('mobile-locked-install', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], 600_000);
  const lock = JSON.parse(await readFile(resolve(mobile, 'package-lock.json'), 'utf8'));
  const packages = [];
  for (const name of ['expo', 'react-native', 'react', 'expo-router', 'expo-file-system', 'typescript', '@jridgewell/trace-mapping']) {
    const actual = JSON.parse(await readFile(resolve(mobile, 'node_modules', name, 'package.json'), 'utf8')).version;
    const expected = lock.packages[`node_modules/${name}`].version;
    assert.equal(actual, expected, `Installed ${name} must match the current lock`);
    packages.push({ name, version: actual });
  }
  const manifest = JSON.parse(await readFile(resolve(mobile, 'package.json'), 'utf8'));
  assert.equal(manifest.devDependencies['@jridgewell/trace-mapping'], lock.packages['node_modules/@jridgewell/trace-mapping'].version);
  const mobileRequire = createRequire(resolve(mobile, 'package.json'));
  const resolvedTraceMapping = relative(resolve(mobile, 'node_modules'), mobileRequire.resolve('@jridgewell/trace-mapping'));
  assert.ok(resolvedTraceMapping && !resolvedTraceMapping.startsWith(`..${sep}`) && resolvedTraceMapping !== '..',
    'Trace mapping must resolve inside the owned current-lock installation');
  assert.equal(typeof mobileRequire('@jridgewell/trace-mapping').TraceMap, 'function');
  await context.writeArtifactJson('locked-dependency-identities.json', packages);
  await phase('mobile-current-typecheck', ['run', 'typecheck'], 240_000);
  await phase('mobile-current-disposed-runtime', ['test', '--', '../e2e/harness/mobile-disposed-runtime-submit.test.ts'], 240_000);
  await phase('mobile-current-owned-dependencies', ['--test', '../e2e/harness/owned-dependencies.test.mjs'], 120_000, process.execPath);
  await context.writeArtifactJson('mobile-locked-stack.json', {
    sourceFiles: identities.length, packages, fullTypecheck: 'passed', deterministicRuntimeTests: 'passed',
    dependencyCopierAndMetroTests: 'passed', sharedNodeModulesModified: false, nativePlatformAcceptance: false,
  });
});
