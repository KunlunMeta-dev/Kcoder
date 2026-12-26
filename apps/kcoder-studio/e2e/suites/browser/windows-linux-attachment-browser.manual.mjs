import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const imageName = '由 Windows 打开图.png';
const textName = '由 Windows 打开文本.txt';
const text = 'OWNED_WINDOWS_LINUX_预览正文';
const prompt = 'OWNED_WINDOWS_LINUX_SEND_ONCE';
const reply = 'OWNED_WINDOWS_LINUX_ATTACHMENT_RESULT';
const seedPrompt = 'OWNED_RESTORATION_PROOF';
const seedReply = 'OWNED_RESTORATION_READY';
const taskTitle = 'Owned Windows to Linux attachment fixture';

const observedMethods = new Set([
  'thread/resume', 'thread/read', 'thread/read/indexed', 'thread/transcript/read', 'thread/transcript/refresh',
  'attachment/save', 'attachment/upload/start', 'attachment/upload/chunk', 'attachment/upload/finish',
  'attachment/read', 'attachment/read/chunk', 'gateway/attachments/retain', 'turn/start',
]);

function attachmentWireEvidence(page, threadId, workspace) {
  const events = [];
  const recordingStarted = performance.now();
  const normalized = path => typeof path === 'string' ? path.replaceAll('\\', '/').replace(/\/$/, '') : '';
  const safeId = identifier => typeof identifier === 'string' && /^[a-zA-Z0-9_.-]{1,48}$/.test(identifier) ? identifier : undefined;
  page.on('websocket', socket => {
    const address = new URL(socket.url());
    if (address.pathname !== '/rpc') return;
    const pending = new Map();
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || events.length >= 80) return;
      let frame;
      try { frame = JSON.parse(payload); } catch { return; }
      if (!observedMethods.has(frame.method) || frame.id === undefined) return;
      const params = frame.params ?? {};
      const scopeThread = params.threadId ?? params.thread_id;
      const event = { method: frame.method, atMs: Math.round(performance.now() - recordingStarted),
        thread: scopeThread == null ? 'unspecified' : scopeThread === threadId ? 'original' : 'different',
        socketWorkspace: address.searchParams.has('workspace') ? normalized(address.searchParams.get('workspace')) === normalized(workspace) : 'default',
        fileSize: Number.isSafeInteger(params.size) && params.size >= 0 ? params.size : undefined };
      events.push(event);
      pending.set(frame.id, event);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      let frame;
      try { frame = JSON.parse(payload); } catch { return; }
      const event = pending.get(frame.id);
      if (!event || frame.method) return;
      pending.delete(frame.id);
      const result = frame.result ?? {};
      event.response = frame.error ? 'error' : 'received';
      if (frame.error) {
        event.errorCode = Number.isInteger(frame.error.code) ? frame.error.code : undefined;
        event.errorKind = safeId(frame.error.data?.kind ?? frame.error.data?.code);
      }
      if (result.thread) {
        event.originalThread = result.thread.id === threadId;
        event.originalWorkspace = normalized(result.thread.cwd) === normalized(workspace);
      }
      if (typeof result.path === 'string') event.receivedAttachmentReference = true;
      if (typeof result.contentBase64 === 'string' && result.contentBase64.length < 4096) {
        const bytes = Buffer.from(result.contentBase64, 'base64');
        event.byteLength = bytes.length;
        event.sha256 = createHash('sha256').update(bytes).digest('hex');
      }
    });
  });
  return events;
}

if (process.platform === 'win32') {
  const root = process.env.KCODER_E2E_ORDINARY_ROOT;
  assert.ok(root);
  const actorResult = join(root, 'actor-result.json');
  const safeError = error => String(error?.message ?? error).replace(/[a-zA-Z0-9_-]{32,}/g, '[redacted]').slice(0, 768);
  await writeFile(actorResult, JSON.stringify({ passed: false, stage: 'ordinary-browser-entered' }), { flag: 'wx' });
  process.once('uncaughtException', error => {
    writeFileSync(actorResult, JSON.stringify({ passed: false, stage: 'browser-event-failure', reason: safeError(error) }));
    process.exit(1);
  });
  try { await windowsBrowser(); }
  catch (error) {
    const current = JSON.parse(await readFile(actorResult, 'utf8'));
    if (current.stage === 'ordinary-browser-entered') {
      await writeFile(actorResult, JSON.stringify({ passed: false, stage: 'browser-setup', reason: safeError(error) }));
    }
    process.exitCode = 1;
  }
} else await linuxCoordinator();

async function windowsBrowser() {
  const { openBrowser } = await import('./windows-qa-browser.mjs');
  const root = process.env.KCODER_E2E_ORDINARY_ROOT;
  const statePath = join(root, 'owned-handoff.json');
  const { baseUrl, token, threadId, workspace } = JSON.parse(await readFile(statePath, 'utf8'));
  await unlink(statePath);
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(token, /^[a-zA-Z0-9_-]{32}$/);
  assert.match(threadId, /^[a-zA-Z0-9_-]+$/);
  assert.ok(typeof workspace === 'string' && workspace.startsWith('/'));
  await mkdir(join(root, 'state'));
  const browser = await openBrowser({ root, baseUrl });
  const { page } = browser;
  let browserErrors = 0;
  page.on('pageerror', () => browserErrors++);
  const wire = attachmentWireEvidence(page, threadId, workspace);
  await page.addInitScript(({ imageName, textName }) => {
    window.__ownedFileObservation = [];
    for (const kind of ['input', 'change']) {
      document.addEventListener(kind, event => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== 'file' || window.__ownedFileObservation.length >= 8) return;
        window.__ownedFileObservation.push({ kind, attached: input.isConnected, desktop: input.dataset.testid === 'attachment-file-input',
          files: Array.from(input.files ?? []).slice(0, 3).map(file => ({ owned: [imageName, textName].includes(file.name), bytes: file.size,
            kind: file.type === 'image/png' ? 'png' : file.type === 'text/plain' ? 'text' : 'other' })) });
      }, true);
    }
  }, { imageName, textName });
  const route = `${baseUrl}/runtime-tasks?${new URLSearchParams({ deviceId: 'local', taskId: `kcoder:local:${threadId}` })}`;
  const snapshots = [];
  const draftSnapshot = async checkpoint => {
    const state = await page.evaluate(({ expected, draft }) => {
      const count = id => document.querySelectorAll(`[data-testid="${id}"]`).length;
      const locationParams = new URLSearchParams(location.search);
      const composer = document.querySelector('[data-testid="chat-message-input"]');
      const badge = document.querySelector('[data-testid="attachment-error-badge"]');
      const error = badge?.textContent ?? '';
      const errorKind = !badge ? null : /未连接|connect/i.test(error) ? 'target-connection' :
        /大小|大小限制|too large|size/i.test(error) ? 'file-size' : /permission|denied|权限/i.test(error) ? 'permission' : 'attachment-error';
      return { taskRoute: location.pathname === '/runtime-tasks' && locationParams.get('deviceId') === 'local' && locationParams.get('taskId') === expected,
        draftPresent: (composer?.textContent ?? '').includes(draft), composers: count('chat-message-input'),
        fileInputs: count('attachment-file-input'), loading: count('uploading-attachment-badge'), badges: count('attachment-badge'),
        imagePreview: count('attachment-image-preview'), imageError: count('attachment-image-preview-error'),
        textPreview: count('attachment-text-preview'), errorKind, fileEvents: window.__ownedFileObservation };
    }, { expected: `kcoder:local:${threadId}`, draft: prompt });
    snapshots.push({ checkpoint, ...state });
  };
  let stage = 'sign-in';
  let viewport;
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(baseUrl);
    const form = page.locator('#gateway-login');
    await form.locator('input[name=token]').fill(token);
    await Promise.all([page.waitForURL(`${baseUrl}/`), form.locator('button[type=submit]').click()]);
    stage = 'restore-original-conversation';
    await page.goto(route);
    await page.getByTestId('workbench-pane-task-title').getByText(taskTitle, { exact: true }).waitFor({ timeout: 30_000 });
    await page.getByTestId('message-user').filter({ hasText: seedPrompt }).waitFor();
    await page.getByTestId('message-assistant').filter({ hasText: seedReply }).waitFor();
    assert.equal(page.url(), route);
    const composer = page.getByTestId('project-chat-composer').filter({ visible: true });
    const editor = composer.getByTestId('chat-message-input');
    const fileInput = composer.getByTestId('attachment-file-input');
    await fileInput.waitFor({ state: 'attached' });
    await draftSnapshot('restored-original');
    stage = 'attach-and-send';
    await editor.fill(prompt);
    viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight,
      composerToolbar: !!document.querySelector('[data-testid="composer-toolbar"]'),
      desktopFileInput: !!document.querySelector('[data-testid="attachment-file-input"]'),
      mobileImageInput: !!document.querySelector('[data-testid="mobile-image-file-input"]') }));
    await draftSnapshot('filled-restored-draft');
    await fileInput.setInputFiles([
      { name: imageName, mimeType: 'image/png', buffer: image },
      { name: textName, mimeType: 'text/plain', buffer: Buffer.from(text) },
    ]);
    await draftSnapshot('selected-files');
    for (const delay of [200, 600, 1200]) {
      if (await composer.getByTestId('attachment-image-preview').count()) break;
      await sleep(delay);
      await draftSnapshot(`after-${delay}ms-interval`);
    }
    await composer.getByTestId('attachment-image-preview').waitFor({ timeout: 20_000 });
    assert.equal(await page.getByTestId('attachment-text-preview').innerText(), text);
    await page.getByTestId('send-message-button').click();
    const acknowledgements = page.getByTestId('message-assistant').filter({ hasText: reply });
    await acknowledgements.waitFor({ timeout: 30_000 });
    stage = 'reopen-and-preview';
    await page.reload();
    await acknowledgements.waitFor({ timeout: 30_000 });
    assert.equal(new URL(page.url()).searchParams.get('taskId'), `kcoder:local:${threadId}`);
    const row = page.getByTestId('message-user').filter({ hasText: prompt });
    const thumb = row.getByAltText(imageName, { exact: true });
    await thumb.waitFor({ timeout: 20_000 });
    await thumb.click();
    const lightbox = page.getByTestId('attachment-image-lightbox');
    const visual = await lightbox.getByTestId('attachment-image-lightbox-image').evaluate(async element => {
      await element.decode();
      const canvas = document.createElement('canvas');
      canvas.width = element.naturalWidth;
      canvas.height = element.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(element, 0, 0);
      return { width: canvas.width, height: canvas.height, pixel: [...context.getImageData(0, 0, 1, 1).data] };
    });
    assert.deepEqual(visual, { width: 1, height: 1, pixel: [0, 0, 0, 255] });
    await lightbox.getByTestId('attachment-image-lightbox-close').click();
    await row.getByTestId('message-text-attachment').click();
    const preview = page.getByTestId('message-text-attachment-dialog');
    const content = preview.getByTestId('message-text-attachment-content');
    await content.waitFor({ timeout: 20_000 });
    assert.equal(await content.innerText(), text);
    await preview.getByTestId('message-text-attachment-dialog-close').click();
    assert.equal(browserErrors, 0);
    await writeFile(join(root, 'actor-result.json'), JSON.stringify({ passed: true, threadId, viewport, visual, previewText: text,
      sameConversationAfterReload: true, ordinaryBrowser: true, platform: process.platform, wire, snapshots }));
  } catch (error) {
    await draftSnapshot('terminal-failure').catch(() => {});
    await writeFile(join(root, 'actor-result.json'), JSON.stringify({ passed: false, stage, viewport,
      browserErrors, wire, snapshots, reason: String(error.message).replaceAll(token, '[redacted]').slice(0, 768) }));
    throw error;
  } finally { await browser.close(); }
}

async function linuxCoordinator() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.KCODER_E2E_WINDOWS_REVERSE_ATTACHMENT_PREVIEW, '1');
  const { repoRoot, requireExecutable, runE2E, waitFor } = await import('../../harness/run-context.mjs');
  const { startApprovalModelFixture } = await import('../../harness/approval-model.mjs');
  const { startGateway } = await import('../../harness/gateway.mjs');
  const { login } = await import('../../harness/http.mjs');
  const { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } = await import('../../harness/rpc.mjs');
  const { materializeWorkspace } = await import('../../harness/workspace-fixture.mjs');
  const { runKeyringWindowsCommand } = await import('../../harness/windows-keyring-logon.mjs');
  const { psLiteral } = await import('../../harness/windows-owned-root.mjs');
  await runE2E(import.meta.url, { testId: 'windows-ordinary-chromium-linux-attachment-preview', tier: 'diagnostic', retainSuccessEvidence: true,
    modelPolicy: 'Owned Windows browser and real Linux Gateway and app-server. Two bounded loopback replies, no external model or personal account.' }, async context => {
    const target = process.env.KCODER_E2E_WINDOWS_SSH_TARGET;
    assert.match(target ?? '', /^(?!-)[\w.-]+@(?:[\w.-]+|\[[\da-fA-F:]+\])$/, 'KCODER_E2E_WINDOWS_SSH_TARGET must name the owned test host');
    const owner = randomUUID();
    const user = `kc_e2e_${owner.slice(0, 8)}`;
    const remote = `D:\\kcoder-installer-${owner}`;
    const kit = resolve(process.env.KCODER_E2E_WINDOWS_ORDINARY_BROWSER_KIT);
    const bootstrap = resolve(process.env.KCODER_E2E_WINDOWS_ORDINARY_LOADER);
    const authorityRoot = join(dirname(bootstrap), 'authority');
    const linuxBin = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'isolated Linux Native');
    const token = randomBytes(24).toString('base64url');
    context.registerSecret(token);
    const fixture = await startApprovalModelFixture(context, { textOnly: true,
      textOnlyResponse: ({ userText }) => userText.includes(seedPrompt) ? seedReply : reply });
    const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'windows-linux-attachment-preview' });
    const settingsFile = await context.writeStateJson('profile/settings.json', { credential_store: 'file', active_provider: 'owned', max_retries: 0,
      memory: { observer_mode: 'disabled', structured_enabled: false, legacy_prompt_enabled: false }, session_memory: { enabled: false },
      integrations: { office: { enabled: false }, connectivity: { enabled: false }, services: { enabled: false } },
      providers: { owned: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: fixture.baseUrl,
        default_model: 'owned-model', no_proxy: true, discover_models: false, context_window_tokens: 128000, max_output_tokens: 256, output_headroom_tokens: 1024 } } });
    const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned Linux workspace', workspace, transport: 'local', command: linuxBin, settingsFile }]);
    const gateway = await startGateway(context, { label: 'owned-linux-gateway', workspace, serversFile, kcoderBin: linuxBin, authToken: token,
      env: { KCODER_CONFIG_DIR: context.pathInState('profile'), KCODER_STUDIO_WEB_ROOT: process.env.KCODER_E2E_RENDERER_ROOT } });
    const cookie = await login(gateway.baseUrl, token);
    context.registerSecret(cookie);
    const connect = async label => {
      const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', 'cookie-auth'), { headers: { Cookie: cookie, Origin: gateway.baseUrl } });
      context.addCleanup(`close ${label}`, () => closeRpcAndWait(rpc));
      await initializeRpc(rpc, label);
      return rpc;
    };
    const seed = await connect('owned Linux seed');
    const { thread } = await seed.request('thread/start', { cwd: workspace });
    assert.equal(thread.cwd, workspace);
    const { turn } = await seed.request('turn/start', { threadId: thread.id, clientMessageId: randomUUID(),
      input: [{ type: 'text', text: seedPrompt }] });
    const seeded = await seed.waitFor(frame => frame.method === 'turn/completed' && frame.params?.threadId === thread.id
      && frame.params?.turnId === turn.id, 30_000, 'owned text restoration marker');
    assert.equal(seeded.params.turn.status, 'completed');
    await seed.request('thread/metadata/update', { threadId: thread.id, title: taskTitle });
    await closeRpcAndWait(seed);

    const sshOptions = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '-o', 'ControlPath=none'];
    let sequence = 0;
    const execute = (command, args, options) => runKeyringWindowsCommand(context, target, `windows-browser-${++sequence}`, command, [...sshOptions, ...args], options);
    const ps = (script, options) => execute('ssh', ['-T', target, 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(`$ErrorActionPreference='Stop';${script}`, 'utf16le').toString('base64')], options);
    const stage = context.spawnOwned('stage-existing-ordinary-windows-actor', 'python3', [bootstrap, 'stage', '--owner', owner]);
    await waitFor(() => stage.exitCode !== null, 35_000, 'Windows fixture directory', 50, context.abortSignal);
    assert.equal(stage.exitCode, 0);
    let cleanupReady = false;
    context.addCleanup('confirm isolated Windows actor and root removed', async () => {
      const proof = await ps(`$r=${psLiteral(remote)};if(!(Test-Path -LiteralPath $r)){@{directoryAbsent=$true}|ConvertTo-Json -Compress;exit};if((Get-Content -LiteralPath (Join-Path $r '.owner.json') -Raw|ConvertFrom-Json).owner -cne ${psLiteral(owner)}){throw 'Owner changed'};${cleanupReady
        ? `& (Join-Path $r 'authority\\cleanup.ps1') -RunRoot $r -Owner ${psLiteral(owner)} -Username ${psLiteral(user)} -RequireExited`
        : `[IO.Directory]::Delete($r,$true);@{directoryAbsent=!(Test-Path -LiteralPath $r)}|ConvertTo-Json -Compress`}`, { cleanup: true, timeoutMs: 85_000 });
      await context.writeArtifactJsonInternal('windows-exact-cleanup.json', JSON.parse(proof.trim()));
    });
    const handoff = await context.writeStateJson('owned-handoff.json', { baseUrl: gateway.baseUrl, token, threadId: thread.id, workspace });
    const authority = ['cleanup.ps1', 'desktop.cs', 'ordinary-actor.ps1', 'ordinary-controller.mjs', 'ordinary-controller.ps1',
      'ordinary-token.cs', 'owned-process.mjs', 'profile.ps1', 'windows-stdin-bridge.mjs', 'probe-supervisor.exe'];
    const supervisorSha = createHash('sha256').update(await readFile(join(authorityRoot, 'probe-supervisor.exe'))).digest('hex');
    const browserHelper = await readFile(join(kit, 'fixture', 'windows-qa-browser.mjs'), 'utf8');
    const proxyPeer = "server.on('connection', socket => { peer.add(socket); socket.once('close', () => peer.delete(socket)); });";
    assert.equal(browserHelper.split(proxyPeer).length, 2, 'Known isolated Chromium helper required');
    const stagedBrowserHelper = context.pathInState('windows-qa-browser.mjs');
    // Background requests intentionally rejected by the fixture proxy may reset their sockets.
    await writeFile(stagedBrowserHelper, browserHelper.replace(proxyPeer, proxyPeer.replace(
      'peer.add(socket);', "peer.add(socket); socket.on('error', () => socket.destroy());")));
    const browserFiles = [stagedBrowserHelper, join(kit, 'pw.tgz')];
    const uploadTo = (paths, dest) => execute('scp', [...paths, `${target}:${remote.replaceAll('\\', '/')}/${dest}`], { timeoutMs: 60_000 });
    const runner = context.pathInState('ordinary-runner.mjs');
    await writeFile(runner, await readFile(fileURLToPath(import.meta.url)));
    await uploadTo(authority.map(name => join(authorityRoot, name)), 'authority/');
    cleanupReady = true;
    await uploadTo([...browserFiles, runner, handoff], 'fixture/');
    const driverSha = createHash('sha256').update(await readFile(join(kit, 'pw.tgz'))).digest('hex');
    await ps(`$p=${psLiteral(`${remote}\\fixture`)};$tar=Join-Path $p 'pw.tgz';if((Get-FileHash -LiteralPath $tar).Hash.ToLowerInvariant() -cne ${psLiteral(driverSha)}){throw 'Driver bytes changed'};& (Join-Path $env:SystemRoot 'System32\\tar.exe') -xf $tar -C $p;if($LASTEXITCODE -ne 0){throw 'Driver extraction failed'}`);

    const reverse = context.spawnOwned('private-reverse-gateway-forward', 'ssh', [...sshOptions, '-T', '-N', '-o', 'ExitOnForwardFailure=yes',
      '-R', `127.0.0.1:${gateway.port}:127.0.0.1:${gateway.port}`, target]);
    await waitFor(async () => {
      assert.equal(reverse.exitCode, null, 'owned reverse tunnel must remain live');
      try {
        const status = (await ps(`& (Join-Path $env:SystemRoot 'System32\\curl.exe') -s -o NUL -w '%{http_code}' --noproxy '*' ${psLiteral(gateway.baseUrl)}`)).trim();
        return status === '401' || status === '200';
      } catch { return false; }
    }, 18_000, 'same-origin private Windows Gateway loopback', 100, context.abortSignal);
    const output = context.pathInArtifacts('windows-browser-actor.json');
    const run = context.spawnOwned('run-existing-ordinary-windows-actor', 'python3', [bootstrap, 'run', '--owner', owner, '--supervisor-sha256', supervisorSha, '--output', output]);
    await waitFor(() => run.exitCode !== null, 100_000, 'owned Windows Chromium result and cleanup', 100, context.abortSignal);
    const rawOutput = (await readFile(output, 'utf8')).trim();
    assert.ok(rawOutput, 'The ordinary controller exited before reporting a receipt');
    const actor = JSON.parse(rawOutput);
    assert.equal(run.exitCode, 0, JSON.stringify({ failure: actor.failure, actor: actor.actor, cleanupFailure: actor.cleanupFailure }));
    assert.equal(actor.ordinary, true);
    assert.equal(actor.nativeJobClosed, true);
    assert.equal(actor.actor.passed, true);
    assert.equal(actor.actor.threadId, thread.id);
    assert.equal(actor.cleanup.cleaned, true);
    const reader = await connect('owned Linux history');
    const history = await reader.request('thread/read', { threadId: thread.id });
    assert.equal(history.thread.id, thread.id);
    assert.equal(history.messages.filter(message => message.role === 'user').length, 2);
    for (const marker of [seedPrompt, seedReply, prompt, reply]) assert.ok(JSON.stringify(history.messages).includes(marker));
    assert.equal(fixture.requests.length, 2, 'one seed and one attachment turn, no model replay');
    return { passed: true, browser: actor.actor, ordinary: actor.ordinary, originalLinuxHistory: true, providerRequests: 2 };
  });
}
