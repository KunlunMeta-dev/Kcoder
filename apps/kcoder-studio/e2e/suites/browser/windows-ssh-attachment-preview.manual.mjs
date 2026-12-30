import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chown, copyFile, mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { login } from '../../harness/http.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { runKeyringWindowsCommand } from '../../harness/windows-keyring-logon.mjs';
import { ownedCreationScript, psLiteral } from '../../harness/windows-owned-root.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

const browserOnly = process.argv[2] === '--owned-browser';
const remoteId = 'owned-windows-ssh';
const localId = 'local';
const prompt = 'OWNED_CROSS_HOST_ATTACHMENT_REQUEST';
const reply = 'OWNED_CROSS_HOST_ATTACHMENT_ACK';
const imageName = '跨主机预览.png';
const textName = '跨主机说明.txt';
const textMarker = 'CROSS_HOST_PREVIEW_合成文本';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

assert.equal(process.platform, 'linux');
assert.equal(process.env.KCODER_E2E_WINDOWS_SSH_ATTACHMENT_PREVIEW, '1', 'Explicit physical attachment test consent required');

await runE2E(import.meta.url, {
  testId: browserOnly ? 'owned-cross-host-attachment-browser' : 'windows-ssh-attachment-preview',
  tier: 'diagnostic', retainSuccessEvidence: true,
  modelPolicy: 'Ordinary sandboxed Linux Chromium, real Linux Gateway and Windows SSH app-server. Two distinct isolated targets, one loopback model response, no external calls.',
}, async context => browserOnly ? browserCase(context) : runCarrier(context));

async function browserCase(context) {
  const handoff = JSON.parse(readFileSync(0, 'utf8'));
  assert.match(handoff.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(handoff.token, /^[A-Za-z0-9_-]{32}$/);
  context.registerSecret(handoff.token);
  const browser = await startChromium(context, { label: 'attachment-chromium' });
  const page = await browser.newPersistentPage();
  const errors = [];
  const attachmentReads = [];
  page.on('pageerror', error => errors.push(context.redactText(error.message)));
  page.on('websocket', socket => {
    const url = new URL(socket.url());
    if (url.searchParams.get('server') !== remoteId) return;
    const pending = new Set();
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload);
      if (['attachment/read', 'attachment/read/chunk'].includes(frame.method) && frame.params?.threadId === handoff.remoteThread) pending.add(frame.id);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload);
      if (!pending.delete(frame.id) || typeof frame.result?.contentBase64 !== 'string') return;
      const bytes = Buffer.from(frame.result.contentBase64, 'base64');
      attachmentReads.push({ bytes: bytes.length, sha256: sha256(bytes) });
    });
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === handoff.baseUrl ? route.continue() : route.abort();
  });
  let stage = 'login';
  const routeFor = (target, thread) => `${handoff.baseUrl}/runtime-tasks?${new URLSearchParams({ deviceId: target, taskId: `kcoder:${target}:${thread}` })}`;
  const remoteRoute = routeFor(remoteId, handoff.remoteThread);
  const localRoute = routeFor(localId, handoff.localThread);
  try {
    await page.goto(handoff.baseUrl);
    const form = page.locator('#gateway-login');
    await form.locator('input[name=token]').fill(handoff.token);
    await Promise.all([page.waitForURL(`${handoff.baseUrl}/`), form.locator('button[type=submit]').click()]);
    stage = 'preview-in-composer';
    await page.goto(remoteRoute);
    const editor = page.getByTestId('chat-message-input');
    await editor.waitFor({ state: 'visible', timeout: 30_000 });
    await editor.fill(prompt);
    await page.getByTestId('attachment-file-input').setInputFiles([
      { name: imageName, mimeType: 'image/png', buffer: png },
      { name: textName, mimeType: 'text/plain', buffer: Buffer.from(textMarker) },
    ]);
    await page.getByTestId('attachment-image-preview').waitFor({ state: 'visible', timeout: 30_000 });
    const textPreview = page.getByTestId('attachment-text-preview');
    await textPreview.waitFor({ state: 'visible', timeout: 30_000 });
    assert.equal(await textPreview.innerText(), textMarker);
    assert.equal(await page.getByTestId('attachment-error-badge').count(), 0);
    stage = 'send-once';
    await page.getByTestId('send-message-button').click();
    const observations = [];
    const verifyHistory = async (checkpoint, readsBeforeNavigation) => {
      await page.getByTestId('message-assistant').filter({ hasText: reply }).waitFor({ state: 'visible', timeout: 30_000 });
      assert.equal(page.url(), remoteRoute);
      const user = page.getByTestId('message-user').filter({ hasText: prompt });
      await user.waitFor({ state: 'visible' });
      const text = user.getByTestId('message-text-attachment-preview');
      await text.waitFor({ state: 'visible' });
      const thumb = user.getByAltText(imageName, { exact: true });
      await thumb.waitFor({ state: 'visible', timeout: 30_000 });
      await waitFor(() => thumb.evaluate(element => element.complete && element.naturalWidth > 0),
        15_000, `${checkpoint} decoded thumbnail`, 100, context.abortSignal);
      await thumb.click();
      const lightbox = page.getByTestId('attachment-image-lightbox');
      const image = lightbox.getByTestId('attachment-image-lightbox-image');
      await image.waitFor({ state: 'visible' });
      const decoded = await image.evaluate(async element => {
        await element.decode();
        const canvas = document.createElement('canvas');
        canvas.width = element.naturalWidth;
        canvas.height = element.naturalHeight;
        const drawing = canvas.getContext('2d');
        drawing.drawImage(element, 0, 0);
        return { width: canvas.width, height: canvas.height, pixel: [...drawing.getImageData(0, 0, 1, 1).data] };
      });
      assert.deepEqual(decoded, { width: 1, height: 1, pixel: [0, 0, 0, 255] });
      if (readsBeforeNavigation !== undefined) {
        await waitFor(() => attachmentReads.slice(readsBeforeNavigation).some(read => read.sha256 === sha256(png)),
          15_000, `${checkpoint} remote image bytes`, 100, context.abortSignal);
      }
      await lightbox.getByTestId('attachment-image-lightbox-close').click();
      await lightbox.waitFor({ state: 'detached' });
      if (readsBeforeNavigation !== undefined) {
        assert.ok([textName, textMarker].includes(await text.innerText()));
        const beforeText = attachmentReads.length;
        await user.getByTestId('message-text-attachment').click();
        const textDialog = page.getByTestId('message-text-attachment-dialog');
        const textContent = textDialog.getByTestId('message-text-attachment-content');
        await textContent.waitFor({ state: 'visible', timeout: 15_000 });
        assert.equal(await textContent.innerText(), textMarker);
        await waitFor(() => attachmentReads.slice(beforeText).some(read => read.sha256 === sha256(Buffer.from(textMarker))),
          15_000, `${checkpoint} remote text bytes`, 100, context.abortSignal);
        await textDialog.getByTestId('message-text-attachment-dialog-close').click();
        await textDialog.waitFor({ state: 'detached' });
      } else {
        assert.equal(await text.innerText(), textMarker);
      }
      observations.push({ checkpoint, ...decoded, textPreview: true });
    };
    await verifyHistory('after-send');
    stage = 'other-target-and-return';
    await page.goto(localRoute);
    await editor.waitFor({ state: 'visible' });
    assert.equal(await page.getByText(textMarker, { exact: true }).count(), 0);
    assert.equal(await page.getByAltText(imageName, { exact: true }).count(), 0);
    const beforeReturn = attachmentReads.length;
    await page.goto(remoteRoute);
    await verifyHistory('after-other-target', beforeReturn);
    stage = 'cold-page-reload';
    const beforeReload = attachmentReads.length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await verifyHistory('after-reload', beforeReload);
    assert.deepEqual(errors, []);
    const result = { passed: true, observations, attachmentReads, remoteThread: handoff.remoteThread, isolatedOtherTarget: true };
    await context.writeArtifactJson('attachment-preview.json', result);
    return result;
  } catch (error) {
    await context.writeArtifactJson('attachment-preview-failure.json', { stage, error: context.redactText(error.message), errors, attachmentReads });
    await page.screenshot({ path: context.pathInArtifacts('attachment-preview-failure.png') }).catch(() => {});
    throw error;
  } finally { await page.close(); }
}

async function runCarrier(context) {
  const target = process.env.KCODER_E2E_WINDOWS_SSH_ATTACHMENT_TARGET;
  assert.match(target, /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+$/);
  const winBin = await requireExecutable(process.env.KCODER_E2E_WINDOWS_ATTACHMENT_NATIVE, 'pinned Windows Native');
  const supervisor = await requireExecutable(resolve(winBin, '../kcoder-process-supervisor.exe'), 'Windows process supervisor');
  const linuxBin = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'pinned Linux Native');
  const identity = { windows: sha256(await readFile(winBin)), supervisor: sha256(await readFile(supervisor)), linux: sha256(await readFile(linuxBin)) };
  const nonce = randomUUID();
  const token = randomBytes(24).toString('base64url');
  context.registerSecret(token);
  const sshFlags = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none'];
  let sequence = 0;
  const ps = (script, opts) => runKeyringWindowsCommand(context, target, `owned-win-${++sequence}`, 'ssh', [
    ...sshFlags, target, 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`$ErrorActionPreference='Stop';${script}`, 'utf16le').toString('base64'),
  ], opts);
  const remote = JSON.parse((await ps(ownedCreationScript('D:\\', nonce))).trim());
  const cleanupFixture = 'apps/kcoder-studio/e2e/harness/physical-web-windows-cleanup.ps1';
  let canUseCleanup = false;
  context.addCleanup('complete only the owned Windows workload', async () => {
    const cleanup = canUseCleanup ? `& ${psLiteral(`${remote}\\cleanup.ps1`)} -Root ${psLiteral(remote)} -Owner ${psLiteral(nonce)}`
      : `$p=${psLiteral(remote)};if((Get-Content (Join-Path $p '.owner.json') -Raw|ConvertFrom-Json).owner -cne ${psLiteral(nonce)}){throw 'Owner changed'};[IO.Directory]::Delete($p,$true);@{ownedProcessesAbsent=$true;directoryAbsent=!(Test-Path -LiteralPath $p)}|ConvertTo-Json -Compress`;
    const value = JSON.parse((await ps(cleanup, { cleanup: true, timeoutMs: 60_000 })).trim());
    assert.equal(value.directoryAbsent, true);
    assert.equal(value.ownedProcessesAbsent, true);
    await context.writeArtifactJsonInternal('windows-preview-cleanup.json', value);
  });
  const upload = (input, output) => runKeyringWindowsCommand(context, target, `owned-win-${++sequence}`, 'scp', [
    ...sshFlags.slice(1), input, `${target}:${remote.replaceAll('\\', '/')}/${output}`,
  ], { timeoutMs: 120_000 });
  await upload(resolve(repoRoot, cleanupFixture), 'cleanup.ps1');
  canUseCleanup = true;
  const remoteActor = `${remote}\\profiles\\preview`;
  const remoteWorkspace = `${remoteActor}\\workspace`;
  const remoteProfile = `${remoteActor}\\config`;
  await ps(`foreach($p in @(${psLiteral(remoteWorkspace)},${psLiteral(remoteProfile)},${psLiteral(`${remote}\\bin`)})){New-Item -ItemType Directory -Path $p -Force|Out-Null}`);

  const fixture = await startApprovalModelFixture(context, { textOnly: true, textOnlyResponse: reply });
  const reverse = context.spawnOwned('preview-provider-reverse-ssh', 'ssh', [...sshFlags, '-o', 'ExitOnForwardFailure=yes', '-N',
    '-R', `127.0.0.1:0:127.0.0.1:${new URL(fixture.baseUrl).port}`, target]);
  let stderr = '';
  reverse.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-2048); });
  const remotePort = await waitFor(() => {
    assert.equal(reverse.exitCode, null, 'owned reverse SSH transport exited prematurely');
    return Number(/Allocated port (\d+)/.exec(stderr)?.[1]);
  }, 15_000, 'Windows loopback Provider tunnel', 50, context.abortSignal);
  const settings = endpoint => ({ credential_store: 'file', active_provider: 'owned', max_retries: 0,
    integrations: { office: { enabled: false }, connectivity: { enabled: false }, services: { enabled: false } },
    memory: { observer_mode: 'disabled', structured_enabled: false, legacy_prompt_enabled: false }, session_memory: { enabled: false },
    providers: { owned: { api_format: 'openai_chat_completions', endpoint, default_model: 'owned-model', authentication: { mode: 'none' },
      discover_models: false, no_proxy: true, context_window_tokens: 128000, max_output_tokens: 256, output_headroom_tokens: 1024 } } });
  const source = resolve(repoRoot, 'apps/kcoder-studio/e2e/harness/windows-web-profile-launcher.c');
  const launcher = context.pathInState('windows-launcher.exe');
  const compile = context.spawnOwned('compile-existing-owned-windows-launcher', '/usr/bin/x86_64-w64-mingw32-gcc', ['-municode', '-O2', '-s', source, '-o', launcher]);
  await waitFor(() => compile.exitCode !== null, 15_000, 'owned launcher compile', 50, context.abortSignal);
  assert.equal(compile.exitCode, 0);
  const remoteSettings = await context.writeStateJson('windows-settings.json', settings(`http://127.0.0.1:${remotePort}/v1`));
  const metadata = [['program.txt', `${remote}\\bin\\kcoder.exe`], ['profile.txt', remoteProfile], ['owner.txt', nonce]];
  await Promise.all(metadata.map(([name, value]) => writeFile(context.pathInState(name), Buffer.from(value, 'utf16le'))));
  await Promise.all([
    upload(winBin, 'bin/kcoder.exe'), upload(supervisor, 'bin/kcoder-process-supervisor.exe'),
    upload(launcher, 'profiles/preview/launcher.exe'), upload(remoteSettings, 'profiles/preview/config/settings.json'),
    ...metadata.map(([name]) => upload(context.pathInState(name), `profiles/preview/${name}`)),
  ]);
  const confirmed = JSON.parse((await ps(`@{host=$env:COMPUTERNAME;nativeSha=(Get-FileHash -LiteralPath ${psLiteral(`${remote}\\bin\\kcoder.exe`)}).Hash.ToLowerInvariant();supervisorSha=(Get-FileHash -LiteralPath ${psLiteral(`${remote}\\bin\\kcoder-process-supervisor.exe`)}).Hash.ToLowerInvariant()}|ConvertTo-Json -Compress`)).trim());
  assert.equal(confirmed.nativeSha, identity.windows);
  assert.equal(confirmed.supervisorSha, identity.supervisor);

  const { path: localWorkspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'owned-linux-preview-control' });
  const profile = context.pathInState('local-profile');
  await context.writeStateJson('local-profile/settings.json', settings(fixture.baseUrl));
  const [user, host] = target.split('@');
  const serversFile = await context.writeStateJson('servers.json', [
    { id: localId, label: 'Owned Linux comparison', transport: 'local', command: linuxBin, workspace: localWorkspace },
    { id: remoteId, label: 'Owned Windows preview', transport: 'ssh', remotePlatform: 'windows', host, user, workspace: remoteWorkspace,
      command: `${remoteActor}\\launcher.exe` },
  ]);
  const gateway = await startGateway(context, { label: 'attachment-gateway', workspace: localWorkspace, serversFile, kcoderBin: linuxBin,
    authToken: token, env: { KCODER_CONFIG_DIR: profile, KCODER_STUDIO_WEB_ROOT: process.env.KCODER_E2E_RENDERER_ROOT } });
  const cookie = await login(gateway.baseUrl, token);
  context.registerSecret(cookie);
  const connect = async (id, label) => {
    const connection = await openRpc(gatewayRpcUrl(gateway, id, 'cookie-auth'), { headers: { Cookie: cookie, Origin: gateway.baseUrl } });
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(connection));
    await initializeRpc(connection, label);
    return connection;
  };
  const remoteRpc = await connect(remoteId, 'remote seed');
  const localRpc = await connect(localId, 'local seed');
  const { thread: remoteThread } = await remoteRpc.request('thread/start', { cwd: remoteWorkspace });
  const { thread: localThread } = await localRpc.request('thread/start', { cwd: localWorkspace });
  assert.equal(remoteThread.cwd.replace(/^\\\\\?\\/, '').toLowerCase(), remoteWorkspace.toLowerCase());
  assert.equal(localThread.cwd, localWorkspace);
  await closeRpcAndWait(remoteRpc);
  await closeRpcAndWait(localRpc);

  const browserOutputs = await mkdtemp(join(tmpdir(), 'kc-owned-attachment-browser-'));
  context.addCleanup('remove only the owned browser evidence staging', () => rm(browserOutputs, { recursive: true, force: true }));
  await chown(browserOutputs, 65534, 65534);
  const browser = context.spawnOwned('unprivileged-attachment-browser', '/usr/bin/setpriv', [
    '--reuid=65534', '--regid=65534', '--clear-groups', process.execPath, fileURLToPath(import.meta.url), '--owned-browser',
  ], { env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', KCODER_E2E_WINDOWS_SSH_ATTACHMENT_PREVIEW: '1',
    KCODER_E2E_OUTPUT_ROOT: browserOutputs, KCODER_E2E_REQUIRE_CHROMIUM_SANDBOX: '1', KCODER_E2E_CHROMIUM_BIN: '/opt/google/chrome/chrome' }, stdin: 'pipe' });
  let resultPath = '';
  browser.stdout.on('data', bytes => { resultPath = (resultPath + bytes).slice(-4096); });
  browser.stdin.end(JSON.stringify({ baseUrl: gateway.baseUrl, token, remoteThread: remoteThread.id, localThread: localThread.id }));
  await waitFor(() => browser.exitCode !== null, 150_000, 'ordinary Chromium lifecycle', 100, context.abortSignal);
  const browserRoot = resultPath.trim().split('\n').at(-1);
  if (browser.exitCode !== 0) {
    const artifacts = await readdir(browserOutputs, { recursive: true });
    for (const name of ['attachment-preview-failure.json', 'attachment-preview-failure.png']) {
      const match = artifacts.find(path => path.endsWith(`/artifacts/${name}`));
      if (match) await copyFile(join(browserOutputs, match), context.pathInArtifacts(name));
    }
    await context.writeArtifactJson('browser-child-failure.json', { exitCode: browser.exitCode });
    throw new Error('Ordinary Chromium attachment lifecycle did not complete');
  }
  assert.ok(browserRoot.startsWith(`${browserOutputs}/`));
  const report = JSON.parse(await readFile(join(browserRoot, 'artifacts', 'attachment-preview.json'), 'utf8'));
  const browserManifest = JSON.parse(await readFile(join(browserRoot, 'manifest.json'), 'utf8'));
  assert.ok(browserManifest.processes.every(process => process.stopped));
  const observer = await connect(remoteId, 'remote historical readback');
  const history = await observer.request('thread/read', { threadId: remoteThread.id });
  assert.equal(history.thread.id, remoteThread.id);
  const serializedHistory = JSON.stringify(history.messages);
  assert.ok(serializedHistory.includes(prompt) && serializedHistory.includes(reply));
  assert.equal(history.messages.filter(message => message.role === 'user').length, 1);
  assert.equal(fixture.requests.length, 1, 'Only the original send requests a model response');
  const result = { ...report, nativeReadback: true, identity, windowsHost: confirmed.host, providerRequests: fixture.requests.length };
  await context.writeArtifactJson('cross-host-attachment.json', result);
  return result;
}

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
