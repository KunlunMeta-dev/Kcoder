import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlan, partitionSteps, selectLatestSource, parseFailure, receiptMessage, countNewDiagnostics, matrixIds } from './windows-group-stages.mjs';

test('coalesces source history and ignores even malformed empty receipts', () => {
  const latest = { sha: 'a'.repeat(40), title: 'latest source', empty: false };
  assert.equal(selectLatestSource([
    { sha: 'b'.repeat(40), title: 'test(windows): broken formatting', empty: true }, latest,
    { sha: 'c'.repeat(40), title: 'intermediate source', empty: false },
  ]), latest);
  const disguisedSource = { sha: 'd'.repeat(40), title: 'test(windows): not an empty receipt', empty: false };
  assert.equal(selectLatestSource([disguisedSource, latest]), disguisedSource);
});

test('partitions exactly one original matrix with conditional frontend and unchanged Clippy last', () => {
  const plan = partitionSteps(['crates/kcoder_cli/src/app_server/group.rs', 'apps/kcoder-studio/renderer/src/x.tsx']);
  assert.deepEqual(plan.fast, ['01-fmt', '09-cli', '10-contracts', '11-typecheck', '12-vitest']);
  assert.equal(plan.slow.at(-1), '02-clippy');
  assert.deepEqual([...plan.fast, ...plan.slow].sort(), [...matrixIds].sort());
  assert.deepEqual(partitionSteps(['docs/group-chat-plan.md']).fast, ['01-fmt', '10-contracts']);
  assert.deepEqual(partitionSteps(['crates/kcoder_engine/tests/group.rs']).fast,
    ['01-fmt', '07-engine', '08-engine-lib', '10-contracts']);
});

test('compile errors have source locations and no invented failing test', () => {
  const failure = parseFailure('test a ... FAILED\n', 'error[E0308]: mismatched types\n  --> crates\\example\\src\\lib.rs:12:3\n');
  assert.deepEqual(failure.failedTests, []);
  assert.match(failure.firstError, /lib.rs:12:3.*E0308/);
  const runtime = parseFailure('test my::test ... FAILED\n', "thread 'my::test' panicked at crates/test.rs:42:5:\n" + '错'.repeat(400));
  assert.deepEqual(runtime.failedTests, ['my::test']);
  assert.equal(Array.from(runtime.firstError).length, 300);
  assert.equal(parseFailure('', "Error: TASK_UI_NATIVE_SOURCE_REQUIRED\nthread 'later' panicked at crates/later.rs:1:2:\nother error").firstError,
    'Error: TASK_UI_NATIVE_SOURCE_REQUIRED');
});

test('strict title and JSON first paragraph cannot merge through string array coercion', () => {
  const summary = { receiptVersion: 1, stage: 'fast', testedCommit: 'a'.repeat(40), testedTree: 'b'.repeat(40),
    skippedCommits: [], steps: [{ id: 'fmt', status: 'NOT_RUN', seconds: 0 }], clippyNewDiagnostics: null,
    host: { status: 'NOT_RUN', startupVisibleAfterMs: null, suites: { create: 'NOT_RUN' } }, windowsFixCommits: [], notRun: ['fmt not executed'] };
  const message = receiptMessage(summary, 'Details');
  assert.equal(message.split('\n')[0], 'test(windows): ' + 'a'.repeat(40));
  const block = message.match(/^[^\n]+\n\n```json\n([\s\S]*?)\n```\n/);
  assert.deepEqual(JSON.parse(block[1]), summary);
  assert.throws(() => receiptMessage({ ...summary, steps: [{ status: 'ignored' }] }));
  assert.throws(() => receiptMessage({ ...summary, clippyNewDiagnostics: 0 }));
});

test('Clippy compares diagnostics independent of line shifts and Windows path spelling', () => {
  const baseline = 'error: unused method --> crates\\kcoder_cli\\src\\old.rs:10:2\n';
  const log = 'error: unused method\n --> crates/kcoder_cli/src/old.rs:999:5\nerror: new lint\n --> crates/kcoder_types/src/new.rs:5:3\n';
  assert.equal(countNewDiagnostics(log, baseline), 1);
});

test('actual Windows controller pins source rather than empty receipt and refuses retired Watch', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(path.join(tmpdir(), 'kwt-stage-contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = path.join(root, 'repo with spaces');
  const state = path.join(root, 'state');
  mkdirSync(state);
  const emptyConfig = path.join(root, 'empty.gitconfig');
  writeFileSync(emptyConfig, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', 'remote.git');
  git(root, 'clone', path.join(root, 'remote.git'), repository);
  git(repository, 'config', 'user.email', 'fixture@example.invalid');
  git(repository, 'config', 'user.name', 'Fixture');
  git(repository, 'checkout', '-b', 'group-talk-windowstest');
  writeFileSync(path.join(repository, 'source.txt'), 'source');
  git(repository, 'add', 'source.txt');
  git(repository, 'commit', '-m', 'feat: source');
  const source = git(repository, 'rev-parse', 'HEAD');
  git(repository, 'commit', '--allow-empty', '-m', 'test(windows): ' + source);
  git(repository, 'push', '-u', 'origin', 'group-talk-windowstest');
  const plan = createPlan(repository, 'group-talk-windowstest', null);
  assert.equal(plan.testedCommit, source);
  const askPass = path.join(root, 'askpass.cmd');
  writeFileSync(askPass, '@exit /b 1\r\n');
  const control = fileURLToPath(new URL('./windows-group-control.ps1', import.meta.url));
  const common = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', control,
    '-Repository', repository, '-StateRoot', state, '-WorkerHost', 'fixture.invalid',
    '-WorkerRepository', 'D:/fixture', '-WorkerStateRoot', 'D:/fixture-state',
    '-WorkerNodeDirectory', 'D:/fixture-node', '-AskPass', askPass];
  const shell = process.env.KWT_TEST_POWERSHELL || 'powershell.exe';
  const run = action => execFileSync(shell, [...common, '-Action', action], { encoding: 'utf8', env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const snapshot = JSON.parse(run('Inspect'));
  assert.equal(snapshot.commit, source);
  assert.equal(snapshot.tree, plan.testedTree);
  assert.throws(() => run('Watch'), /Command failed/);
  const worker = fileURLToPath(new URL('./windows-group-worker.ps1', import.meta.url));
  const matrix = JSON.parse(execFileSync(shell, ['-NoProfile', '-File', worker,
    '-Repository', repository, '-StateRoot', state, '-RunId', 'fixture', '-ExpectedCommit', source, '-ListSteps'], { encoding: 'utf8', env, windowsHide: true }));
  assert.deepEqual(matrix.map(step => step.id), matrixIds);
  // Exercise real empty-commit publication against a local bare repository;
  // these are explicit harness fixtures, not fabricated product test evidence.
  const runDir = path.join(state, 'runs', 'fixture');
  mkdirSync(runDir, { recursive: true });
  const controlState = { schemaVersion: 1, phase: 'needs_repair', branch: 'group-talk-windowstest',
    runId: 'fixture', baseCommit: source, testedCommit: source, testedTree: plan.testedTree,
    receiptCommit: null, stage: 'fast', steps: ['01-fmt'] };
  writeFileSync(path.join(state, 'controller.json'), JSON.stringify(controlState));
  writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ commit: source, tree: plan.testedTree,
    environment: {}, results: [{ id: '01-fmt', status: 'PASS', seconds: 0, exitCode: 0, command: 'fixture only' }] }));
  const summary = { receiptVersion: 1, stage: 'fast', testedCommit: source, testedTree: plan.testedTree,
    skippedCommits: [], steps: [{ id: '01-fmt', status: 'PASS', seconds: 0 }], clippyNewDiagnostics: null,
    host: { status: 'NOT_RUN', startupVisibleAfterMs: null, suites: { create: 'NOT_RUN' } }, windowsFixCommits: [], notRun: ['host deferred'] };
  const messageFile = path.join(runDir, 'input-message.txt');
  writeFileSync(messageFile, receiptMessage(summary, 'Offline harness fixture only.'));
  const publish = () => execFileSync(shell, [...common, '-Action', 'Publish', '-Stage', 'fast', '-ReceiptMessage', messageFile],
    { encoding: 'utf8', env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  publish();
  const delivered = git(repository, 'rev-parse', 'HEAD');
  assert.equal(git(repository, 'show', '-s', '--format=%s', delivered), 'test(windows): ' + source);
  assert.equal(git(repository, 'rev-parse', `HEAD^{tree}`), plan.testedTree);
  assert.match(git(repository, 'show', '-s', '--format=%b', delivered), /^```json\n/);
  publish();
  assert.equal(git(repository, 'rev-parse', 'HEAD'), delivered, 'lost acknowledgement reconciliation must not duplicate the receipt');
  writeFileSync(messageFile, 'test(windows): ' + source + ' ```json\n' + JSON.stringify(summary));
  assert.throws(publish, /Command failed/);
  assert.equal(git(repository, 'rev-parse', 'HEAD'), delivered, 'malformed framing must stop before creating or pushing a commit');
  assert.equal(JSON.parse(readFileSync(path.join(state, 'controller.json'), 'utf8')).receiptCommit, delivered);
});
