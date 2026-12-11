import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { startMobileDevelopmentServer } from '../../harness/mobile-development-server.mjs';
import { captureMobileExportSourceSnapshot } from '../../harness/mobile-export-source-snapshot.mjs';
import { materializeOwnedDependencies } from '../../harness/owned-dependencies.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { openOwnedMobileRpc } from '../../harness/owned-mobile-rpc.mjs';
import { hashExecutableFile } from '../../harness/owned-executable-provenance.mjs';
import { buildGatewayMobileWebManifest } from '../../../mobile/scripts/gateway-mobile-web-manifest.mjs';
import { openRpc } from '../../harness/rpc.mjs';

process.umask(0o077);
await runE2E(import.meta.url, { testId: 'mobile-shared-thread', tier: 'full-integration', retainSuccessLogs: true,
  modelPolicy: 'Model-independent multi-device ownership, real Gateway/Rust app-server and two independent Mobile Web profiles; gated loopback provider, no personal sessions or paid inference',
}, async run => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'explicit KCoder app-server');
  assert.match(process.env.KCODER_E2E_KCODER_BIN_SHA256 ?? '', /^[a-f0-9]{64}$/);
  const image = await hashExecutableFile(binary);
  assert.equal(image.sha256, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  await run.writeArtifactJson('native-candidate.json', image);
  let metro;
  const staticRoot = process.env.KCODER_E2E_MOBILE_WEB_ROOT;
  if (staticRoot) {
    assert.match(process.env.KCODER_E2E_MOBILE_WEB_MANIFEST_SHA256 ?? '', /^[a-f0-9]{64}$/);
    const manifest = await readFile(resolve(staticRoot, 'kcoder-mobile-web.json'));
    assert.equal(createHash('sha256').update(manifest).digest('hex'), process.env.KCODER_E2E_MOBILE_WEB_MANIFEST_SHA256);
    assert.deepEqual(await buildGatewayMobileWebManifest(staticRoot), JSON.parse(manifest.toString('utf8')));
    await run.writeArtifactJson('mobile-static-input.json', { root: staticRoot,
      manifestSha256: process.env.KCODER_E2E_MOBILE_WEB_MANIFEST_SHA256 });
  } else {
    const snapshotRoot = run.pathInState('source');
    await run.writeArtifactJson('source.json', await captureMobileExportSourceSnapshot({ snapshotRoot, layout: 'preflight-source-root', sourceRoots: [
      { name: 'mobile', path: resolve(repoRoot, 'apps/kcoder-studio/mobile'), destination: 'apps/kcoder-studio/mobile' },
      { name: 'studio-shared', path: resolve(repoRoot, 'apps/kcoder-studio/shared'), destination: 'apps/kcoder-studio/shared' },
    ] }));
    const mobileRoot = resolve(snapshotRoot, 'apps/kcoder-studio/mobile');
    await materializeOwnedDependencies(run, { sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile/node_modules'), destination: resolve(mobileRoot, 'node_modules'), label: 'shared-mobile-dependencies' });
    metro = await startMobileDevelopmentServer(run, { mobileRoot });
  }
  const workspace = await materializeWorkspace(run, 'minimal', { instanceId: 'shared-thread' });
  const config = run.pathInState('config'); await mkdir(config, { mode: 0o700 }); await run.writeStateJson('config/settings.json', {});
  let release = false, externalFinish = false;
  const provider = await startApprovalModelFixture(run, { responseSteps: ({ body }) => {
    assert.ok(provider.requests.length <= 16, 'Bound owned deterministic Provider requests');
    const prompt = JSON.stringify(body.messages.filter(row => row.role === 'user').at(-1)?.content);
    const latestUser = body.messages.findLastIndex(row => row.role === 'user');
    const hasToolResult = body.messages.slice(latestUser + 1).some(row => row.role === 'tool');
    if (prompt.includes('APPROVAL_ROUND') && !hasToolResult) return [{ delta: { role: 'assistant', tool_calls: [{
      index: 0, id: 'shared-approval-command', type: 'function', function: { name: 'bash',
        arguments: JSON.stringify({ command: "printf 'executed\\n' >> shared-approval-count.txt; i=0; while [ ! -f shared-tool-release ] && [ \"$i\" -lt 600 ]; do i=$((i+1)); sleep 0.1; done; test -f shared-tool-release && printf 'SHARED_TOOL_OUTPUT\\n'", timeout: 90000 }) },
    }] } }, { finishReason: 'tool_calls' }];
    if (prompt.includes('FAILED_TOOL_ROUND') && !hasToolResult) return [{ delta: { role: 'assistant', tool_calls: [{
      index: 0, id: 'shared-missing-read', type: 'function', function: { name: 'read',
        arguments: JSON.stringify({ file_path: 'shared-deliberately-missing.txt' }) },
    }] } }, { finishReason: 'tool_calls' }];
    if (prompt.includes('FAILED_TOOL_ROUND')) return [{ delta: { role: 'assistant', content: 'FAILED_TOOL_FINISHED' } }, { finishReason: 'stop' }];
    if (prompt.includes('QUESTION_ROUND') && !hasToolResult) return [{ delta: { role: 'assistant', tool_calls: [{
      index: 0, id: 'shared-question', type: 'function', function: { name: 'AskUserQuestion', arguments: JSON.stringify({
        questions: [{ question: 'SHARED_QUESTION_PROMPT', header: 'Choice', options: [{ label: 'YES', description: 'Proceed' }, { label: 'NO', description: 'Stop' }], multi_select: false }],
      }) },
    }] } }, { finishReason: 'tool_calls' }];
    if (prompt.includes('APPROVAL_ROUND')) return [{ delta: { role: 'assistant', content: 'APPROVAL_FINISHED' } }, { finishReason: 'stop' }];
    if (prompt.includes('QUESTION_ROUND')) return [{ delta: { role: 'assistant', content: 'QUESTION_FINISHED' } }, { finishReason: 'stop' }];
    if (prompt.includes('LIST_ONLY_ROUND')) return [
      { delta: { role: 'assistant', content: 'EXTERNAL_PARTIAL' } },
      { ready: () => externalFinish, finishReason: 'stop' },
    ];
    return [{ delta: { role: 'assistant', content: prompt.includes('ROUND_A') ? 'SHARED_PARTIAL_A' : 'SHARED_ANSWER' } },
      ...(prompt.includes('ROUND_A') ? [{ ready: () => release, delta: { content: ' SHARED_FINAL_A' } }] : []), { finishReason: 'stop' }];
  } });
  const settingsFile = await run.writeStateJson('settings.json', { active_provider: 'shared', permission_mode: 'ask', max_retries: 0, providers: {
    shared: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: provider.baseUrl,
      default_model: 'shared-model', context_window_tokens: 128000, max_output_tokens: 128, output_headroom_tokens: 4096,
      request_timeout_secs: 45, no_proxy: true, extra_body: {} },
  } });
  const serversFile = await run.writeStateJson('servers.json', [{ id: 'local', label: 'Shared target', transport: 'local', command: binary, workspace: workspace.path, settingsFile }]);
  const gateway = await startGateway(run, { auth: true, workspace: workspace.path, serversFile, kcoderBin: binary,
    env: { KCODER_CONFIG_DIR: config, KCODER_STUDIO_MOBILE_WEB_ORIGINS: metro?.baseUrl,
      KCODER_STUDIO_MOBILE_WEB_ROOT: staticRoot, KCODER_STUDIO_RENDERER_MODE: 'vite' } });
  console.log('[shared clients] seed owned task');
  const seed = await openOwnedMobileRpc(run, gateway, 'local', workspace.path, {
    connect: (url, options) => openRpc(url, { ...options, timeoutMs: 120_000 }),
  });
  const threadId = (await seed.rpc.request('thread/start', { cwd: workspace.path, clientRequestId: randomUUID() })).thread.id;
  await seed.rpc.request('thread/metadata/update', { threadId, title: 'Shared conversation' });
  await seed.rpc.request('turn/start', { threadId, clientMessageId: randomUUID(), input: [{ type: 'text', text: 'SEED_HISTORY' }] });
  await seed.rpc.waitFor(frame => frame.method === 'turn/completed' && frame.params?.threadId === threadId, 45_000, 'seed completion');
  await seed.close();
  const browser = await startChromium(run, { label: 'shared-browser', noSandbox: true });
  const diagnostics = [], desktopWarnings = [], desktopRpcFailures = [], pages = [];
  const mobileConsole = [], connectingCloses = [], expectedCancellations = [];
  const socketIdentity = value => { const url = new URL(value); url.searchParams.delete('token'); return url.toString(); };
  const ui = (page, id) => page.locator(`[data-testid="${id}"]:visible`);
  async function expandDesktopTools(page) {
    for (const id of ['final-processing-toggle', 'processing-summary-toggle'])
      for (const toggle of await page.getByTestId(id).all())
        if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  }
  async function visibleDesktopTool(page, id) {
    const tool = page.locator(`[data-processing-block-id="${id}"]:visible`).first();
    await waitFor(async () => {
      await expandDesktopTools(page);
      return await tool.count() > 0;
    }, 15_000, `completed desktop tool ${id}`);
    return tool;
  }
  async function device(width, language, theme, openThread = true) {
    const pageId = pages.length;
    const page = await browser.newPage({ viewport: { width, height: 844 } }); pages.push(page);
    page.on('console', message => { if (['warning', 'error'].includes(message.type())) mobileConsole.push({ pageId, text: run.redactText(message.text()) }); });
    page.on('pageerror', error => diagnostics.push(run.redactText(error.message)));
    await page.exposeFunction('__recordOwnedConnectingClose', url => connectingCloses.push({ pageId, url }));
    // Observe real cancellation only; preserve the browser's original close behavior.
    await page.addInitScript(() => {
      const close = WebSocket.prototype.close;
      WebSocket.prototype.close = function (...args) {
        if (this.readyState === WebSocket.CONNECTING) {
          const url = new URL(this.url); url.searchParams.delete('token');
          void window.__recordOwnedConnectingClose(url.toString());
        }
        return close.apply(this, args);
      };
    });
    await page.addInitScript(preferences => {
      if (location.protocol === 'http:' || location.protocol === 'https:')
        localStorage.setItem('kcoder-studio:mobile-app-preferences:v1', JSON.stringify(preferences));
    }, { language, theme, interfaceVersion: 'v3', toolsCollapsedByDefault: false });
    await page.goto(metro?.baseUrl ?? `${gateway.baseUrl}/mobile/`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await ui(page, 'welcome-direct-connection').click(); await ui(page, 'gateway-endpoint').fill(gateway.baseUrl);
    await ui(page, 'gateway-token').fill(gateway.authToken); await ui(page, 'gateway-connect').click();
    await ui(page, 'home-interface-v3').waitFor({ timeout: 45_000 });
    if (!openThread) return page;
    await ui(page, `thread-${threadId}`).click();
    await waitFor(() => ui(page, 'message-input').isEditable(), 45_000, 'shared conversation connected');
    await page.getByText('SEED_HISTORY', { exact: true }).waitFor();
    return page;
  }
  try {
    console.log('[shared clients] open independent Mobile and desktop pages');
    const a = await device(390, 'zh-CN', 'light');
    const b = await device(320, 'en', 'dark');
    const home = await device(390, 'en', 'light', false);
    const historyPage = await device(320, 'zh-CN', 'dark', false);
    await ui(historyPage, 'home-search').click();
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } }); pages.push(desktop);
    desktop.on('console', message => {
      if (message.type() === 'warning') desktopWarnings.push(run.redactText(message.text()));
      if (message.type() === 'error') diagnostics.push(run.redactText(message.text()));
    });
    desktop.on('pageerror', error => diagnostics.push(run.redactText(error.message)));
    desktop.on('websocket', socket => {
      const methods = new Map();
      socket.on('framesent', ({ payload }) => {
        const frame = JSON.parse(String(payload));
        if (frame.id !== undefined && frame.method) methods.set(frame.id, frame.method);
      });
      socket.on('framereceived', ({ payload }) => {
        const frame = JSON.parse(String(payload));
        if (frame.error) desktopRpcFailures.push({ method: methods.get(frame.id),
          code: frame.error.code, message: run.redactText(frame.error.message) });
        if (frame.id !== undefined && !frame.method) methods.delete(frame.id);
      });
    });
    await desktop.goto(gateway.baseUrl);
    await desktop.locator('input[name="token"]').fill(gateway.authToken);
    await desktop.locator('button[type="submit"]').click();
    await desktop.getByTestId('desktop-sidebar').waitFor({ timeout: 120_000 });
    const projectToggle = desktop.getByTestId('project-item').filter({ hasText: 'Shared target' }).getByTestId('project-item-button');
    if (await projectToggle.getAttribute('aria-expanded') !== 'true') await projectToggle.click();
    const external = await openOwnedMobileRpc(run, gateway, 'local', workspace.path);
    console.log('[shared clients] external turn updates unopened lists');
    const externalThread = (await external.rpc.request('thread/start', { cwd: workspace.path, clientRequestId: randomUUID() })).thread.id;
    await external.rpc.request('thread/metadata/update', { threadId: externalThread, title: 'EXTERNAL_CREATED' });
    await external.rpc.request('turn/start', { threadId: externalThread, clientMessageId: randomUUID(), input: [{ type: 'text', text: 'LIST_ONLY_ROUND' }] });
    await external.rpc.waitFor(frame => frame.method === 'item/delta' && frame.params?.threadId === externalThread,
      45_000, 'externally submitted turn produces real stream');
    await ui(home, `thread-${externalThread}`).waitFor({ timeout: 45_000 });
    await historyPage.getByText('EXTERNAL_CREATED', { exact: true }).waitFor({ timeout: 45_000 });
    await desktop.getByTestId('desktop-sidebar').getByText('EXTERNAL_CREATED', { exact: true }).waitFor({ timeout: 45_000 });
    await waitFor(async () => (await ui(home, `thread-${externalThread}`).innerText()).includes('Running'),
      30_000, 'unopened turn running on Mobile home');
    externalFinish = true;
    await external.rpc.waitFor(frame => frame.method === 'turn/completed' && frame.params?.threadId === externalThread,
      45_000, 'external turn completion');
    await waitFor(async () => !(await ui(home, `thread-${externalThread}`).innerText()).includes('Running'),
      30_000, 'unopened turn settled on Mobile home');
    await external.rpc.request('thread/metadata/update', { threadId: externalThread, title: 'EXTERNAL_RENAMED' });
    for (const page of [home, historyPage, desktop])
      await page.getByText('EXTERNAL_RENAMED', { exact: true }).waitFor({ timeout: 30_000 });
    await home.screenshot({ path: run.pathInArtifacts('external-turn-home.png') });
    await historyPage.screenshot({ path: run.pathInArtifacts('external-turn-history.png') });
    await desktop.screenshot({ path: run.pathInArtifacts('external-turn-desktop.png') });
    assert.equal(provider.requests.filter(body => JSON.stringify(body.messages).includes('LIST_ONLY_ROUND')).length, 1,
      'Observers and list refreshes cannot execute another turn');
    await external.close();
    await desktop.getByTestId('desktop-sidebar').getByText('Shared conversation', { exact: true }).click();
    await desktop.getByText('SEED_HISTORY', { exact: true }).waitFor({ timeout: 45_000 });
    console.log('[shared clients] streaming, rejoin and shared interactions');
    await ui(a, 'message-input').fill('ROUND_A'); await ui(a, 'send-message').click();
    await b.getByText('SHARED_PARTIAL_A', { exact: false }).first().waitFor({ timeout: 45_000 });
    await b.getByText('ROUND_A', { exact: true }).waitFor({ timeout: 15_000 });
    // Reopening during an active peer turn must succeed without stealing its approval authority.
    await b.reload();
    await waitFor(() => ui(b, 'message-input').isVisible(), 45_000, 'peer rejoins an active turn');
    const competing = await openOwnedMobileRpc(run, gateway, 'local', workspace.path, { experimental: { gatewaySharedThreadsV1: true } });
    await competing.rpc.request('thread/resume', { threadId });
    await assert.rejects(competing.rpc.request('turn/start', { threadId, clientMessageId: randomUUID(), input: [{ type: 'text', text: 'MUST_NOT_EXECUTE' }] }), /Another device is responding/);
    await competing.close();
    release = true;
    await b.getByText('SHARED_FINAL_A', { exact: false }).first().waitFor({ timeout: 45_000 });
    await waitFor(() => ui(b, 'message-input').isEditable(), 30_000, 'second device can send after peer completion');
    await ui(b, 'message-input').fill('ROUND_B');
    await waitFor(() => ui(b, 'send-message').isEnabled(), 15_000, 'idle peer send is available');
    await ui(b, 'send-message').click();
    await a.getByText('ROUND_B', { exact: true }).waitFor({ timeout: 45_000 });
    await waitFor(() => ui(a, 'send-message').getAttribute('aria-label').then(Boolean), 15_000, 'first device remains usable');
    const receipts = await openOwnedMobileRpc(run, gateway, 'local', workspace.path, { experimental: { gatewaySharedThreadsV1: true } });
    await receipts.rpc.request('thread/resume', { threadId });
    await waitFor(() => ui(a, 'message-input').isEditable(), 30_000, 'peer idle before approval turn');
    await ui(a, 'message-input').fill('APPROVAL_ROUND');
    await waitFor(() => ui(a, 'send-message').isEnabled(), 15_000, 'approval send enabled');
    await ui(a, 'send-message').click();
    await ui(a, 'approval-accept').waitFor({ timeout: 45_000 });
    await ui(b, 'approval-accept').waitFor({ timeout: 45_000 });
    const approval = await receipts.rpc.waitFor(frame => frame.method === 'approval/request', 45_000, 'same approval reaches a third device');
    await a.screenshot({ path: run.pathInArtifacts('shared-approval-a.png') });
    await b.screenshot({ path: run.pathInArtifacts('shared-approval-b.png') });
    const reopenA = a.url();
    // Observation does not transfer the disconnected controller's authority.
    // Settle the original approval before testing that controller's rejoin.
    await ui(a, 'approval-accept').click();
    const decision = await receipts.rpc.waitFor(frame => frame.method === 'approval/resolved' && frame.params?.requestId === approval.id, 45_000, 'shared approval receipt');
    assert.equal(decision.params.decision, 'accept');
    receipts.rpc.respond(approval.id, { decision: 'decline' });
    for (const page of [a, b]) {
      const tool = ui(page, 'tool-call-toggle-shared-approval-command');
      await tool.waitFor({ timeout: 30_000 });
      assert.match(await tool.getAttribute('aria-label'), /运行中|Running/);
    }
    const desktopTool = desktop.locator('[data-processing-block-id="shared-approval-command"]:visible').first();
    await desktopTool.locator('.animate-spin').waitFor({ timeout: 30_000 });
    await b.screenshot({ path: run.pathInArtifacts('shared-tool-running-mobile.png') });
    await desktop.screenshot({ path: run.pathInArtifacts('shared-tool-running-desktop.png') });
    await b.reload();
    await ui(b, 'tool-call-toggle-shared-approval-command').waitFor({ timeout: 45_000 });
    assert.match(await ui(b, 'tool-call-toggle-shared-approval-command').getAttribute('aria-label'), /Running/);
    assert.equal(await readFile(resolve(workspace.path, 'shared-approval-count.txt'), 'utf8'), 'executed\n');
    await writeFile(resolve(workspace.path, 'shared-tool-release'), 'release\n');
    await b.getByText('APPROVAL_FINISHED', { exact: false }).first().waitFor({ timeout: 45_000 });
    for (const page of [a, b]) await waitFor(async () =>
      /完成|Completed/.test(await ui(page, 'tool-call-toggle-shared-approval-command').getAttribute('aria-label') ?? ''),
    15_000, 'tool terminal state reaches Mobile');
    const desktopDone = await visibleDesktopTool(desktop, 'shared-approval-command');
    if (await desktopDone.locator('[data-tool-detail-toggle]').first().getAttribute('aria-expanded') === 'false')
      await desktopDone.locator('[data-tool-detail-toggle]').first().click();
    await desktopDone.getByTestId('shell-tool-output').filter({ hasText: 'SHARED_TOOL_OUTPUT' }).waitFor({ timeout: 15_000 });
    assert.equal(await desktopDone.locator('.animate-spin').count(), 0);
    await a.goto('about:blank');
    await a.goto(reopenA, { waitUntil: 'domcontentloaded' });
    await a.getByText('APPROVAL_FINISHED', { exact: false }).first().waitFor({ timeout: 45_000 });
    await waitFor(async () => !await ui(a, 'approval-accept').isVisible() && !await ui(b, 'approval-accept').isVisible(), 15_000, 'approval resolved on both devices');
    assert.equal(await readFile(resolve(workspace.path, 'shared-approval-count.txt'), 'utf8'), 'executed\n');
    await ui(b, 'message-input').fill('QUESTION_ROUND');
    await waitFor(() => ui(b, 'send-message').isEnabled(), 15_000, 'question send enabled');
    await ui(b, 'send-message').click();
    // AskUserQuestion itself requires tool approval in ask mode before asking the question.
    await ui(a, 'approval-accept').waitFor({ timeout: 45_000 });
    await ui(b, 'approval-accept').waitFor({ timeout: 45_000 });
    await ui(b, 'approval-accept').click();
    await ui(a, 'question-card').waitFor({ timeout: 45_000 });
    await ui(b, 'question-card').waitFor({ timeout: 45_000 });
    const question = await receipts.rpc.waitFor(frame => frame.method === 'question/request', 45_000, 'shared question reaches third device');
    await b.locator('[data-testid^="question-option-"]').filter({ hasText: 'YES' }).click();
    await ui(b, 'question-submit').click();
    await receipts.rpc.waitFor(frame => frame.method === 'question/resolved' && frame.params?.requestId === question.id, 45_000, 'shared question receipt');
    receipts.rpc.respond(question.id, { answers: {} });
    await b.getByText('QUESTION_FINISHED', { exact: false }).first().waitFor({ timeout: 45_000 });
    await waitFor(async () => !await ui(a, 'question-card').isVisible() && !await ui(b, 'question-card').isVisible(), 15_000, 'question resolved everywhere');
    console.log('[shared clients] real failed tool and restored terminal cards');
    await waitFor(() => ui(b, 'message-input').isEditable(), 30_000, 'idle before failed tool');
    await ui(b, 'message-input').fill('FAILED_TOOL_ROUND');
    await waitFor(() => ui(b, 'send-message').isEnabled(), 15_000, 'failed tool send enabled');
    await ui(b, 'send-message').click();
    // A read may still require approval under the selected target policy.
    const failedReply = b.getByText('FAILED_TOOL_FINISHED', { exact: true });
    const phase = await Promise.race([
      ui(b, 'approval-accept').waitFor({ timeout: 45_000 }).then(() => 'approval'),
      failedReply.waitFor({ timeout: 45_000 }).then(() => 'finished'),
    ]);
    if (phase === 'approval') await ui(b, 'approval-accept').click();
    await b.getByText('FAILED_TOOL_FINISHED', { exact: true }).waitFor({ timeout: 45_000 });
    for (const page of [a, b]) await waitFor(async () =>
      /失败|Failed/.test(await ui(page, 'tool-call-toggle-shared-missing-read').getAttribute('aria-label') ?? ''),
    15_000, 'actual read failure reaches Mobile');
    const desktopFailed = await visibleDesktopTool(desktop, 'shared-missing-read');
    await desktopFailed.getByText(/读取失败/).waitFor({ timeout: 15_000 });
    await b.reload();
    await ui(b, 'tool-call-toggle-shared-missing-read').waitFor({ timeout: 45_000 });
    assert.match(await ui(b, 'tool-call-toggle-shared-missing-read').getAttribute('aria-label'), /Failed/);
    assert.match(await ui(b, 'tool-call-toggle-shared-approval-command').getAttribute('aria-label'), /Completed/);
    await b.screenshot({ path: run.pathInArtifacts('shared-tool-restored-mobile.png') });
    await desktop.screenshot({ path: run.pathInArtifacts('shared-tool-settled-desktop.png') });
    assert.equal(await readFile(resolve(workspace.path, 'shared-approval-count.txt'), 'utf8'), 'executed\n');
    await receipts.close();
    await waitFor(async () => (await a.locator('[data-testid="message-input"]').getAttribute('placeholder')) !== null,
      15_000, 'peer remains connected');
    await a.screenshot({ path: run.pathInArtifacts('shared-device-a-390-zh-light.png') });
    await b.screenshot({ path: run.pathInArtifacts('shared-device-b-320-en-dark.png') });
    const observer = await openOwnedMobileRpc(run, gateway, 'local', workspace.path);
    const history = await observer.rpc.request('thread/read', { threadId, limit: 50 });
    const userTexts = history.messages.filter(row => row.role === 'user').map(row => row.content);
    assert.equal(userTexts.filter(text => text === 'ROUND_A').length, 1);
    assert.equal(userTexts.filter(text => text === 'ROUND_B').length, 1);
    assert.ok(!JSON.stringify(history).includes('MUST_NOT_EXECUTE'));
    await observer.close();
    for (const row of mobileConsole) {
      const match = row.text.match(/^WebSocket connection to '([^']+)' failed: WebSocket is closed before the connection is established\.$/);
      if (match && connectingCloses.some(close => close.pageId === row.pageId && close.url === socketIdentity(match[1])))
        expectedCancellations.push(row);
      else diagnostics.push(row.text);
    }
    assert.deepEqual(diagnostics, []);
    return { sharedStreaming: true, activeRejoin: true, alternateSend: true, simultaneousSendRejectedWithoutReplay: true,
      sharedApproval: true, sharedQuestion: true, lateReplyIgnored: true, resolvedControllerRejoin: true,
      toolRunningAndCompletedAcrossMobileAndDesktop: true, actualFailedToolAcrossClients: true,
      toolTerminalStatesRestored: true, toolRunningRejoinWithoutReplay: true,
      commandExecutionCount: 1, unopenedListsSynchronized: true, crossClientRename: true, externalTurnExecutionCount: 1,
      diagnostics, expectedCancellations, desktopWarnings, desktopRpcFailures };
  } catch (error) {
    for (let i = 0; i < pages.length; i++) {
      await pages[i].screenshot({ path: run.pathInArtifacts(`failure-device-${i}.png`) }).catch(() => {});
      await run.writeArtifactJson(`failure-device-${i}.json`, await pages[i].evaluate(() => ({
        body: document.body.innerText.slice(-6000),
        path: location.pathname,
      })).catch(() => ({})));
    }
    throw error;
  } finally {
    release = true; externalFinish = true;
    await run.writeArtifactJson('console.json', diagnostics);
    await run.writeArtifactJson('mobile-console.json', { mobileConsole, connectingCloses, expectedCancellations });
    await run.writeArtifactJson('desktop-warnings.json', { desktopWarnings, desktopRpcFailures });
    for (const page of pages) { await page.close(); }
  }
});
