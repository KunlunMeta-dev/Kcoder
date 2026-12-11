import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProcessExe, readProcessStartTime, spawnOwnedProcess } from './owned-process.mjs';

const posix = process.platform !== 'win32';

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function waitFor(predicate, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('POSIX stop terminates the owned process group including a grandchild', { skip: !posix }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-owned-process-'));
  const pidFile = join(root, 'grandchild.pid');
  // The grandchild publishes its identity only after it can survive the graceful stop.
  const grandchildScript = `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const script = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  const stdout = [];
  const signals = [];
  const owned = await spawnOwnedProcess({
    command: process.execPath, args: ['-e', script], env: { PATH: process.env.PATH ?? '' }, cwd: root,
    onStdout: chunk => stdout.push(String(chunk)),
    kill: (pid, signal) => {
      if (signal !== 0) signals.push([pid, signal]);
      process.kill(pid, signal);
    },
  });
  try {
    await waitFor(async () => (await readFile(pidFile, 'utf8').catch(() => '')).endsWith('\n'));
    const grandchildPid = Number(await readFile(pidFile, 'utf8'));
    await waitFor(() => stdout.join('').includes('ready'));
    assert.ok(alive(owned.pid));
    assert.ok(alive(grandchildPid));
    assert.equal(owned.identity.pid, owned.pid);
    const result = await owned.stop({ graceMs: 500 });
    assert.deepEqual(result, { confirmed: true });
    assert.deepEqual(signals, [[-owned.pid, 'SIGTERM'], [-owned.pid, 'SIGKILL']]);
    assert.ok(!alive(owned.pid));
    // The grandchild ignored SIGTERM, so the group SIGKILL after the grace period ended it.
    await waitFor(() => !alive(grandchildPid), 3_000);
    const exit = await owned.exited;
    assert.ok(exit.signal === 'SIGTERM' || exit.signal === 'SIGKILL' || exit.code !== null);
  } finally {
    await owned.stop({ graceMs: 100 });
    await rm(root, { recursive: true, force: true });
  }
});

test('stop after a natural exit is confirmed without signalling', { skip: !posix }, async () => {
  const signals = [];
  const owned = await spawnOwnedProcess({
    command: process.execPath, args: ['-e', 'process.exit(4)'], env: {}, cwd: tmpdir(),
    kill: (pid, signal) => { signals.push([pid, signal]); process.kill(pid, signal); },
  });
  assert.deepEqual(await owned.exited, { code: 4, signal: null });
  assert.deepEqual(await owned.stop(), { confirmed: true });
  assert.ok(!signals.some(([, signal]) => signal === 'SIGTERM' || signal === 'SIGKILL'));
});

test('spawn failures are coded and beforeStart failures stop the process', { skip: !posix }, async () => {
  await assert.rejects(spawnOwnedProcess({ command: '/nonexistent/llama-server', args: [], env: {}, cwd: tmpdir() }), /LOCAL_MODEL_START_FAILED/);
  let pid = null;
  await assert.rejects(spawnOwnedProcess({
    command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], env: {}, cwd: tmpdir(),
    beforeStart: identity => { pid = identity.pid; throw new Error('record write failed'); },
  }), /record write failed/);
  assert.ok(pid > 0);
  await waitFor(() => !alive(pid), 3_000);
});

test('Windows without a supervisor fails closed unless development mode is explicit', async () => {
  await assert.rejects(spawnOwnedProcess({ platform: 'win32', command: 'C:\\rt\\llama-server.exe', args: [], env: {}, cwd: 'C:\\rt' }), /LOCAL_MODEL_SUPERVISOR_UNAVAILABLE/);
});

test('Windows supervisor protocol: request, READY, START and KILL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-supervisor-protocol-'));
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  const writes = [];
  let helper;
  const fakeFs = {
    mkdir: async () => {},
    unlink: async () => {},
    open: async () => {
      const request = writes[0];
      const content = request ? `${JSON.stringify({ event: 'READY', version: 1, nonce: request.nonce, pid: 4242 })}\n` : '';
      return {
        read: async buffer => ({ bytesRead: buffer.write(content) }),
        close: async () => {},
      };
    },
  };
  const spawn = (command, args, options) => {
    helper = new EventEmitter();
    helper.spawnArgs = { command, args, options };
    helper.stdout = new PassThrough();
    helper.stderr = new PassThrough();
    helper.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(String(chunk));
        writes.push(message);
        if (message.command === 'KILL') setImmediate(() => helper.emit('close', 1, null));
        callback();
      },
    });
    helper.kill = () => {};
    setImmediate(() => helper.emit('spawn'));
    return helper;
  };
  const stderr = [];
  const owned = await spawnOwnedProcess({
    platform: 'win32', supervisorBin: 'C:\\app\\kcoder-process-supervisor.exe', statusDir: 'C:\\data\\status',
    command: 'C:\\rt\\llama-server.exe', args: ['--port', '1'], env: { SystemRoot: 'C:\\Windows', LLAMA_API_KEY: 'k'.repeat(43) }, cwd: 'C:\\rt',
    spawn, fs: fakeFs, onStderr: chunk => stderr.push(String(chunk)),
  });
  try {
    assert.equal(owned.pid, 4242);
    assert.deepEqual(owned.identity, { pid: 4242, startTime: null, exe: 'C:\\rt\\llama-server.exe' });
    const expectedHelperEnv = { SystemRoot: 'C:\\Windows' };
    if (typeof process.env.WINDIR === 'string') expectedHelperEnv.WINDIR = process.env.WINDIR;
    // The helper gets only the system directories; the target env travels in the request.
    assert.deepEqual(helper.spawnArgs.options.env, expectedHelperEnv);
    assert.equal(writes[0].env.LLAMA_API_KEY, 'k'.repeat(43));
    assert.equal(helper.spawnArgs.options.windowsHide, true);
    assert.deepEqual(Object.keys(writes[0]).sort(), ['args', 'cwd', 'env', 'executable', 'nonce', 'status_file', 'version']);
    assert.equal(writes[0].version, 1);
    assert.match(writes[0].status_file, /\.jsonl$/);
    assert.deepEqual(writes[1], { command: 'START', version: 1, nonce: writes[0].nonce });
    helper.stderr.write('target log line\n');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stderr, ['target log line\n']);
    assert.deepEqual(await owned.stop({ graceMs: 1_000 }), { confirmed: true });
    assert.deepEqual(writes[2], { command: 'KILL', version: 1, nonce: writes[0].nonce });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('process identity readers return opaque values for live processes and null otherwise', { skip: process.platform !== 'linux' && process.platform !== 'darwin' }, async () => {
  const startTime = await readProcessStartTime(process.pid);
  assert.equal(typeof startTime, 'string');
  assert.equal(await readProcessStartTime(process.pid), startTime);
  assert.equal(typeof await readProcessExe(process.pid), 'string');
  assert.equal(await readProcessStartTime(-1), null);
  assert.equal(await readProcessStartTime(2 ** 30), null);
  assert.equal(await readProcessStartTime(1234, { platform: 'linux', readFile: async () => '1234 (llama server) Z 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0' }), null);
  assert.equal(await readProcessStartTime(1234, { platform: 'linux', readFile: async () => '1234 (llama) server) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 98765 0' }), '98765');
});
