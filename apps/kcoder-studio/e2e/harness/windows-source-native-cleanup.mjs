import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/** Run the fixed observation or retirement operation for one owned Native scope. */
async function runOwnedScopeScript(requestPath, request, {
  execute = promisify(execFile), systemRoot = process.env.SystemRoot,
  sourceBytes, observeIdle = false, phase = 'RetireScope',
} = {}) {
  assert.ok(['RetireScope', 'RetireTasks', 'StopProcesses'].includes(phase));
  assert.ok(!observeIdle || phase === 'RetireScope');
  assert.match(request.owner ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const scope = request.nativeScope;
  assert.ok(scope, 'A recorded Native fixture scope is required');
  const state = win32.resolve(scope.stateDirectory);
  assert.match(state, /^[A-Za-z]:\\/);
  assert.equal(win32.dirname(win32.resolve(request.root)).toLowerCase(), state.toLowerCase());
  assert.ok(win32.resolve(requestPath).toLowerCase().startsWith(win32.resolve(request.root).toLowerCase() + '\\'));
  for (const path of [scope.profile, scope.workspace])
    assert.ok(win32.resolve(path).toLowerCase().startsWith(state.toLowerCase() + '\\'), 'Native scope must stay in its owned run');
  for (const path of [scope.binary, scope.supervisor, systemRoot]) assert.match(path ?? '', /^[A-Za-z]:\\/);
  const body = sourceBytes ?? await readFile(fileURLToPath(new URL('windows-source-native-cleanup.ps1', import.meta.url)));
  const literal = value => `'${value.replaceAll("'", "''")}'`;
  // Execute the held source bytes, rather than re-opening a path after verification.
  const mode = observeIdle ? ' -ObserveIdle' : phase === 'RetireScope' ? '' : ` -Phase ${phase}`;
  const compressed = gzipSync(body).toString('base64');
  const script = [
    `$bytes=[Convert]::FromBase64String('${compressed}')`,
    '$stream=[IO.Compression.GZipStream]::new([IO.MemoryStream]::new($bytes), [IO.Compression.CompressionMode]::Decompress)',
    '$reader=[IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)',
    'try { $source=$reader.ReadToEnd() } finally { $reader.Dispose() }',
    `& ([ScriptBlock]::Create($source)) -Request ${literal(requestPath)} -Owner ${literal(request.owner)}${mode}`,
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  assert.ok(encoded.length < 30000, 'Native cleanup exceeds the Windows command-line bound');
  const { stdout } = await execute(win32.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', timeout: 30000, windowsHide: true,
      env: { ...process.env, PSModulePath: win32.join(systemRoot, 'System32/WindowsPowerShell/v1.0/Modules') } });
  const receipt = JSON.parse(stdout.trim());
  assert.equal(receipt.owner, request.owner);
  return receipt;
}

export async function observeWindowsNativeIdle(requestPath, request, options) {
  const receipt = await runOwnedScopeScript(requestPath, request, { ...options, observeIdle: true });
  assert.equal(receipt.observed, true);
  assert.equal(receipt.coreCount, 1);
  for (const key of ['elapsedMs', 'cpuSeconds', 'readOperations', 'readBytes', 'writeOperations'])
    assert.ok(Number.isFinite(receipt[key]) && receipt[key] >= 0, `Invalid idle observation: ${key}`);
  assert.ok(receipt.elapsedMs >= 2000);
  return receipt;
}

/** Revoke only the Native background scope of an explicitly owned source fixture. */
export async function retireWindowsNativeScope(requestPath, request, options) {
  const receipt = await runOwnedScopeScript(requestPath, request, options);
  assert.equal(receipt.scopeRetired, true);
  assert.deepEqual(receipt.remainingPids, []);
  assert.ok(Array.isArray(receipt.retiredTasks) && Array.isArray(receipt.stoppedPids));
  return receipt;
}

/** Retire the exact scheduled carrier before separately settling its owned processes. */
export async function retireWindowsNativeTasks(requestPath, request, options) {
  const receipt = await runOwnedScopeScript(requestPath, request, { ...options, phase: 'RetireTasks' });
  assert.equal(receipt.tasksRetired, true);
  assert.ok(Array.isArray(receipt.retiredTasks) &&
    receipt.retiredTasks.every(name => /^KCoder-Channel-[a-f0-9]{64}$/.test(name)));
  return receipt;
}

/** Reap only creation-bound processes of the same recorded profile and workspace. */
export async function stopWindowsNativeProcesses(requestPath, request, options) {
  const receipt = await runOwnedScopeScript(requestPath, request, { ...options, phase: 'StopProcesses' });
  assert.equal(receipt.processesRetired, true);
  assert.deepEqual(receipt.remainingPids, []);
  assert.ok(Array.isArray(receipt.stoppedPids) &&
    receipt.stoppedPids.every(pid => Number.isSafeInteger(pid) && pid > 0));
  return receipt;
}
