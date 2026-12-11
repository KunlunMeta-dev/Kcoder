import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { resolve } from 'node:path';
import { ownedStdinInvocation, stdinEnvironmentKey } from './windows-stdin-bridge.mjs';

test('owned Windows input keeps secrets out of argv and leaves the Job control pipe untouched', () => {
  const registered = [];
  const context = { registerSecret: value => registered.push(value), isolatedEnvironment: value => value };
  const spec = { command: resolve('owned-ssh.exe'), args: ['owned@host'], options: { env: { PATH: 'retained' } } };
  const input = JSON.stringify({ password: 'synthetic-private-fixture' });
  const launch = ownedStdinInvocation(context, spec, input, 'win32');
  assert.equal(launch.command, process.execPath);
  assert.equal(launch.input, undefined);
  assert.equal(JSON.stringify(launch.args).includes('synthetic-private-fixture'), false);
  assert.equal(Buffer.from(launch.options.env[stdinEnvironmentKey], 'base64').toString(), input);
  assert.deepEqual(registered, [launch.options.env[stdinEnvironmentKey]]);
  assert.equal(launch.options.env.PATH, 'retained');
  assert.deepEqual(ownedStdinInvocation(context, spec, input, 'linux'), { ...spec, input });
  assert.deepEqual(ownedStdinInvocation(context, spec, undefined, 'win32'), { ...spec, input: undefined });
  assert.throws(() => ownedStdinInvocation(context, { ...spec, command: 'relative' }, input, 'win32'), /absolute/);
  assert.throws(() => ownedStdinInvocation(context, spec, Buffer.alloc(512 * 1024 + 1), 'win32'), /bound/);
});

test('authorized Windows SSH carries owned input without using the supervisor control pipe', {
  skip: process.env.KCODER_E2E_WINDOWS_CLEANUP_PROBE !== '1',
}, async () => {
  const { runE2E } = await import('./run-context.mjs');
  const { windowsSshInvocation } = await import('./windows-ssh-auth.mjs');
  const target = process.env.KCODER_E2E_WINDOWS_SSH_TARGET;
  assert.match(target || '', /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+$/);
  await runE2E(import.meta.url, { testId: 'windows-owned-ssh-stdin-roundtrip', modelPolicy: 'authorized read-only SSH stdin fixture only' }, async context => {
    const script = "[Console]::Out.Write([Console]::In.ReadToEnd())";
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, 'powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    const spec = ownedStdinInvocation(context, windowsSshInvocation(context, 'ssh', args, target), 'owned-ssh-stdin-fixture');
    const child = context.spawnOwned('ssh-stdin-roundtrip', spec.command, spec.args, { ...spec.options, signal: AbortSignal.timeout(30000) });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0, context.redactText(stderr.slice(-4000)));
    assert.equal(stdout, 'owned-ssh-stdin-fixture');
  });
});

test('actual Windows owned input reaches a child and preserves stdout and stderr', {
  skip: process.platform !== 'win32' || !process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN,
}, async () => {
  const { runE2E } = await import('./run-context.mjs');
  await runE2E(import.meta.url, { testId: 'windows-owned-stdin-roundtrip', modelPolicy: 'local stdin fixture only' }, async context => {
    const spec = ownedStdinInvocation(context, { command: process.execPath, args: ['-e',
      "process.stdin.resume();process.stdin.on('data',b=>process.stdout.write(b));process.stdin.on('end',()=>process.stderr.write('bridge-complete'));"], options: {} }, 'owned-stdin-fixture');
    const child = context.spawnOwned('stdin-roundtrip', spec.command, spec.args, { ...spec.options, signal: AbortSignal.timeout(10000) });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0);
    assert.equal(stdout, 'owned-stdin-fixture');
    assert.equal(stderr, 'bridge-complete');
  });
});

test('interactive Windows Job stdin preserves stream backpressure, EOF and peer ownership', {
  skip: process.platform !== 'win32' || !process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN,
  timeout: 20_000,
}, async () => {
  const { runE2E } = await import('./run-context.mjs');
  await runE2E(import.meta.url, { testId: 'windows-owned-interactive-stdin', modelPolicy: 'local stdin fixtures only' }, async context => {
    const peer = context.spawnOwned('independent-owner', process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    const target = context.spawnOwned('interactive-stdin', process.execPath, ['-e', `
      let length = 0;
      process.stdin.on('data', bytes => { length += bytes.length; });
      process.stdin.on('end', () => process.stdout.write(String(length)));
    `], { stdin: 'pipe' });
    const closed = once(target, 'close');
    let output = '';
    target.stdout.on('data', bytes => { output += bytes; });
    const payload = Buffer.alloc(256 * 1024, 42);
    assert.equal(target.stdin.write(payload), false);
    await once(target.stdin, 'drain');
    target.stdin.end('tail');
    assert.deepEqual(await closed, [0, null]);
    assert.equal(Number(output), payload.length + 4);
    assert.equal(peer.exitCode, null);
    assert.equal(peer.signalCode, null);
    await context.stopOwned('independent-owner');
  });
});
