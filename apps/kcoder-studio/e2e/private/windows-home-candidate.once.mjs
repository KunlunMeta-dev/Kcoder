import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { runE2E, waitFor } from '../harness/run-context.mjs';

assert.equal(process.env.KCODER_E2E_WINDOWS_ACCEPTANCE, '1', 'Explicit physical host consent required');
const execute = promisify(execFile);
const commit = process.env.KCODER_E2E_WINDOWS_HOME_COMMIT;
assert.match(commit ?? '', /^[a-f0-9]{40}$/, 'An explicit source candidate commit is required');
const target = 'hyf_win';
const ssh = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'ControlPath=none'];
const encode = text => Buffer.from(text, 'utf16le').toString('base64');
const ps = async text => (await execute('ssh', [...ssh, target, 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encode("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new();" + text)], { timeout: 30000, maxBuffer: 1024 * 1024 })).stdout.trim();

await runE2E(import.meta.url, { testId: 'windows-source-home-candidate-' + commit.slice(0, 8), tier: 'manual-live',
  modelPolicy: 'specified source commit tests on actual Windows; mocked recovery dialog/registry and real token/ACL cases; no installer or model acceptance' }, async context => {
  const owner = randomUUID();
  const root = 'C:\\Users\\kunlunmeta\\AppData\\Local\\KCoder-QA\\release-2.0.27-e0378191\\source-candidate-' + owner;
  await ps(`if(Test-Path '${root}'){throw 'Candidate root collision'};New-Item -ItemType Directory -Path '${root}'|Out-Null;foreach($leaf in @('desktop','src','tmp')){New-Item -ItemType Directory -Path (Join-Path '${root}' $leaf)|Out-Null};[IO.File]::WriteAllText('${root}\\owner.txt','${owner}')`);
  context.addCleanup('stop exact source-test owner and remove owned candidate copy', async () => {
    await ps(`if([IO.File]::ReadAllText('${root}\\owner.txt') -ne '${owner}'){throw 'Candidate owner changed'};if(Test-Path '${root}\\node.pid'){$id=[int][IO.File]::ReadAllText('${root}\\node.pid');$p=Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue;if($p -and (Test-Path '${root}\\node.created') -and $p.CreationDate.ToUniversalTime().Ticks -eq [long][IO.File]::ReadAllText('${root}\\node.created')){& taskkill /PID $id /T /F|Out-Null}};Remove-Item -LiteralPath '${root}' -Recurse -Force`);
  });
  const sources = [];
  for (const relative of ['desktop/windows-profile-startup.mjs', 'desktop/windows-startup-data.mjs', 'src/windows-current-identity.mjs',
    'desktop/windows-profile-startup.test.mjs', 'desktop/windows-startup-data.test.mjs', 'src/windows-current-identity.test.mjs']) {
    const { stdout } = await execute('git', ['show', `${commit}:apps/kcoder-studio/${relative}`]);
    const local = context.pathInState(relative.replaceAll('/', '-'));
    await writeFile(local, stdout, { flag: 'wx', mode: 0o600 });
    await execute('scp', ['-q', local, `${target}:${root.replaceAll('\\', '/')}/${relative}`]);
    sources.push({ path: relative, sha256: createHash('sha256').update(stdout).digest('hex') });
  }
  const runner = fileURLToPath(new URL('./windows-home-candidate-tests.ps1', import.meta.url));
  await execute('scp', ['-q', runner, `${target}:${root.replaceAll('\\', '/')}/runner.ps1`]);
  const child = context.spawnOwned('windows-source-tests-ssh', '/usr/bin/ssh', [...ssh, target, 'powershell.exe', '-NoProfile', '-NonInteractive', '-File', root + '\\runner.ps1', '-Root', root, '-Owner', owner]);
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 90000, 'Windows source test completion');
  const output = await ps(`[IO.File]::ReadAllText('${root}\\stdout.log')`);
  const errors = await ps(`[IO.File]::ReadAllText('${root}\\stderr.log')`);
  const result = { sourceCommit: commit, sourceOnly: true, installedPackageUnchanged: true, recoveryRegistryMocked: true,
    realHomeUsed: false, temporaryDirectoryOwned: true, exitCode: child.exitCode, sources, output, errors };
  await context.writeArtifactJson('windows-home-candidate.json', result);
  assert.equal(child.exitCode, 0);
  assert.match(output, /# tests 44\b/); assert.match(output, /# pass 44\b/); assert.match(output, /# fail 0\b/); assert.match(output, /# skipped 0\b/);
  return result;
});
