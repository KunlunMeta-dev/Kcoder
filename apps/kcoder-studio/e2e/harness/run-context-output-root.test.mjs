import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const moduleUrl = new URL('./run-context.mjs', import.meta.url).href;
const source = fileURLToPath(import.meta.url);

test('external E2E output root preserves source containment and cleans owned state', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kcoder-output-root-')));
  try {
    const code = `
      const { RunContext, artifactSourceRoot } = await import(${JSON.stringify(moduleUrl)});
      const { access } = await import('node:fs/promises');
      const context = await RunContext.create(${JSON.stringify(import.meta.url)}, { testId: 'external-output-root' });
      await context.writeStateJson('owned.json', { owned: true });
      let escaped = false;
      try { artifactSourceRoot(${JSON.stringify(resolve(source, '../../../../../..', 'outside.mjs'))}); } catch { escaped = true; }
      await context.finish('passed', { escaped });
      let stateExists = true;
      try { await access(context.stateDir); } catch { stateExists = false; }
      console.log(JSON.stringify({ runRoot: context.runRoot, mapped: artifactSourceRoot(${JSON.stringify(source)}), stateExists, escaped }));
    `;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, KCODER_E2E_OUTPUT_ROOT: root }, timeout: 30000,
    });
    const result = JSON.parse(stdout.trim());
    const mapped = relative(join(root, 'apps/kcoder-studio/e2e'), result.mapped).split(sep).join('/');
    assert.match(mapped, /^\d{4}\/\d{2}\/\d{2}\/harness\/run-context-output-root\.test\.mjs$/);
    assert.equal(isAbsolute(result.runRoot), true);
    assert.equal(result.runRoot.startsWith(result.mapped), true);
    assert.equal(result.stateExists, false);
    assert.equal(result.escaped, true);
    const manifest = JSON.parse(await readFile(join(result.runRoot, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'passed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('relative E2E output roots are rejected before creating artifacts', async () => {
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)})`], {
    env: { ...process.env, KCODER_E2E_OUTPUT_ROOT: 'relative-output' }, timeout: 10000,
  }), /KCODER_E2E_OUTPUT_ROOT must be an absolute path/);
});
