import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { RunContext, waitFor } from './run-context.mjs';
import { prepareSuiteArtifacts } from '../run-all.mjs';
import { suiteEnvironmentNames } from './runner-options.mjs';
import { writeLargeHistoryFixture, hashHistoryFile, parseLinuxProcessStat, parseLinuxResidentBytes,
  linuxDescendantIdentities, freezeLargeHistoryRenderer, sampleLinuxResidentProcess } from './migration-large-history.mjs';

test('bounded history generator preserves exact bytes, record shape and incremental digest', async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'large-history-small-generator', tier: 'unit', modelPolicy: 'small artificial source only, no model or product execution' });
  let failure;
  try {
    const fixture = await writeLargeHistoryFixture(context.pathInState('claude'), context.pathInState('marker'), 64 * 1024);
    const bytes = await readFile(fixture.file);
    assert.equal(bytes.length, 64 * 1024);
    assert.equal(await hashHistoryFile(fixture.file), fixture.sha256);
    const rows = bytes.toString().trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.length, 28);
    assert.equal(rows[0].message.content, fixture.title);
    assert.equal(rows[25].message.content[0].type, 'tool_use');
    assert.equal(rows[26].message.content[0].type, 'tool_result');
    assert.equal(rows[27].message.content.length, fixture.payloadBytes);
    assert.equal(fixture.generationBufferBytes, 64 * 1024);
    await assert.rejects(readFile(context.pathInState('marker')), { code: 'ENOENT' });
  } catch (error) { failure = error; throw error; }
  finally { await context.finish(failure ? 'failed' : 'passed', {}, failure); }
});
test('Linux process metadata handles parenthesized command names and rejects incomplete measurements', () => {
  const tail = ['S', '123', ...Array(17).fill('0'), '456789', '0', '0'];
  assert.deepEqual(parseLinuxProcessStat(`42 (node (owned)) ${tail.join(' ')}`), { pid: 42, ppid: 123, startTicks: '456789' });
  assert.deepEqual(parseLinuxResidentBytes('VmRSS:\t123 kB\nVmHWM: 456 kB\n'), { rss: 123 * 1024, hwm: 456 * 1024 });
  assert.throws(() => parseLinuxProcessStat('42 (bad) S 123'));
  assert.throws(() => parseLinuxResidentBytes('VmRSS: 123 kB\n'));
});
test('memory attribution omits only proven retired descendants and rejects missing live measurements', async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'large-history-rss-lifecycle', tier: 'unit', modelPolicy: 'synthetic proc metadata only' });
  let failure;
  try {
    const procRoot = context.pathInState('proc');
    const processDir = resolve(procRoot, '42');
    await mkdir(processDir, { recursive: true });
    const original = { pid: 42, ppid: 11, startTicks: '12300' };
    const stat = async ({ state = 'R', flags = '0', threads = '1', start = original.startTicks } = {}) => {
      const fields = Array(21).fill('0');
      Object.assign(fields, { 0: state, 1: '11', 6: flags, 17: threads, 19: start });
      await writeFile(resolve(processDir, 'stat'), `42 (owned fixture) ${fields.join(' ')}`);
    };
    const status = value => writeFile(resolve(processDir, 'status'), value);
    const sample = requiredRole => sampleLinuxResidentProcess(original, { procRoot, requiredRole });
    await stat();
    await status('State:\tR (running)\nVmRSS:\t200 kB\nVmHWM:\t300 kB\n');
    assert.deepEqual(await sample('browser'), { kind: 'measured', rss: 200 * 1024, hwm: 300 * 1024 });
    await status('State:\tR (running)\n');
    await assert.rejects(sample(), /no resident memory metadata/);
    await assert.rejects(sample('gateway'), /no resident memory metadata/);
    await rm(resolve(processDir, 'status'));
    await assert.rejects(sample(), /status disappeared while the original identity is still live/);

    await status('State:\tR (running)\n');
    await stat({ flags: '4' });
    assert.deepEqual(await sample(), { kind: 'exiting' });
    await assert.rejects(sample('native'), /required native .*exiting/);
    await status('State:\tR (running)\nVmRSS:\t200 kB\nVmHWM:\t300 kB\n');
    assert.deepEqual(await sample(), { kind: 'measured', rss: 200 * 1024, hwm: 300 * 1024 });
    await status('State:\tZ (zombie)\n');
    await stat({ state: 'Z', flags: '4', threads: '2' });
    await assert.rejects(sample(), /no resident memory metadata/);
    await stat({ state: 'Z', flags: '4' });
    assert.deepEqual(await sample(), { kind: 'zombie' });
    await assert.rejects(sample('browser'), /required browser .*zombie/);

    await stat({ start: '12301' });
    assert.deepEqual(await sample(), { kind: 'pid_reused' });
    await assert.rejects(sample('gateway'), /required gateway .*pid_reused/);
    await rm(resolve(processDir, 'stat'));
    assert.deepEqual(await sample(), { kind: 'reaped' });
    await assert.rejects(sample('native'), /required native .*reaped/);
  } catch (error) { failure = error; throw error; }
  finally { await context.finish(failure ? 'failed' : 'passed', {}, failure); }
});

test('real Linux memory samples distinguish an owned zombie and its later reap', { skip: process.platform !== 'linux', timeout: 10000 }, async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'large-history-rss-owned-exit', tier: 'unit', modelPolicy: 'owned local processes only' });
  let failure;
  try {
    const owner = context.spawnOwned('owned-sampler-parent', '/usr/bin/python3', ['-u', '-c', `
import os, sys
pid = os.fork()
if pid == 0:
    os._exit(0)
print(pid)
sys.stdin.readline()
assert os.waitpid(pid, 0) == (pid, 0)
print("reaped")
sys.stdin.readline()
`], { stdin: 'pipe' });
    const reader = createInterface({ input: owner.stdout });
    context.addCleanup('close owned sampler output reader', () => reader.close());
    const output = reader[Symbol.asyncIterator]();
    const childPid = Number((await output.next()).value);
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    const original = parseLinuxProcessStat(await readFile(`/proc/${childPid}/stat`, 'utf8'));
    assert.equal(original.ppid, owner.pid);
    const ownerIdentity = parseLinuxProcessStat(await readFile(`/proc/${owner.pid}/stat`, 'utf8'));
    const ownerSample = await sampleLinuxResidentProcess(ownerIdentity, { requiredRole: 'browser' });
    assert.equal(ownerSample.kind, 'measured');
    assert.ok(ownerSample.rss > 0 && ownerSample.hwm >= ownerSample.rss);

    await waitFor(async () => (await sampleLinuxResidentProcess(original)).kind === 'zombie',
      3000, 'confirmed owned child zombie', 10);
    await assert.rejects(sampleLinuxResidentProcess(original, { requiredRole: 'gateway' }), /required gateway .*zombie/);
    owner.stdin.write('reap\n');
    assert.equal((await output.next()).value, 'reaped');
    assert.deepEqual(await sampleLinuxResidentProcess(original), { kind: 'reaped' });
    await assert.rejects(sampleLinuxResidentProcess(original, { requiredRole: 'native' }), /required native .*reaped/);
    owner.stdin.end();
  } catch (error) { failure = error; throw error; }
  finally { await context.finish(failure ? 'failed' : 'passed', {}, failure); }
});

test('manual large-history acceptance uses caller-pinned artifacts and forwards consent only to itself', async () => {
  const suite = 'suites/browser/migration-large-history.e2e.mjs';
  await prepareSuiteArtifacts([suite], { run: async () => assert.fail('performance acceptance must not rebuild or mix the pinned Native binary') });
  for (const name of ['KCODER_E2E_MIGRATION_LARGE_HISTORY', 'KCODER_E2E_KCODER_BIN_SHA256', 'KCODER_E2E_RENDERER_ROOT'])
    assert.ok(suiteEnvironmentNames(suite).includes(name));
  assert.equal(suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes('KCODER_E2E_MIGRATION_LARGE_HISTORY'), false);
});
test('process attribution includes children launched by non-main threads and rejects foreign parents', async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'large-history-thread-attribution', tier: 'unit', modelPolicy: 'synthetic proc metadata only, no process or model execution' });
  let failure;
  try {
    const root = context.pathInState('proc');
    const put = async (file, text) => { await mkdir(dirname(resolve(root, file)), { recursive: true }); await writeFile(resolve(root, file), text); };
    const stat = (pid, parent) => `${pid} (owned) ${['S', String(parent), ...Array(17).fill('0'), String(pid * 100), '0'].join(' ')}`;
    for (const [pid, parent] of [[123, 1], [124, 123], [125, 123], [126, 999]]) {
      await put(`${pid}/stat`, stat(pid, parent));
      await put(`${pid}/task/${pid}/children`, '');
    }
    await put('123/task/123/children', '124');
    await put('123/task/130/children', '125');
    await put('125/task/125/children', '126');
    const tree = await linuxDescendantIdentities({ pid: 123, ppid: 1, startTicks: '12300' }, root);
    assert.deepEqual(tree.map(value => value.pid), [123, 124, 125]);
  } catch (error) { failure = error; throw error; }
  finally { await context.finish(failure ? 'failed' : 'passed', {}, failure); }
});
test('renderer snapshot binds every generated byte and rejects source links before copying', async () => {
  const context = await RunContext.create(import.meta.url, { testId: 'large-history-renderer-snapshot', tier: 'unit', modelPolicy: 'small generated renderer fixture only, no browser or model execution' });
  let failure;
  try {
    const root = context.pathInState('dist'); await mkdir(root);
    await writeFile(resolve(root, 'index.html'), '<main>owned</main>');
    const frozen = await freezeLargeHistoryRenderer(context, root, context.pathInState('snapshot'));
    await writeFile(resolve(root, 'index.html'), '<main>later build</main>');
    assert.equal(await readFile(resolve(frozen.root, 'index.html'), 'utf8'), '<main>owned</main>');
    assert.equal(frozen.files, 1);
    await symlink(resolve(root, 'index.html'), resolve(root, 'foreign-link'));
    await assert.rejects(freezeLargeHistoryRenderer(context, root, context.pathInState('rejected')), /rejects links/);
  } catch (error) { failure = error; throw error; }
  finally { await context.finish(failure ? 'failed' : 'passed', {}, failure); }
});
