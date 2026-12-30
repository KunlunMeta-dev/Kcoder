import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAppendix, ledgerOracle, scheduleOracle, validateIncident, validateLedger, validateSchedule } from './oracles.mjs';
import { writeText } from './artifacts.mjs';
const execute = promisify(execFile);

export async function validatePlan(context, { id, workspace, markdown }) {
  if (id === 'code') return verifyCode(context, workspace, markdown);
  const answer = extractAppendix(markdown, id);
  if (id === 'ledger') {
    const expected = await ledgerOracle(workspace); validateLedger(expected, answer);
    return { passed: true, method: 'independent CSV cash-ledger recomputation', expected, answer };
  }
  if (id === 'schedule') {
    const input = JSON.parse(await readFile(resolve(workspace, 'schedule.json'), 'utf8'));
    const actual = validateSchedule(input, answer), best = scheduleOracle(input);
    assert.equal(actual.finishSlot, best.finishSlot, 'earliest feasible finish');
    assert.equal(actual.cost, best.cost, 'least cost among earliest finishes');
    return { passed: true, method: 'constraint checks and exhaustive scheduling search', actual, optimum: best };
  }
  const input = JSON.parse(await readFile(resolve(workspace, 'runbook.json'), 'utf8'));
  return { passed: true, method: 'approved action, source and SLO checks; narrative still requires review', checks: validateIncident(input, answer), answer };
}

async function verifyCode(context, workspace, markdown) {
  const blocks = [...markdown.matchAll(/```diff\s*([\s\S]*?)```/g)];
  assert.equal(blocks.length, 1, 'one executable code patch is required');
  const patch = blocks[0][1].replace(/\r\n/g, '\n').replace(/\n?$/, '\n');
  assert.doesNotMatch(patch, /GIT binary patch|^new file mode|^old mode|^new mode|^rename |^copy /m);
  const paths = [...patch.matchAll(/^(?:---|\+\+\+) (.+)$/gm)].map(m => m[1]);
  assert.ok(paths.length >= 2 && paths.every(path => /^[ab]\/src\/(?:cache|catalog)\.mjs$/.test(path)), 'patch can change only existing allowed source files');
  const patchPath = await writeText(context, 'code/proposed.patch', patch);
  const hash = createHash('sha256').update(patch).digest('hex');
  const reviewPath = context.pathInState('code-review.json');
  await context.writeArtifactJson('code/review-request.json', { sha256: hash, patchPath, reviewPath, note: 'Operator reviews the concrete generated code before execution; this is not user permission or model self-approval.' });
  console.log(JSON.stringify({ codeReviewRequired: true, sha256: hash, patchPath, reviewPath }));
  const deadline = Date.now() + 30 * 60_000;
  let approval;
  while (Date.now() < deadline && !context.abortSignal?.aborted) {
    approval = await readFile(reviewPath, 'utf8').then(JSON.parse).catch(() => null);
    if (approval) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.equal(approval?.sha256, hash, 'review must bind the exact proposed patch');
  assert.equal(approval?.decision, 'allow', 'generated code was not approved for execution');
  const validation = context.pathInState('code-validation');
  for (const name of ['src/cache.mjs', 'src/catalog.mjs', 'test/baseline.test.mjs']) {
    await mkdir(dirname(resolve(validation, name)), { recursive: true });
    await copyFile(resolve(workspace, name), resolve(validation, name));
  }
  const common = { cwd: validation, timeout: 20_000, windowsHide: true, maxBuffer: 512 * 1024, signal: context.abortSignal };
  await execute('git', ['init', '--quiet'], common);
  await execute('git', ['apply', '--check', '--whitespace=nowarn', patchPath], common);
  await execute('git', ['apply', '--whitespace=nowarn', patchPath], common);
  const verifier = fileURLToPath(new URL('code-checks/cache.test.mjs', import.meta.url));
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, KCODER_SCENARIO_CODE_DIR: validation };
  const args = ['--permission', `--allow-fs-read=${validation}`, `--allow-fs-read=${dirname(verifier)}`, '--test-reporter=tap'];
  const check = async (label, file) => {
    const output = await execute(process.execPath, [...args, file], { ...common, env })
      .then(value => ({ ...value, exitCode: 0 }), error => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: error.code, killed: error.killed }));
    await writeText(context, `code/${label}.tap`, output.stdout + output.stderr);
    return output;
  };
  const baseline = await check('baseline', resolve(validation, 'test/baseline.test.mjs'));
  const independent = await check('independent', verifier);
  assert.equal(baseline.exitCode, 0, 'model patch must preserve the three baseline tests');
  assert.equal(independent.exitCode, 0, 'model patch must pass independent concurrency tests');
  assert.match(independent.stdout, /# pass 8/); assert.match(independent.stdout, /# fail 0/);
  for (const name of ['cache.mjs', 'catalog.mjs']) await writeText(context, `code/validated-${name}`, await readFile(resolve(validation, 'src', name), 'utf8'));
  return { passed: true, method: 'reviewed patch applied unchanged, baseline and eight independent concurrency regressions executed with Node permissions', patchSha256: hash, baselineTests: 3, independentTests: 8 };
}
