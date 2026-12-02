import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProcessExe, readProcessStartTime } from './owned-process.mjs';
import { reapOrphans, removeRunRecord, writeRunRecord } from './orphan-records.mjs';

const supported = process.platform === 'linux' || process.platform === 'darwin';
const NONCE_A = 'a'.repeat(32);
const NONCE_B = 'b'.repeat(32);
const NONCE_C = 'c'.repeat(32);

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function spawnSleeper() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const exited = new Promise(resolve => child.once('exit', resolve));
  return { child, pid: child.pid, exited };
}

async function identityOf(pid) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const [startTime, exe] = await Promise.all([readProcessStartTime(pid), readProcessExe(pid)]);
    if (startTime && exe) return { startTime, exe };
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('identity unavailable');
}

test('run records are written atomically and removed by owner nonce', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'kcoder-run-records-'));
  try {
    await writeRunRecord({ runDir, record: { pid: 123, startTime: '42', exe: '/rt/llama-server', port: 4000, modelId: 'm', launchNonce: NONCE_A } });
    const value = JSON.parse(await readFile(join(runDir, `${NONCE_A}.json`), 'utf8'));
    assert.equal(value.version, 1);
    assert.equal(value.pid, 123);
    assert.equal(value.launchNonce, NONCE_A);
    assert.deepEqual(await readdir(runDir), [`${NONCE_A}.json`]);
    await removeRunRecord({ runDir, launchNonce: NONCE_A });
    await removeRunRecord({ runDir, launchNonce: NONCE_A });
    assert.deepEqual(await readdir(runDir), []);
    await assert.rejects(writeRunRecord({ runDir, record: { pid: 1, launchNonce: '../x' } }), /LOCAL_MODEL_INVALID_REQUEST/);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('reaping kills only the recorded identity and never an unrelated process with the same executable', { skip: !supported }, async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'kcoder-reap-'));
  const owned = await spawnSleeper();
  const reused = await spawnSleeper();
  const unrelated = await spawnSleeper();
  try {
    const ownedIdentity = await identityOf(owned.pid);
    const reusedIdentity = await identityOf(reused.pid);
    // Matching pid, start time and exe: an orphan we own.
    await writeRunRecord({ runDir, record: { pid: owned.pid, ...ownedIdentity, port: 1, modelId: 'm', launchNonce: NONCE_A } });
    // Same pid and exe but a different start time: PID reuse, must not be killed.
    await writeRunRecord({ runDir, record: { pid: reused.pid, startTime: `${reusedIdentity.startTime}-older`, exe: reusedIdentity.exe, port: 2, modelId: 'm', launchNonce: NONCE_B } });
    // A record whose process no longer exists.
    await writeRunRecord({ runDir, record: { pid: 2 ** 30, startTime: '1', exe: reusedIdentity.exe, port: 3, modelId: 'm', launchNonce: NONCE_C } });
    await writeFile(join(runDir, 'notes.txt'), 'unknown file');
    const events = [];
    const summary = await reapOrphans({ runDir, log: event => events.push(event), graceMs: 2_000 });
    assert.deepEqual(summary.killed, [NONCE_A]);
    assert.deepEqual(summary.mismatched, [NONCE_B]);
    assert.deepEqual(summary.removed, [NONCE_C]);
    assert.deepEqual(summary.unconfirmed, []);
    await owned.exited;
    assert.ok(!alive(owned.pid));
    assert.ok(alive(reused.pid), 'identity mismatch is not killed');
    assert.ok(alive(unrelated.pid), 'same executable name without a record is never touched');
    assert.deepEqual((await readdir(runDir)).sort(), ['notes.txt']);
    assert.ok(events.some(event => event.event === 'orphan-identity-mismatch'));
  } finally {
    for (const child of [owned, reused, unrelated]) { try { process.kill(child.pid, 'SIGKILL'); } catch {} }
    await rm(runDir, { recursive: true, force: true });
  }
});

test('records with an unverifiable identity are dropped without killing', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'kcoder-reap-null-'));
  const kills = [];
  try {
    await writeRunRecord({ runDir, record: { pid: 777, startTime: null, exe: 'C:\\rt\\llama-server.exe', port: 1, modelId: 'm', launchNonce: NONCE_A } });
    const summary = await reapOrphans({
      runDir, platform: 'win32',
      kill: (pid, signal) => { kills.push([pid, signal]); },
      readProcessStartTime: async () => null, readProcessExe: async () => null,
      execFile: async () => { throw new Error('must not run taskkill'); },
    });
    assert.deepEqual(summary.mismatched, [NONCE_A]);
    assert.deepEqual(kills, [[777, 0]]);
    assert.deepEqual(await readdir(runDir), []);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('symlinked records are not followed or deleted; invalid records are removed', { skip: process.platform === 'win32' }, async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'kcoder-reap-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'kcoder-reap-outside-'));
  try {
    await writeFile(join(outside, 'target.json'), JSON.stringify({ version: 1, pid: process.pid, startTime: 'x', exe: process.execPath, launchNonce: NONCE_A }));
    await symlink(join(outside, 'target.json'), join(runDir, `${NONCE_A}.json`));
    await writeFile(join(runDir, `${NONCE_B}.json`), '{not json');
    const summary = await reapOrphans({ runDir, kill: () => { throw new Error('no kill expected'); } });
    assert.deepEqual(summary.removed, [NONCE_B]);
    assert.deepEqual(await readdir(runDir), [`${NONCE_A}.json`]);
    assert.ok(alive(process.pid));
  } finally {
    await rm(runDir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
