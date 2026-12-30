import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { observeWindowsNativeIdle, retireWindowsNativeScope, retireWindowsNativeTasks, stopWindowsNativeProcesses } from './windows-source-native-cleanup.mjs';

const owner = '01234567-89ab-4cde-8fab-0123456789ab';
const requestPath = 'C:\\run\\state\\desktop-owner\\request.json';
const request = { owner, root: 'C:\\run\\state\\desktop-owner', nativeScope: {
  stateDirectory: 'C:\\run\\state', profile: 'C:\\run\\state\\profile', workspace: 'C:\\run\\state\\workspace',
  binary: 'C:\\artifact\\kcoder.exe', supervisor: 'C:\\artifact\\kcoder-process-supervisor.exe',
} };
const receipt = { owner, scopeRetired: true, retiredTasks: [], stoppedPids: [], remainingPids: [] };

test('idle observation requires a complete bounded receipt from one still-owned Core', async () => {
  const sample = { owner, observed: true, coreCount: 1, elapsedMs: 2100,
    cpuSeconds: 0.1, readOperations: 100, readBytes: 1000, writeOperations: 0 };
  const options = value => ({ systemRoot: 'C:\\Windows', execute: async (program, args, settings) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.ok(script.endsWith(' -ObserveIdle'));
    assert.equal(settings.windowsHide, true);
    assert.ok(args.at(-1).length < 30000);
    return { stdout: JSON.stringify(value) };
  } });
  assert.deepEqual(await observeWindowsNativeIdle(requestPath, request, options(sample)), sample);
  for (const value of [{ ...sample, observed: false }, { ...sample, owner: 'other' },
    { ...sample, coreCount: 0 }, { ...sample, elapsedMs: 1900 },
    { ...sample, readOperations: -1 }, { ...sample, cpuSeconds: null }])
    await assert.rejects(observeWindowsNativeIdle(requestPath, request, options(value)));
});

test('only an owned source profile and workspace can request Native retirement', async () => {
  for (const mutate of [
    value => { value.owner = 'wrong'; },
    value => { value.root = 'C:\\personal'; },
    value => { value.nativeScope.profile = 'C:\\personal\\profile'; },
    value => { value.nativeScope.workspace = 'C:\\run\\state-peer\\workspace'; },
    value => { value.nativeScope.workspace = 'C:\\run\\state\\..\\personal'; },
  ]) {
    const value = structuredClone(request); mutate(value);
    for (const action of [retireWindowsNativeScope, retireWindowsNativeTasks, stopWindowsNativeProcesses])
      await assert.rejects(action(requestPath, value, {
        systemRoot: 'C:\\Windows', execute: () => { throw new Error('must not execute'); },
      }), error => !/must not execute/.test(error.message));
  }
});

test('retirement requires the original complete receipt, including no surviving processes', async () => {
  const options = value => ({ systemRoot: 'C:\\Windows', execute: async (program, args, settings) => {
    assert.match(program, /WindowsPowerShell/); assert.equal(args.at(-2), '-EncodedCommand');
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.ok(script.includes(owner) && script.includes(requestPath));
    assert.equal(settings.windowsHide, true); assert.equal(settings.timeout, 30000);
    return { stdout: JSON.stringify(value) };
  } });
  assert.deepEqual(await retireWindowsNativeScope(requestPath, request, options(receipt)), receipt);
  for (const value of [{ ...receipt, owner: 'other' }, { ...receipt, scopeRetired: false },
    { ...receipt, remainingPids: [123] }, { ...receipt, stoppedPids: null }])
    await assert.rejects(retireWindowsNativeScope(requestPath, request, options(value)));
});

test('separate carrier and process phases require their own complete same-owner receipts', async () => {
  const tasks = { owner, tasksRetired: true, retiredTasks: ['KCoder-Channel-'+'a'.repeat(64)] };
  const processes = { owner, processesRetired: true, stoppedPids: [123], remainingPids: [] };
  const options = (value, phase) => ({ systemRoot: 'C:\\Windows', execute: async (_program, args) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.ok(script.endsWith(` -Phase ${phase}`));
    assert.ok(args.at(-1).length < 30000);
    return { stdout: JSON.stringify(value) };
  } });
  assert.deepEqual(await retireWindowsNativeTasks(requestPath, request, options(tasks, 'RetireTasks')), tasks);
  assert.deepEqual(await stopWindowsNativeProcesses(requestPath, request, options(processes, 'StopProcesses')), processes);
  for (const value of [{ ...tasks, owner: 'other' }, receipt, { ...tasks, retiredTasks: ['foreign-task'] }])
    await assert.rejects(retireWindowsNativeTasks(requestPath, request, options(value, 'RetireTasks')));
  for (const value of [{ ...processes, owner: 'other' }, receipt,
    { ...processes, remainingPids: [124] }, { ...processes, stoppedPids: [0] }])
    await assert.rejects(stopWindowsNativeProcesses(requestPath, request, options(value, 'StopProcesses')));
});

test('actual PowerShell matches whole Windows path arguments and preserves adjacent scopes', { skip: process.platform !== 'win32' }, async () => {
  const source = fileURLToPath(new URL('windows-source-native-cleanup.ps1', import.meta.url)).replaceAll("'", "''");
  const script = `$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile('${source}',[ref]$tokens,[ref]$errors);if($errors.Count){throw 'Parser errors'};$function=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Has-PathArgument'},$false);Invoke-Expression $function.Extent.Text;$path='C:\\run folder\\profile';foreach($argument in @('"C:\\run folder\\profile"','"\\\\?\\C:\\run folder\\profile"')){if(!(Has-PathArgument $argument $path)){throw 'Exact path rejected'}};foreach($argument in @('"C:\\run folder\\profile-peer"','"C:\\other\\profile"','"C:\\run folder\\profile\\child"')){if(Has-PathArgument $argument $path){throw 'Peer path admitted'}};'PASS'`;
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { timeout: 10000, windowsHide: true });
  assert.match(stdout, /PASS/);
});
