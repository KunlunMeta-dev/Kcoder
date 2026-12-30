import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RunContext, waitFor } from '../../../harness/run-context.mjs';
import { materializeWorkspace } from '../../../harness/workspace-fixture.mjs';
import { validatePlan } from './validate-plan.mjs';

test('model-independent patch boundary rejects an extra destination before requesting execution review', async () => {
  const patch = '--- a/src/cache.mjs\n+++ b/src/cache.mjs\n@@ -1 +1 @@\n-old\n+new\n--- /dev/null\n+++ .git/config\n@@ -0,0 +1 @@\n+unexpected\n';
  await assert.rejects(validatePlan({}, { id: 'code', workspace: '', markdown: `\`\`\`diff\n${patch}\`\`\`` }), /only existing allowed source files/);
});

test('model-independent reviewed reference patch survives the complete isolated validation path', async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'group-plan-code-validation-positive-control', modelPolicy: 'model-independent' });
  context.abortSignal = new AbortController().signal;
  let failure;
  try {
    const { path: workspace } = await materializeWorkspace(context, 'group-code-cache');
    const execute = promisify(execFile), options = { cwd: workspace, windowsHide: true, timeout: 10_000 };
    await execute('git', ['init', '--quiet'], options);
    await execute('git', ['add', 'src/cache.mjs', 'src/catalog.mjs'], options);
    for (const name of ['cache.mjs', 'catalog.mjs'])
      await copyFile(fileURLToPath(new URL(`reference/src/${name}`, import.meta.url)), resolve(workspace, 'src', name));
    const { stdout: patch } = await execute('git', ['diff', '--no-ext-diff', '--', 'src/cache.mjs', 'src/catalog.mjs'], options);
    // The checked-in control is our reviewed code, never model-generated self-approval.
    const expectedHash = createHash('sha256').update(patch).digest('hex');
    const baseline = (await materializeWorkspace(context, 'group-code-cache', { instanceId: 'original-validation-input' })).path;
    const pending = validatePlan(context, { id: 'code', workspace: baseline, markdown: `\n\`\`\`diff\n${patch}\`\`\`\n` });
    pending.catch(() => undefined);
    const request = await waitFor(() => readFile(context.pathInArtifacts('code/review-request.json'), 'utf8').then(JSON.parse).catch(() => null), 5000, 'known reference code review request');
    assert.equal(request.sha256, expectedHash);
    await writeFile(request.reviewPath, JSON.stringify({ sha256: expectedHash, decision: 'allow' }), { flag: 'wx', mode: 0o600 });
    const verdict = await pending;
    assert.equal(verdict.passed, true); assert.equal(verdict.independentTests, 8);
  } catch (error) { failure = error; throw error; }
  finally { await context.finish(failure ? 'failed' : 'passed', { boundary: 'Known reference code only; no claim about a model result' }, failure); }
});
