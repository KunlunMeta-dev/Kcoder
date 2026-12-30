import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { assertDefaultToolDiscovery, deferredBuiltins } from '../../harness/deferred-tools.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { repoRoot, requireExecutable, runE2E } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

const names = ['ListSessions', 'ListTaskBoard', 'SendSessionMessage', 'GetSessionMessageReceipt', 'ListSessionMessageReceipts'];
const disabled = ['review', 'skill_manage', 'skill_curator', 'skill_hub', 'CtxInspect', 'Snip', 'LocalMemoryRecall'];
const directWorkerTools = ['TaskOutput', 'TaskStop', 'Sleep'];
const modes = ['kcoder', 'kworker'];
await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'studio-session-tools-defaults-and-new-task-selection', tier: 'full-integration',
  modelPolicy: 'Read actual tool selections and thread catalogs through the Gateway. No turns or model calls.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'), 'KCoder app-server');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'session-tools' });
  const provider = await startApprovalModelFixture(context);
  await context.writeStateJson('config/settings.json', {
    active_provider: 'LocalFixture', model: 'metadata', max_retries: 0,
    providers: { LocalFixture: {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: provider.baseUrl,
      default_model: 'metadata', discover_models: false, no_proxy: true,
      context_window_tokens: 128000, max_output_tokens: 1024, output_headroom_tokens: 1024, capabilities: { text: true, tools: true },
    } },
  });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Session tools', transport: 'local', command: binary, workspace }]);
  const gateway = await startGateway(context, { workspace, kcoderBin: binary, serversFile,
    serversStore: context.pathInState('servers-store.json'), env: { KCODER_CONFIG_DIR: context.pathInState('config') } });
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', await waitForGatewayRpcToken(context, gateway)));
  context.addCleanup('close session tool client', () => closeRpcAndWait(rpc));
  const initialized = await initializeRpc(rpc, 'session-tool-settings', { toolSelectionsV1: true, studioWorkModesV1: true });
  assert.equal(initialized.capabilities.experimental.toolSelectionLoadingV1, true);
  const read = () => rpc.request('settings/tools/selection/read', { includeLoading: true });
  const defaults = await read();
  for (const mode of defaults.modes) {
    assert.equal(mode.deferBuiltins, true, mode.mode);
    assert.deepEqual([...mode.deferredTools].sort(), [...deferredBuiltins].sort(), mode.mode);
  }
  for (const name of names) {
    assert.ok(defaults.tools.some(row => row.name === name && row.available), 'Missing selectable tool: ' + name);
    for (const mode of modes) assert.ok(defaults.modes.find(row => row.mode === mode).allowedTools.includes(name));
  }
  for (const name of disabled) {
    const tool = defaults.tools.find(row => row.name === name);
    assert.equal(tool?.unavailableReason, 'disabled_by_configuration', name);
    assert.equal(tool.available, false);
    assert.ok(defaults.modes.every(mode => !mode.allowedTools.includes(name)), name);
  }
  const worker = defaults.modes.find(row => row.mode === 'kworker');
  for (const name of [...directWorkerTools, ...deferredBuiltins]) assert.ok(worker.allowedTools.includes(name), name);
  const start = async mode => (await rpc.request('thread/start', { studioWorkMode: mode })).thread.id;
  const originalWorker = await start('kworker');
  const checkThread = async (threadId, mode, expected, deferred = true) => {
    const { tools } = await rpc.request('tools/catalog', { threadId, clientPresentation: { version: 1, studioWorkMode: mode } });
    assert.deepEqual(names.filter(name => tools.some(tool => tool.name === name)), expected);
    assert.ok(tools.every(tool => !disabled.includes(tool.name)));
    const attached = tools.map(tool => tool.name);
    if (deferred) assertDefaultToolDiscovery(attached);
    else for (const name of deferredBuiltins) assert.ok(attached.includes(name), name);
    if (mode === 'kworker') for (const name of directWorkerTools) assert.ok(attached.includes(name), name);
  };
  await checkThread(originalWorker, 'kworker', names);

  const browser = await startChromium(context, { label: 'session-tool-settings' });
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } });
  await page.goto(gateway.baseUrl + '/settings/tools', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('tool-selections-target')).toHaveValue('local', { timeout: 30_000 });
  const search = page.getByTestId('tool-selections-search');
  await search.fill('Snip');
  const snip = page.getByTestId('tool-selection-Snip');
  await expect(snip).toHaveAttribute('aria-checked', 'false');
  await expect(snip).toBeDisabled();
  // Search by meaning and by invocation name; all rows still come from Native.
  await search.fill((await search.getAttribute('placeholder')) === '搜索工具' ? '跨会话' : 'cross-session');
  for (const mode of modes) {
    await page.getByTestId('tool-selections-mode-' + mode).click();
    for (const name of names) await expect(page.getByTestId('tool-selection-' + name)).toHaveAttribute('aria-checked', 'true');
  }
  const loading = page.getByTestId('tool-selections-defer-builtins');
  const filter = page.getByTestId('tool-selections-deferred-filter');
  const badge = page.getByTestId('tool-selection-deferred-TaskCreate');
  await expect(loading).toHaveAttribute('aria-checked', 'true');
  await search.fill('TaskOutput');
  await expect(page.getByTestId('tool-selection-TaskOutput')).toBeVisible();
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('tool-selection-TaskOutput')).toHaveCount(0);
  await search.fill('TaskCreate');
  await expect(badge).toBeVisible();
  // Changing how tools load leaves the selected names and existing sessions intact.
  await loading.click();
  await expect(loading).toHaveAttribute('aria-checked', 'false');
  await expect(filter).toBeDisabled();
  await expect(badge).toHaveCount(0);
  await expect(page.getByTestId('tool-selection-TaskCreate')).toHaveAttribute('aria-checked', 'true');
  const direct = await read();
  assert.deepEqual(direct.modes.find(row => row.mode === 'kworker'), { ...worker, deferBuiltins: false, deferredTools: [] });
  assert.deepEqual(direct.modes.find(row => row.mode === 'kcoder'), defaults.modes.find(row => row.mode === 'kcoder'));
  const directWorker = await start('kworker');
  await checkThread(directWorker, 'kworker', names, false);
  await checkThread(originalWorker, 'kworker', names);
  await loading.click();
  await expect(loading).toHaveAttribute('aria-checked', 'true');
  await expect(badge).toBeVisible();
  assert.deepEqual((await read()).modes, defaults.modes);
  await checkThread(directWorker, 'kworker', names, false);
  await checkThread(await start('kworker'), 'kworker', names);
  for (const name of ['SendSessionMessage', 'ListTaskBoard']) {
    const previousWorker = (await read()).modes.find(row => row.mode === 'kworker');
    await search.fill(name);
    const toggle = page.getByTestId('tool-selection-' + name);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    const updated = await read();
    assert.equal(updated.modes.find(row => row.mode === 'kworker').deferBuiltins, true);
    assert.deepEqual(updated.modes.find(row => row.mode === 'kcoder').allowedTools, defaults.modes.find(row => row.mode === 'kcoder').allowedTools);
    assert.deepEqual(updated.modes.find(row => row.mode === 'kworker').allowedTools, previousWorker.allowedTools.filter(tool => tool !== name));
    await checkThread(await start('kcoder'), 'kcoder', names);
    await checkThread(await start('kworker'), 'kworker', names.filter(tool => tool !== name));
    await checkThread(originalWorker, 'kworker', names);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await checkThread(await start('kworker'), 'kworker', names);
  }
  // A missing entry point must remain off until explicitly selected again.
  await search.fill('tool_execute');
  const executor = page.getByTestId('tool-selection-tool_execute');
  await executor.click();
  await expect(executor).toHaveAttribute('aria-checked', 'false');
  await expect(loading).toHaveAttribute('aria-checked', 'true');
  await expect(loading).toHaveAccessibleDescription(/tool_search.*tool_execute/);
  await expect(filter).toBeDisabled();
  const missingRoute = (await read()).modes.find(row => row.mode === 'kworker');
  assert.equal(missingRoute.allowedTools.includes('tool_execute'), false);
  assert.deepEqual(missingRoute.deferredTools, []);
  await executor.click();
  await expect(filter).toBeEnabled();
  // Check the localized policy and its actual target count after a fresh editor read.
  for (const [language, mode, label, tag] of [
    ['zh-CN', 'kcoder', '低频内置工具按需加载', '按需'],
    ['en', 'kworker', 'Load less-used built-in tools on demand', 'On demand'],
  ]) {
    await page.goto(gateway.baseUrl + '/settings', { waitUntil: 'domcontentloaded' });
    const locale = page.getByTestId(`general-language-${language}-button`);
    await locale.click();
    await expect(locale).toHaveAttribute('aria-pressed', 'true');
    await expect(locale).toBeEnabled();
    await page.goto(gateway.baseUrl + '/settings/tools', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('tool-selections-mode-' + mode).click();
    await expect(loading).toHaveAccessibleName(label);
    await expect(loading).toHaveAttribute('aria-checked', 'true');
    await expect(filter).toContainText(String(defaults.modes.find(row => row.mode === mode).deferredTools.length));
    await filter.click();
    await expect(page.getByTestId('tool-selection-deferred-Config')).toHaveText(tag);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: context.pathInArtifacts(`tool-loading-${language}.png`), animations: 'disabled' });
  }
  assert.equal(provider.requests.length, 0);
  return { defaults: names, disabled, snipDefaultOffInStudio: true,
    modeDefaults: Object.fromEntries(defaults.modes.map(mode => [mode.mode, mode.allowedTools])),
    settingsAndThreadCatalogsAgree: true, existingWorkerRetainedSelection: true,
    loadingPolicyPreservedAcrossToolEdits: true, providerRequests: 0,
    successScreenshotReason: 'Check localized on-demand filter counts and enabled tool labels in both modes' };
});
