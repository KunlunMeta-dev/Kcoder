import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runE2E, waitFor } from '../harness/run-context.mjs';

assert.equal(process.env.KCODER_E2E_WINDOWS_ACCEPTANCE, '1', 'Actual host tests need explicit consent');
const execute = promisify(execFile);
const target = 'hyf_win';
const ssh = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'ControlPath=none'];
const ps = async script => (await execute('ssh', [...ssh, target, 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new();" + script, 'utf16le').toString('base64')],
{ timeout: 40_000, maxBuffer: 1024 * 1024 })).stdout.trim();

await runE2E(import.meta.url, { testId: 'windows-login-link-hidden-refresh', tier: 'manual-live',
  modelPolicy: 'Source candidate on actual Windows Session1, WinEvent observation and real ACL; no installed-source replacement, Gateway, model, or personal configuration' }, async context => {
  console.log('QA_RUN_ROOT=' + context.runRoot);
  const owner = randomUUID();
  const root = String.raw`C:\Users\kunlunmeta\AppData\Local\KCoder-QA\login-refresh-` + owner;
  const task = 'KCoder-LoginRefresh-QA-' + owner;
  const cleanupPath = context.pathInArtifacts('cleanup.json');
  await ps(`if(Test-Path '${root}'){throw 'Owned root collision'};New-Item -ItemType Directory -Path '${root}\\src','${root}\\test','${root}\\tmp'|Out-Null;[IO.File]::WriteAllText('${root}\\owner.txt','${owner}');[IO.File]::WriteAllText('${root}\\package.json','{"type":"module"}')`);
  context.addCleanup('remove only this Windows source-test task and directory', async () => {
    const receipt = JSON.parse(await ps(`if([IO.File]::ReadAllText('${root}\\owner.txt') -cne '${owner}'){throw 'Owner changed'};Stop-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue;Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false -ErrorAction SilentlyContinue;if(Test-Path '${root}\\node.pid'){$id=[int][IO.File]::ReadAllText('${root}\\node.pid');$p=Get-CimInstance Win32_Process -Filter "ProcessId=$id";if($p -and $p.CreationDate.ToUniversalTime().Ticks -eq [long][IO.File]::ReadAllText('${root}\\node.created')){& taskkill /PID $id /T /F|Out-Null}};if(@(Get-ChildItem '${root}' -Recurse -Force|Where-Object {$_.Attributes -band [IO.FileAttributes]::ReparsePoint}).Count){throw 'Refuse reparse cleanup'};Remove-Item -LiteralPath '${root}' -Recurse -Force;@{taskRemoved=!(Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue);rootRemoved=!(Test-Path '${root}')}|ConvertTo-Json -Compress`));
    await writeFile(cleanupPath, JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
  });
  const sources = [];
  for (const relative of ['src/studio-login-link.js', 'src/windows-current-identity.mjs', 'src/windows-current-identity.test.mjs', 'test/studio-login-link.test.js']) {
    const source = fileURLToPath(new URL('../../' + relative, import.meta.url));
    const bytes = await readFile(source);
    await execute('scp', ['-q', '-o', 'BatchMode=yes', source, target + ':' + root.replaceAll('\\', '/') + '/' + relative]);
    sources.push({ relative, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const controller = fileURLToPath(new URL('./windows-login-link-refresh.ps1', import.meta.url));
  await execute('scp', ['-q', '-o', 'BatchMode=yes', controller, target + ':' + root.replaceAll('\\', '/') + '/controller.ps1']);
  await ps(`$p=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited;$a=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -File "${root}\\controller.ps1" -Root "${root}" -Owner ${owner}';Register-ScheduledTask -TaskName '${task}' -Principal $p -Action $a -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 3))|Out-Null;Start-ScheduledTask -TaskName '${task}'`);
  const result = await waitFor(async () => {
    const text = await ps(`foreach($leaf in @('fatal.json','receipt.json')){$file=Join-Path '${root}' $leaf;if(Test-Path -LiteralPath $file){[IO.File]::ReadAllText($file);break}}`);
    return text ? JSON.parse(text) : null;
  }, 110_000, 'actual Windows hidden login refresh', 1000);
  await context.writeArtifactJson('windows-observation.json', { ...result, sources });
  for (const leaf of ['stdout.log', 'stderr.log']) {
    const text = await ps(`if(Test-Path '${root}\\${leaf}'){[IO.File]::ReadAllText('${root}\\${leaf}')}`);
    await writeFile(context.pathInArtifacts(leaf), text, { flag: 'wx', mode: 0o600 });
  }
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.session, 1);
  assert.equal(result.exitCode, 0);
  assert.ok(result.windowHookPositiveControl > 0);
  assert.equal(result.newVisibleTerminalEvents, '');
  const output = await readFile(context.pathInArtifacts('stdout.log'), 'utf8');
  assert.match(output, /# fail 0\b/);
  assert.match(output, /# skipped 0\b/);
  return result;
});
