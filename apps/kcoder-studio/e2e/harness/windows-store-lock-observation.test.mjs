import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { observeWindowsStoreLock } from './windows-store-lock-observation.mjs';

test('Windows mutex observation retains private files and reports only bounded port facts', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-store-observation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'desktop');
  const directory = join(data, 'mobile-device-auth');
  await mkdir(directory, { recursive: true });
  const privateFile = join(directory, '.key');
  await writeFile(privateFile, 'owned-private-marker');
  const result = await observeWindowsStoreLock({ stateDir: root }, data);
  assert.equal(result.diagnosticOnly, true);
  assert.ok(result.predictedLockPort >= 49152 && result.predictedLockPort <= 65535);
  assert.equal(typeof result.bindAvailable, 'boolean');
  assert.equal(result.bindAvailable, result.bindError === null);
  assert.doesNotMatch(JSON.stringify(result), /owned-private-marker|mobile-device-auth|desktop|\.key/);
  assert.equal(await readFile(privateFile, 'utf8'), 'owned-private-marker');
});

test('store observation rejects another owner before inspecting its directory', async () => {
  await assert.rejects(observeWindowsStoreLock({ stateDir: 'C:\\owned\\run' }, 'C:\\another-owner'), /escaped its owner/);
});
