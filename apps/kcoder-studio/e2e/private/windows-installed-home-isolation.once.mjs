import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { win32 } from 'node:path';
import { runE2E, waitFor } from '../harness/run-context.mjs';

assert.equal(process.env.KCODER_E2E_WINDOWS_ACCEPTANCE, '1');
const exec = promisify(execFile);
const ssh = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'ControlPath=none'];
const parent = String.raw`C:\Users\kunlunmeta\AppData\Local\KCoder-QA\release-2.0.28-b2376f13`;
const install = String.raw`C:\Users\kunlunmeta\AppData\Local\Programs\kcoder-studio`;
const installer = '/data1/hyf/20260822_agent/Kunlun-Code-CYX/target/operations/2026/11/18/release-home-recovery-2-0-28.Zl5vzXuN/release-assets/KCoder-Studio-Setup-2.0.28-win-x64.exe';
const expected = { installerSha256: '34db8580ce6a842064b223286f6ee2993f1db4402688c7a6e40b1c80cdf89cb4', hostSha256: '54e5f8be0049560e156f05a48a19b755e902f2713184a7a34e4e705756b539b0', manifestSha256: '184c58a77633fb34619561c75e75e035d7f12b4864f4c506113ad0523da946eb', cliSha256: 'b6a9f2d7076920c003a2089374e16740d1d483f4de0f3c86628282fb015a7d5f', commit: 'b2376f13473a4bb068a149514b3a0b4ffe2c168f' };
const ps = async script => (await exec('ssh', [...ssh, 'hyf_win', 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" + script, 'utf16le').toString('base64')], { timeout: 45000, maxBuffer: 1024 * 1024 })).stdout.trim();
const scp = async (local, remote) => exec('scp', ['-q', '-o', 'BatchMode=yes', local, 'hyf_win:' + remote.replaceAll('\\', '/')], { timeout: 180000 });

await runE2E(import.meta.url, { testId: 'hyf-win-installed-2-0-28-home-isolation', tier: 'manual-live', modelPolicy: 'Actual installed Windows package recovery dialogs; no Provider/key writes or model requests' }, async context => {
  console.log('QA_RUN_ROOT=' + context.runRoot);
  const owner = randomUUID(), root = win32.join(parent, 'runs', owner);
  const programDataRoot = String.raw`C:\ProgramData\KCoder-QA-` + owner;
  const config = { root, owner, parent, install, programDataRoot, reconciledRetry: process.env.KCODER_E2E_RECONCILED_UPGRADE === '1', ...expected };
  const tasks = [];
  const result = { owner, root, expected, cases: [], modelRequestsIssuedByQa: 0, installedSourceReplaced: false };
  await ps(`if(Test-Path -LiteralPath '${root}'){throw 'Root collision'};New-Item -ItemType Directory -Path '${root}\\tmp' -Force|Out-Null;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;& icacls '${root}' /inheritance:r /grant:r ('*'+$sid+':(OI)(CI)F')|Out-Null;if($LASTEXITCODE -ne 0){throw 'Owned root ACL failed'};& icacls '${root}' /setowner ('*'+$sid) /T /C|Out-Null;[IO.File]::WriteAllText('${root}\\owner.txt','${owner}')`);
  const cleanupTasksPath = context.pathInArtifacts('cleanup-tasks.json');
  const postflightPath = context.pathInArtifacts('postflight.json');
  const stopOwned = async () => {
    const taskArray = '@(' + tasks.map(x => `'${x}'`).join(',') + ')';
    const receipt = JSON.parse(await ps(`if([IO.File]::ReadAllText('${root}\\owner.txt') -cne '${owner}'){throw 'Owner changed'};foreach($name in ${taskArray}){Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue;Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue};foreach($f in @(Get-ChildItem '${root}' -Filter host.json -Recurse)){ $h=[IO.File]::ReadAllText($f.FullName)|ConvertFrom-Json;$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$h.pid);if($p -and $p.CreationDate.ToUniversalTime().Ticks -eq $h.created -and $p.ExecutablePath -eq $h.path){& taskkill /PID $h.pid /T /F|Out-Null}};[pscustomobject]@{remainingTasks=@(Get-ScheduledTask|Where-Object {$_.TaskName -in ${taskArray}}).Count}|ConvertTo-Json -Compress`));
    await writeFile(cleanupTasksPath, JSON.stringify(receipt, null, 2), { mode: 0o600, flag: 'wx' });
  };
  const script = context.pathInState('isolation.ps1');
  await writeFile(script, '\ufeff' + await readFile(fileURLToPath(new URL('./windows-installed-home-isolation.ps1', import.meta.url)), 'utf8'));
  await scp(script, win32.join(root, 'isolation.ps1'));
  const remoteConfig = win32.join(root, 'config.json');
  const uploadConfig = async () => { const local = context.pathInState('config.json'); await writeFile(local, JSON.stringify(config)); await scp(local, remoteConfig); };
  await uploadConfig();
  const getJson = async relative => JSON.parse(await ps(`[IO.File]::ReadAllText('${win32.join(root, relative)}')`));
  const save = async (name, value) => context.writeArtifactJson(name, value);
  await ps(`& '${root}\\isolation.ps1' -Config '${remoteConfig}' -Mode baseline`);
  result.baseline = await getJson('baseline.json');
  await save('baseline.json', result.baseline);
  assert.equal(result.baseline.preferencePresent, false, 'Do not replace a real recovery preference');
  const phase = process.env.KCODER_E2E_WINDOWS_HOME_PHASE;
  const continuation = Boolean(phase);
  assert.equal(result.baseline.installed.commit, continuation ? expected.commit : 'e037819198108926dd37d98bd3cd74977355940b', 'Unexpected starting installation identity');
  context.addCleanup('collect final current-personal baseline and remove owned preference', async () => {
    await ps(`& '${root}\\isolation.ps1' -Config '${remoteConfig}' -Mode cleanup`);
    const post = await getJson('postflight.json');
    await writeFile(postflightPath, JSON.stringify(post, null, 2), { mode: 0o600, flag: 'wx' });
    assert.deepEqual(post.personal, result.baseline.personal, 'Current personal settings or credentials changed during regression');
    assert.equal(post.preferencePresent, false);
  });
  context.addCleanup('remove exact QA tasks and stop owned surviving hosts', stopOwned);
  const launch = async (mode, label) => {
    const task = 'KCoder-Home28-QA-' + owner + '-' + label; tasks.push(task);
    const command = `$ErrorActionPreference='Stop';try{& '${root}\\isolation.ps1' -Config '${remoteConfig}' -Mode ${mode}}catch{[IO.File]::WriteAllText('${root}\\fatal-${mode}.json',(@{error=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false));exit 1}`;
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    await ps(`$p=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited;$a=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}';Register-ScheduledTask -TaskName '${task}' -Principal $p -Action $a -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 8))|Out-Null;Start-ScheduledTask -TaskName '${task}'`);
    return task;
  };
  const waitReceipt = async (relative, timeout) => waitFor(async () => {
    const text = await ps(`if(Test-Path -LiteralPath '${win32.join(root, relative)}'){[IO.File]::ReadAllText('${win32.join(root, relative)}')}`);
    if (!text) {
      const fatal = await ps(`if(Test-Path '${root}\\fatal-case.json'){[IO.File]::ReadAllText('${root}\\fatal-case.json')}`);
      if (fatal) throw new Error('QA controller failed: ' + fatal);
      return null;
    }
    const value = JSON.parse(text);
    return value.status === 'running' ? null : value;
  }, timeout, relative, 1000);
  if (!continuation) {
  const installerBytes = await readFile(installer);
  assert.equal(installerBytes.length, 461827384);
  assert.equal(createHash('sha256').update(installerBytes).digest('hex'), expected.installerSha256);
  await scp(installer, win32.join(parent, 'KCoder-Studio-Setup-2.0.28-win-x64.exe'));
  console.log('Installer transferred; remote SHA is checked before executing it.');
  await launch('install', 'install');
  const installation = await waitReceipt('installation.json', 270000);
  result.installation = installation; await save('installation.json', installation);
  assert.equal(installation.exitCode, 0); assert.equal(installation.session, 1);
  for (const key of ['hostSha256', 'manifestSha256', 'cliSha256', 'commit']) assert.equal(installation.installed[key], expected[key]);
  assert.equal(installation.installed.dirty, false); assert.match(installation.installed.version, /^2\.0\.28/);
  assert.deepEqual(installation.personalAfter, result.baseline.personal);
  assert.equal(installation.preferencePresent, false);
  console.log('PASS actual upgrade and installed Host/manifest/CLI identity.');
  }
  let cases = ['continuation', 'positive', 'interactive'].includes(phase) ? [
    { name: 'legacy-programdata-installer', override: 'KCODER_HOME', kind: 'legacy-installer' },
    { name: 'installer-source-positive', override: 'KCODER_CONFIG_DIR', kind: 'installer' },
    { name: 'interactive-source-positive', override: 'KCODER_CONFIG_DIR', kind: 'interactive' },
  ] : [
    { name: 'explicit-home-cancel', override: 'KCODER_HOME' },
    { name: 'explicit-config-cancel', override: 'KCODER_CONFIG_DIR' },
    { name: 'legacy-cache-matching-inputs', override: 'KCODER_CONFIG_DIR', cache: 'legacy' },
    { name: 'installer-cache-invalid-acl', override: 'KCODER_CONFIG_DIR', cache: 'acl' },
    { name: 'installer-cache-wrong-sid', override: 'KCODER_CONFIG_DIR', cache: 'sid' },
  ];
  if (phase === 'revalidation') cases = cases.slice(3);
  if (phase === 'positive') cases = cases.slice(1);
  if (phase === 'interactive') cases = cases.slice(2);
  for (const scenario of cases) {
    const profile = win32.join(root, scenario.name, 'profile');
    const store = scenario.kind === 'installer' ? win32.join(root, scenario.name, 'unsafe', 'servers.json') : win32.join(profile, 'servers.json');
    const inputs = [profile.toLowerCase(), store.toLowerCase(), null, createHash('sha256').update('[]').digest('hex')];
    config.case = { ...scenario, inputKey: createHash('sha256').update(JSON.stringify(inputs)).digest('hex') };
    await uploadConfig(); await launch('case', scenario.name);
    const receipt = await waitReceipt(win32.join(scenario.name, 'result.json'), 120000);
    result.cases.push(receipt); await save(scenario.name + '.json', receipt);
    for (const leaf of scenario.kind ? ['cache-fixture.json'] : ['stdout.log', 'stderr.log', 'cache-fixture.json']) {
      if (await ps(`Test-Path -LiteralPath '${root}\\${scenario.name}\\${leaf}'`) === 'True') await exec('scp', ['-q', '-o', 'BatchMode=yes', 'hyf_win:' + win32.join(root, scenario.name, leaf).replaceAll('\\', '/'), context.pathInArtifacts(scenario.name + '-' + leaf)]);
    }
    assert.equal(receipt.status, 'passed', receipt.error); assert.equal(receipt.session, 1);
    if (!['installer', 'legacy-installer'].includes(scenario.kind)) assert.equal(receipt.nativeConfirmation, true);
    if (scenario.kind !== 'legacy-installer') assert.equal(receipt.gatewayObservedBeforeConfirmation, false);
    assert.deepEqual(receipt.personalAfter, result.baseline.personal);
    console.log('PASS ' + scenario.name);
  }
  await save('acceptance.json', result);
  return result;
});
