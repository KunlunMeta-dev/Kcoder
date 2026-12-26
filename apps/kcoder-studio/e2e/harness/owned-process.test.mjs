import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, appendFile, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitForStatus } from './owned-process.mjs';

test('supervisor observation waits for a complete append receipt and preserves malformed-frame failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-owned-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'status.jsonl');
  await writeFile(file, '{"event":"REA');
  let settled = false;
  const observed = waitForStatus(file, event => event.event === 'READY' ? event : null, 2000).then(value => { settled = true; return value; });
  await new Promise(accept => setTimeout(accept, 30));
  assert.equal(settled, false);
  await appendFile(file, 'DY","pid":42}');
  await new Promise(accept => setTimeout(accept, 30));
  assert.equal(settled, false, 'a valid-looking JSON prefix still needs its commit delimiter');
  await appendFile(file, '\n');
  assert.deepEqual(await observed, { event: 'READY', pid: 42 });
  await writeFile(file, '{bad}\n');
  await assert.rejects(waitForStatus(file, () => true, 100), SyntaxError);
});

test('Windows uploader manifests stage the supervisor and stdin bridge as sibling modules', async t => {
  const stagedLoop = String.raw`for\s*\(\s*const leaf of\s*\['owned-process\.mjs',\s*'windows-stdin-bridge\.mjs'\]\s*\)\s*await upload\(resolve\(repoRoot,\s*'apps/kcoder-studio/e2e/harness',\s*leaf\),\s*leaf\)`;
  const declarations = {
    'windows-package-probe.mjs': new RegExp(stagedLoop),
    'windows-native-libtest.mjs': /'owned-process\.mjs'\],\s*\[resolve\(repoRoot, 'apps\/kcoder-studio\/e2e\/harness\/windows-stdin-bridge\.mjs'\), 'windows-stdin-bridge\.mjs'\]/,
    'windows-installer-lifecycle.mjs': new RegExp(String.raw`if\s*\(ownedAccountOnly\s*\|\|\s*zeroBusiness\)\s*\{\s*` + stagedLoop),
    'physical-web-windows.mjs': new RegExp(stagedLoop),
    'remote-cookie-windows.mjs': /\[fileURLToPath\(new URL\("\.\/owned-process\.mjs", import\.meta\.url\)\), "owned-process\.mjs"\],\s*\[fileURLToPath\(new URL\("\.\/windows-stdin-bridge\.mjs", import\.meta\.url\)\), "windows-stdin-bridge\.mjs"\]/,
    'windows-remote-studio.mjs': /\['owned-process\.mjs',\s*'owned-process\.mjs'\],\s*\['windows-stdin-bridge\.mjs',\s*'windows-stdin-bridge\.mjs'\]/,
    'windows-desktop-action-host.mjs': /const sourceFiles = \[[^\]]*'owned-process\.mjs',\s*'windows-stdin-bridge\.mjs'\]/,
  };
  for (const [entry, pattern] of Object.entries(declarations)) {
    const source = await readFile(new URL(entry, import.meta.url), 'utf8');
    assert.match(source, pattern, entry);
  }

  // Import from a standalone destination with the same module layout as the uploaded probes.
  const root = await mkdtemp(join(tmpdir(), 'kcoder-owned-staging-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const module of ['owned-process.mjs', 'windows-stdin-bridge.mjs']) {
    await copyFile(new URL(module, import.meta.url), join(root, module));
  }
  const supervisor = await import(pathToFileURL(join(root, 'owned-process.mjs')).href);
  assert.equal(typeof supervisor.spawnWindowsSupervised, 'function');
});
