import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { chromium } from '../../renderer/node_modules/@playwright/test/index.mjs';
import { runE2E, waitFor } from '../harness/run-context.mjs';
import { reservePort } from '../harness/ssh-fixture.mjs';
import { startApprovalModelFixture } from '../harness/approval-model.mjs';

// Explicit physical-host acceptance: installed bytes only, private runtime state,
// an interactive limited token and bounded synthetic protocol. No model-quality claim.
assert.equal(process.env.KCODER_E2E_WINDOWS_ACCEPTANCE, '1', 'Physical Windows acceptance requires explicit consent');
const exec = promisify(execFile);
const target = 'hyf_win';
const ssh = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'ControlPath=none'];
const expectedCommit = 'e037819198108926dd37d98bd3cd74977355940b';
const parent = 'C:\\Users\\kunlunmeta\\AppData\\Local\\KCoder-QA\\release-2.0.27-e0378191';
const install = 'C:\\Users\\kunlunmeta\\AppData\\Local\\Programs\\kcoder-studio';
const encode = text => Buffer.from(text, 'utf16le').toString('base64');
const ps = async text => (await exec('ssh', [...ssh, '-o', 'ClearAllForwardings=yes', target, 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encode("$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new();" + text)], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout.trim();

await runE2E(import.meta.url, { testId: 'hyf-win-installed-2-0-27-acceptance', tier: 'manual-live',
  modelPolicy: 'actual installed Windows Electron/Gateway/CLI, owned synthetic Provider; no external model quality assertion' }, async context => {
  console.log('QA_RUN_ROOT=' + context.runRoot);
  context.registerSecret('qa-synthetic-key');
  const owner = randomUUID(), root = parent + '\\runs\\' + owner;
  const taskName = 'KCoder-Release-QA-' + owner;
  let page, browser;
  const evidence = { expectedCommit, installedDirectory: install, remoteRoot: root, scenarios: [], platform: 'Windows interactive session' };
  const record = async (name, detail = true) => { evidence.scenarios.push({ name, detail }); await context.writeArtifactJson(`step-${evidence.scenarios.length}-${name}.json`, detail); console.log('PASS ' + name); };
  const identity = JSON.parse(await ps(`$m=Get-Content -Raw -LiteralPath '${install}\\resources\\kcoder-release-manifest.json'|ConvertFrom-Json;[pscustomobject]@{Version=(Get-Item '${install}\\kcoder-studio.exe').VersionInfo.ProductVersion;Commit=$m.packagingSource.commit;Dirty=$m.packagingSource.dirty;HostSha256=(Get-FileHash '${install}\\kcoder-studio.exe').Hash.ToLowerInvariant();ManifestSha256=(Get-FileHash '${install}\\resources\\kcoder-release-manifest.json').Hash.ToLowerInvariant();CliSha256=(Get-FileHash '${install}\\resources\\bin\\kcoder.exe').Hash.ToLowerInvariant()}|ConvertTo-Json -Compress`));
  assert.equal(identity.Commit, expectedCommit); assert.equal(identity.Dirty, false); assert.match(identity.Version, /^2\.0\.27/);
  assert.equal(identity.HostSha256, '4110e8b2375521696c0eb73743a840ce63d263a75f0b8d6c341a7ea522586127');
  assert.equal(identity.ManifestSha256, '15d4557973d87551ad3136ef0cef541549f7b6de221bd70421d48065134a957c');
  assert.equal(identity.CliSha256, '0e0fb2e124d725229c6fe1c352e4cb8586f13e384be6f45673fafdd93d34e1d3');
  await record('installed-identity', identity);
  let releaseFirst = false, questionPhase = false;
  const fixture = await startApprovalModelFixture(context, { httpErrorPrompt: 'QA_ERROR', httpErrorStatus: 400, httpErrorMatchLimit: 1, httpErrorMessage: 'QA provider rejected this input', responseSteps: ({ body, requestNumber }) => {
    if (process.env.KCODER_E2E_WINDOWS_EXTENDED === '1' || process.env.KCODER_E2E_WINDOWS_FEEDBACK === '1') return [
      { delta: { reasoning_content: 'Owned installed-package protocol acceptance.' } },
      { delta: { content: 'QA_EXTENDED_DONE_' + requestNumber } },
      { finishReason: 'stop' },
    ];
    const lastUser = body.messages.findLastIndex(m => m.role === 'user' && /QA_(STREAM|APPEND|TOOL|ATTACHMENT|ERROR)/.test(JSON.stringify(m.content)));
    const text = JSON.stringify(body.messages[lastUser]?.content ?? '');
    const started = Date.now();
    if (questionPhase) {
      if (body.messages.at(-1)?.role === 'tool') return [{ delta: { content: 'QA_QUESTION_DONE' } }, { finishReason: 'stop' }];
      assert.ok(body.tools.some(tool => tool.function?.name === 'AskUserQuestion'), 'The actual runtime must advertise the question tool');
      return [{ delta: { tool_calls: [{ index: 0, id: 'qa-owned-question', type: 'function', function: { name: 'AskUserQuestion', arguments: JSON.stringify({ questions: [{ header: 'QA', question: 'Which isolated QA path?', multi_select: false, options: [{ label: 'QA_CONTINUE', description: 'Continue this isolated test.' }, { label: 'QA_OTHER', description: 'The alternative test choice.' }] }] }) } }] } }, { finishReason: 'tool_calls' }];
    }
    const attachmentLine = typeof body.messages[lastUser]?.content === 'string' ? body.messages[lastUser].content.split('\n').find(line => line.startsWith('{"filename"')) : null;
    if (requestNumber === 3 || requestNumber === 5) return [
      { delta: { reasoning_content: 'Inspect the owned fixture file.' } },
      { delta: { tool_calls: [{ index: 0, id: 'qa-owned-read-' + requestNumber, type: 'function', function: { name: 'read', arguments: JSON.stringify({ file_path: requestNumber === 5 ? JSON.parse(attachmentLine).path : root + '\\workspace\\fixture.txt' }) } }] } },
      { finishReason: 'tool_calls' },
    ];
    return [ { delta: { reasoning_content: 'Reasoning for the isolated Windows acceptance.' } },
      { ready: () => Date.now() - started > 900, delta: { content: requestNumber === 2 ? 'QA_APPEND_DONE' : requestNumber === 4 ? 'QA_TOOL_DONE' : requestNumber === 6 ? 'QA_ATTACHMENT_DONE' : requestNumber >= 8 ? 'QA_ERROR_DONE' : 'QA_STREAM_DONE' } }, { ready: () => requestNumber !== 1 || releaseFirst, finishReason: 'stop' } ];
  } });
  const reverse = context.spawnOwned('windows-provider-forward', '/usr/bin/ssh', [...ssh, '-o', 'ExitOnForwardFailure=yes', '-N', '-R', `127.0.0.1:0:127.0.0.1:${new URL(fixture.baseUrl).port}`, target]);
  let forwarding = ''; reverse.stderr.on('data', b => { forwarding += b; });
  const remotePort = await waitFor(() => Number(/Allocated port (\d+)/.exec(forwarding)?.[1]) || null, 15000, 'owned reverse Provider port');
  await ps(`if(Test-Path '${root}'){throw 'Owned root collision'};New-Item -ItemType Directory -Path '${root}'|Out-Null;foreach($n in @('home','profile','workspace','tmp')){New-Item -ItemType Directory -Path (Join-Path '${root}' $n)|Out-Null};$u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;& icacls '${root}' /inheritance:r /grant:r ('*'+$u+':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F'|Out-Null;if($LASTEXITCODE -ne 0){throw 'Private QA directory failed'};& icacls '${root}' /setowner ('*'+$u) /T /C|Out-Null;if($LASTEXITCODE -ne 0){throw 'QA ownership failed'};& icacls '${root}\\home' /inheritance:r /grant:r ('*'+$u+':(OI)(CI)F')|Out-Null;if($LASTEXITCODE -ne 0){throw 'Private Home ACL failed'};[IO.File]::WriteAllText('${root}\\workspace\\fixture.txt','QA_OWNED_FILE_CONTENT',[Text.UTF8Encoding]::new($false));[IO.File]::WriteAllText('${root}\\owner.txt','${owner}');[IO.File]::WriteAllText('${root}\\home\\settings.json','{"providers":{}}',[Text.UTF8Encoding]::new($false));[IO.File]::WriteAllText('${root}\\home\\credentials.json','{}',[Text.UTF8Encoding]::new($false))`);
  const cleanupEvidence = context.pathInArtifacts('windows-cleanup.json');
  context.addCleanup('stop exact Windows QA task and runtime', async () => {
    const receipt = await ps(`if((Get-Content '${root}\\owner.txt' -Raw) -ne '${owner}'){throw 'QA owner changed'};if(Test-Path '${root}\\host.pid'){$id=[int](Get-Content '${root}\\host.pid');$hostProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue;if($hostProcess -and $hostProcess.ExecutablePath -eq '${install}\\kcoder-studio.exe' -and (Test-Path '${root}\\host.created')){if($hostProcess.CreationDate.ToUniversalTime().Ticks -ne [long](Get-Content '${root}\\host.created')){throw 'QA PID reused'};& taskkill /PID $id /T /F|Out-Null}};Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue;[pscustomobject]@{TaskRemoved=!(Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue);OwnedHostStopped=!(Test-Path '${root}\\host.pid') -or !(Get-Process -Id ([int](Get-Content '${root}\\host.pid')) -ErrorAction SilentlyContinue)}|ConvertTo-Json -Compress`);
    await writeFile(cleanupEvidence, JSON.stringify(JSON.parse(receipt), null, 2), { mode: 0o600, flag: 'wx' });
  });
  const config = await context.writeStateJson('launch.json', { root, owner, install });
  for (const [source, leaf] of [[config, 'launch.json'], [fileURLToPath(new URL('./windows-release-acceptance-launch.ps1', import.meta.url)), 'launch.ps1']]) {
    await exec('scp', ['-q', '-o', 'BatchMode=yes', source, `${target}:${root.replaceAll('\\', '/')}/${leaf}`], { timeout: 20000 });
  }
  await ps(`$p=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited;$a=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -File "${root}\\launch.ps1" -Config "${root}\\launch.json"';Register-ScheduledTask -TaskName '${taskName}' -Principal $p -Action $a -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30))|Out-Null;Start-ScheduledTask -TaskName '${taskName}'`);
  const connectInstalled = async label => {
    const cdp = await waitFor(async () => {
        const result = await ps(`if(Test-Path '${root}\\stderr.log'){$log=Get-Content '${root}\\stderr.log' -Raw;if($log){[regex]::Match($log,'DevTools listening on (ws://127.0.0.1:[^\\s]+)').Groups[1].Value}}`);
        return result || null;
    }, 90000, 'installed interactive Electron CDP', 1000);
    const reservation = await reservePort('127.0.0.1'); context.addCleanup('release CDP reservation', reservation.release);
    await reservation.release();
    context.spawnOwned('windows-cdp-forward-' + label, '/usr/bin/ssh', [...ssh, '-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${reservation.port}:127.0.0.1:${new URL(cdp).port}`, target]);
    const endpoint = `http://127.0.0.1:${reservation.port}`; context.registerPort('Windows CDP tunnel', reservation.port);
    await waitFor(() => fetch(endpoint + '/json/version').then(r => r.ok, () => false), 15000, 'CDP tunnel');
    const version = await (await fetch(endpoint + '/json/version')).json();
    browser = await chromium.connectOverCDP(version.webSocketDebuggerUrl.replace(/127\.0\.0\.1:\d+/, '127.0.0.1:' + reservation.port));
    const connected = browser;
    context.addCleanup('disconnect installed Electron CDP ' + label, () => connected.close());
    page = await waitFor(() => browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('http://127.0.0.1:')), 90000, 'installed application page');
    return page;
  };
  await connectInstalled('initial');
  try {
    await page.getByTestId('chat-message-input').waitFor({ timeout: 90000 });
    await record('interactive-window', JSON.parse(await ps(`$p=Get-Process -Id ([int](Get-Content '${root}\\host.pid'));[pscustomobject]@{Pid=$p.Id;Session=$p.SessionId;WindowHandle=[string]$p.MainWindowHandle;Path=$p.Path}|ConvertTo-Json -Compress`)));
    const origin = new URL(page.url()).origin;
    await page.goto(origin + '/settings/personal/models');
    assert.equal(await page.locator('[data-testid^="provider-edit-"]').count(), 0, 'A private fresh QA profile must not inherit personal providers');
    await page.getByTestId('provider-new').click();
    for (const [field, value] of Object.entries({ id: 'windows-qa', endpoint: `http://127.0.0.1:${remotePort}/v1`, model: 'qa-controlled', apiKey: 'qa-synthetic-key' })) await page.getByTestId('provider-' + field).fill(value);
    await page.getByTestId('provider-default').check();
    await page.getByTestId('provider-advanced-settings').locator('summary').click();
    await page.getByTestId('provider-contextWindowTokens').fill('128000');
    await page.getByTestId('provider-maxOutputTokens').fill('4096');
    for (const capability of ['tools', 'vision', 'reasoning']) await page.getByTestId('provider-capability-' + capability).check();
    await page.getByTestId('provider-save').click();
    await page.locator('[data-testid^="provider-edit-windows-qa"]').waitFor({ timeout: 45000 });
    const savedHome = JSON.parse(await ps(`$s=Get-Content -Raw '${root}\\home\\settings.json'|ConvertFrom-Json;[pscustomobject]@{Active=$s.active_provider;ProviderNames=@($s.providers.PSObject.Properties.Name)}|ConvertTo-Json -Compress`));
    assert.equal(savedHome.Active, 'windows-qa'); assert.deepEqual(savedHome.ProviderNames, ['windows-qa']);
    await record('isolated-model-configuration', savedHome);
    assert.equal(await ps(`Test-Path '${root}\\home\\settings.json'`), 'True');
    await page.goto(origin + '/');
    for (let attempt = 0; attempt < 3; attempt++) {
      await page.getByTestId('model-selector-button').click();
      if (await page.getByTestId('model-control-menu-model').waitFor({ timeout: 5000 }).then(() => true, () => false)) break;
    }
    await page.getByTestId('model-control-menu-model').click();
    await page.getByTestId('model-selector-submenu').getByRole('button', { name: 'qa-controlled', exact: true }).click();
    await page.keyboard.press('Escape');
    const dialogSource = fileURLToPath(new URL('./windows-release-acceptance-dialog.ps1', import.meta.url));
    await exec('scp', ['-q', '-o', 'BatchMode=yes', dialogSource, `${target}:${root.replaceAll('\\', '/')}/dialog.ps1`]);
    const nativeDialog = async (action, label = action) => {
      const attempt = randomUUID(), name = 'KCoder-QA-Dialog-' + attempt;
      context.addCleanup('remove owned dialog task ' + attempt, () => ps(`Stop-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue;Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false -ErrorAction SilentlyContinue`));
      await ps(`$p=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited;$a=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -File "${root}\\dialog.ps1" -Root "${root}" -Owner ${owner} -Action ${action} -Attempt ${attempt}';Register-ScheduledTask -TaskName '${name}' -Principal $p -Action $a -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 30))|Out-Null;Start-ScheduledTask -TaskName '${name}'`);
      const result = await waitFor(async () => {
        const json = await ps(`if(Test-Path '${root}\\dialog-${attempt}.json'){Get-Content -Raw -Encoding UTF8 '${root}\\dialog-${attempt}.json'}`);
        if (!json) return null;
        const value = JSON.parse(json); return ['action_completed', 'failed_or_unknown'].includes(value.status) ? value : null;
      }, 25000, 'owned native save dialog ' + action, 500);
      await context.writeArtifactJson('native-dialog-' + label + '.json', result);
      assert.equal(result.status, 'action_completed', result.error);
    };
    if (process.env.KCODER_E2E_WINDOWS_FEEDBACK === '1') {
      const { runInstalledFeedbackFlows } = await import('./windows-release-acceptance-feedback.mjs');
      await runInstalledFeedbackFlows({ context, page, fixture, record, ps, root, nativeDialog, exec, target });
      await context.writeArtifactJson('acceptance.json', evidence);
      return evidence;
    }
    if (process.env.KCODER_E2E_WINDOWS_EXTENDED === '1') {
      const { runExtendedInstalledFlows } = await import('./windows-release-acceptance-flows.mjs');
      await runExtendedInstalledFlows({ context, page, fixture, record, ps, root, taskName, connectInstalled });
      await context.writeArtifactJson('acceptance.json', evidence);
      return evidence;
    }
    const editor = page.getByTestId('chat-message-input');
    const transcript = page.getByTestId('desktop-chat-scroll-content');
    const send = async text => { await editor.click(); await page.keyboard.insertText(text); await page.getByTestId('send-message-button').click(); };
    await send('QA_STREAM');
    await transcript.getByText('QA_STREAM_DONE', { exact: true }).waitFor({ timeout: 60000 });
    await send('QA_APPEND');
    const queueTrigger = page.getByTestId('composer-status-trigger-queue');
    await queueTrigger.waitFor({ timeout: 20000 });
    if (await queueTrigger.getAttribute('aria-expanded') !== 'true') await queueTrigger.click();
    const queued = page.locator('[data-testid^="conversation-queue-row-"]').filter({ hasText: 'QA_APPEND' });
    await queued.waitFor({ timeout: 20000 });
    await page.screenshot({ path: context.pathInArtifacts('queue-running.png') });
    releaseFirst = true;
    await record('create-stream-and-queued-followup');
    await transcript.getByText('QA_APPEND_DONE', { exact: true }).waitFor({ timeout: 60000 });
    await queued.waitFor({ state: 'detached', timeout: 20000 });
    await queueTrigger.waitFor({ state: 'detached', timeout: 20000 });
    await record('append-same-task-and-queue-disappears');
    await send('QA_TOOL');
    await transcript.getByText('QA_TOOL_DONE', { exact: true }).waitFor({ timeout: 60000 });
    assert.ok(fixture.requests.some(b => b.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('QA_OWNED_FILE_CONTENT'))));
    await record('real-packaged-read-tool-roundtrip');
    await page.getByTestId('attachment-file-input').setInputFiles({ name: 'qa-attachment.txt', mimeType: 'text/plain', buffer: Buffer.from('QA_ATTACHMENT_FILE_CONTENT') });
    await page.getByTestId('attachment-badge').waitFor({ timeout: 30000 });
    await send('QA_ATTACHMENT');
    await transcript.getByText('QA_ATTACHMENT_DONE', { exact: true }).waitFor({ timeout: 60000 });
    assert.ok(fixture.requests.some(b => JSON.stringify(b.messages).includes('QA_ATTACHMENT_FILE_CONTENT')));
    await record('attachment-upload-send');
    await page.reload();
    await transcript.getByText('QA_ATTACHMENT_DONE', { exact: true }).waitFor({ timeout: 60000 });
    await record('task-history-restoration');
    await send('QA_ERROR');
    await page.getByTestId('assistant-error-retry').waitFor({ timeout: 60000 });
    await page.screenshot({ path: context.pathInArtifacts('provider-error.png') });
    await page.getByTestId('assistant-error-retry').click();
    await transcript.getByText('QA_ERROR_DONE', { exact: true }).waitFor({ timeout: 60000 });
    await record('provider-error-and-explicit-retry');
    await page.screenshot({ path: context.pathInArtifacts('conversation.png') });
    await page.getByTestId('task-feedback-button').click();
    await page.getByTestId('task-feedback-dialog-overlay').waitFor();
    for (const name of ['runtimeLogs', 'taskInfo', 'screenshot', 'systemInfo']) assert.equal(await page.getByTestId(`task-feedback-${name}-checkbox`).isEnabled(), true);
    await page.screenshot({ path: context.pathInArtifacts('feedback-disclosure.png') });
    await page.getByTestId('task-feedback-cancel-button').click();
    await record('feedback-options-and-cancel');
    await page.getByTestId('task-feedback-button').click();
    await page.getByTestId('task-feedback-note').fill('QA_NOTE api_key=qa-sensitive-value');
    await page.getByTestId('task-feedback-export-button').click();
    await nativeDialog('cancel');
    await page.getByTestId('task-feedback-export-button').waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await page.getByTestId('task-feedback-export-button').isEnabled(), true);
    await record('native-save-cancellation');
    await page.getByTestId('task-feedback-cancel-button').click();
    const taskUrl = page.url();
    await page.goto(origin + '/settings');
    await page.getByTestId('general-language-en-button').click();
    await waitFor(() => page.getByTestId('general-language-en-button').getAttribute('aria-pressed').then(v => v === 'true'), 15000, 'English application preference');
    await page.goto(taskUrl);
    await transcript.getByText('QA_ERROR_DONE', { exact: true }).waitFor({ timeout: 60000 });
    await page.getByTestId('task-feedback-button').click();
    const englishDisclosure = await page.getByTestId('task-feedback-dialog-overlay').innerText();
    assert.ok(englishDisclosure.includes('full transcript'));
    assert.ok(englishDisclosure.includes('Image content is not redacted'));
    await page.screenshot({ path: context.pathInArtifacts('feedback-disclosure-en.png') });
    await page.getByTestId('task-feedback-note').fill('QA_NOTE api_key=qa-sensitive-value');
    await record('english-export-disclosure');
    for (const part of ['runtimeLogs', 'taskInfo', 'screenshot', 'systemInfo']) await page.getByTestId(`task-feedback-${part}-checkbox`).check();
    await page.getByTestId('task-feedback-export-button').click();
    await nativeDialog('save');
    await page.getByText(/KC-[a-f0-9-]{36}/).first().waitFor({ timeout: 20000 });
    const exportedFilename = (await page.getByTestId('task-feedback-dialog-overlay').getByText(/^kcoder-feedback-KC-[a-f0-9-]{36}\.zip$/).textContent()).trim();
    assert.match(exportedFilename, /^kcoder-feedback-KC-[a-f0-9-]{36}\.zip$/);
    await ps(`$file=Join-Path $env:USERPROFILE 'Downloads\\${exportedFilename}';if(!(Test-Path -LiteralPath $file)){throw 'Completed native export file not found'};if(Test-Path '${root}\\feedback.zip'){throw 'Owned export destination exists'};Move-Item -LiteralPath $file -Destination '${root}\\feedback.zip'`);
    const localZip = context.pathInArtifacts('feedback.zip');
    await exec('scp', ['-q', '-o', 'BatchMode=yes', `${target}:${root.replaceAll('\\', '/')}/feedback.zip`, localZip]);
    const { default: JSZip } = await import('../../renderer/node_modules/jszip/lib/index.js');
    const zip = await JSZip.loadAsync(await readFile(localZip));
    for (const name of ['report.md', 'manifest.json', 'context/task.json', 'environment.json', 'screenshot.png', 'logs/runtime.log']) assert.ok(zip.file(name), name);
    assert.equal(JSON.parse(await zip.file('manifest.json').async('string')).reportId, exportedFilename.slice('kcoder-feedback-'.length, -4));
    assert.ok((await zip.file('screenshot.png').async('nodebuffer')).length > 100);
    assert.ok((await zip.file('context/task.json').async('string')).includes('QA_TOOL_DONE'));
    assert.ok(!(await zip.file('report.md').async('string')).includes('qa-sensitive-value'));
    await record('native-save-and-zip-content', { entries: Object.keys(zip.files), commonCredentialPatternRedacted: true, screenshotUnchanged: true });
    await page.getByTestId('task-feedback-cancel-button').click();
    const windowState = await page.evaluate(async () => {
      const host = window.kcoderDesktopHost;
      const before = await host.windowAction('isMaximized');
      await host.windowAction('toggleMaximize');
      const toggled = await host.windowAction('isMaximized');
      await host.windowAction('toggleMaximize');
      const restored = await host.windowAction('isMaximized');
      const tray = await host.getTrayCapabilities();
      if (tray.available) { await host.hideToTray(); await host.windowAction('show'); }
      await host.windowAction('minimize');
      await host.windowAction('show');
      return { before, toggled, restored, tray };
    });
    assert.notEqual(windowState.before, windowState.toggled); assert.equal(windowState.restored, windowState.before);
    await record('window-maximize-minimize-show-ipc', windowState);
    if (process.env.KCODER_E2E_WINDOWS_QUESTION === '1') {
      await page.getByTestId('composer-permission-selector').click(); await page.getByTestId('permission-mode-ask').click();
      questionPhase = true;
      await send('QA_QUESTION');
      const question = page.getByTestId('request-user-input-card');
      await question.waitFor({ timeout: 30000 });
      await question.locator('[data-testid^="request-user-input-option-"]').first().click();
      await question.getByTestId('request-user-input-submit-button').click();
      await transcript.getByText('QA_QUESTION_DONE', { exact: true }).waitFor({ timeout: 30000 });
      assert.ok(fixture.requests.some(b => b.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('QA_CONTINUE'))));
      await page.reload();
      await transcript.getByText('QA_QUESTION_DONE', { exact: true }).waitFor({ timeout: 30000 });
      const answer = transcript.getByTestId('message-assistant').filter({ hasText: 'QA_QUESTION_DONE' });
      for (let i = 0; i < 3; i++) {
        const collapsed = answer.locator('button[aria-expanded="false"]');
        if (!await collapsed.count()) break;
        await collapsed.first().click();
      }
      const summary = answer.getByTestId('request-user-input-summary').filter({ hasText: /^Asked 1 question\(s\)/ });
      await summary.waitFor();
      assert.ok((await summary.innerText()).includes('Which isolated QA path?')); assert.ok((await summary.innerText()).includes('QA_CONTINUE'));
      await page.screenshot({ path: context.pathInArtifacts('question-history.png') });
      questionPhase = false;
      await record('question-answer-and-full-record-restoration');
    }
    if (process.env.KCODER_E2E_REAL_MODEL === '1') {
      const dotenv = await readFile(new URL('../../../../.env', import.meta.url), 'utf8');
      const match = /^\s*KUNLUNMETA_BASE_API_KEY\s*=\s*(.+)$/m.exec(dotenv);
      assert.ok(match, 'UNMET_PREREQUISITE: approved model credential missing');
      const key = match[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      assert.ok(key.length > 8, 'UNMET_PREREQUISITE: approved model credential is empty');
      context.registerSecret(key);
      const approved = JSON.parse(await ps(`$s=Get-Content -Raw -Encoding UTF8 (Join-Path $env:USERPROFILE '.config\\kcoder\\settings.json')|ConvertFrom-Json;$p=$s.providers.'kunlunmeta-flash';[pscustomobject]@{endpoint=$p.endpoint;format=$p.api_format;model=$p.default_model}|ConvertTo-Json -Compress`));
      assert.equal(approved.format, 'anthropic_messages'); assert.ok(approved.model);
      await page.goto(origin + '/settings/personal/models');
      await page.getByTestId('provider-new').click();
      for (const [field, value] of Object.entries({ id: 'windows-qa-real', endpoint: approved.endpoint, model: approved.model, apiKey: key })) await page.getByTestId('provider-' + field).fill(value);
      await page.getByTestId('provider-format').selectOption(approved.format);
      await page.getByTestId('provider-default').check();
      await page.getByTestId('provider-advanced-settings').locator('summary').click();
      await page.getByTestId('provider-contextWindowTokens').fill('32000');
      await page.getByTestId('provider-maxOutputTokens').fill('256');
      await page.getByTestId('provider-save').click();
      if (approved.endpoint.startsWith('http://')) await page.getByTestId('provider-plaintext-dialog-confirm').click();
      await page.locator('[data-testid^="provider-edit-windows-qa-real"]').waitFor({ timeout: 30000 });
      await page.goto(origin + '/'); await page.getByTestId('new-chat-button').click();
      await page.getByTestId('model-selector-button').click(); await page.getByTestId('model-control-menu-model').click();
      await page.getByTestId('model-selector-submenu').getByRole('button', { name: approved.model, exact: true }).click(); await page.keyboard.press('Escape');
      await send('Compute 2 + 2. Reply with the single digit only. Do not use tools.');
      await waitFor(async () => {
        const error = page.getByTestId('assistant-error-retry');
        if (await error.isVisible()) throw new Error('Real provider turn failed; no blind resend');
        return await transcript.getByTestId('message-assistant').filter({ hasText: /4/ }).isVisible();
      }, 100000, 'bounded real model reply', 500);
      await page.screenshot({ path: context.pathInArtifacts('real-model.png') });
      await record('one-bounded-real-model-turn', { provider: 'windows-qa-real', model: approved.model, maxOutputTokens: 256, maxRetries: 0, maxDurationSeconds: 90, promptContainsPersonalData: false });
    }
    await context.writeArtifactJson('provider-observations.json', { requests: fixture.requests.length, models: [...new Set(fixture.requests.map(r => r.model))] });
    await context.writeArtifactJson('acceptance.json', evidence);
    return evidence;
  } catch (error) {
    await context.writeArtifactJson('provider-failure-observations.json', { requests: fixture.requests.map((b, i) => ({ number: i + 1, roles: b.messages.map(m => m.role), toolNames: b.messages.filter(m => m.tool_calls).flatMap(m => m.tool_calls.map(t => t.function?.name)), hasOwnedFile: JSON.stringify(b.messages).includes('QA_OWNED_FILE_CONTENT'), lastContent: JSON.stringify(b.messages.at(-1)?.content).slice(0, 1200) })) });
    await page.screenshot({ path: context.pathInArtifacts('failure.png') }).catch(() => {});
    await context.writeArtifactJson('failure-ui.json', { message: error.message, text: await page.locator('body').innerText().catch(() => '') });
    throw error;
  }
});
