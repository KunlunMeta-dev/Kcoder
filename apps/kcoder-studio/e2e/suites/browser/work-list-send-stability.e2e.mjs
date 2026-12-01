import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { initializeRpc, openPageGatewayRpc, openRpc } from '../../harness/rpc.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { RUNTIME_ACTIVITY_CHANGED } from '../../../shared/runtimeActivityEvents.js';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'ordinary-send-no-global-scan-and-stable-sidebar', tier: 'pr-smoke',
  modelPolicy: 'model-independent request-count and DOM stability; local text fixture only',
}, async context => {
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const model = await startApprovalModelFixture(context, { textOnly: true, textOnlyResponse: ({ userText }) => `Reply: ${userText}` });
  const settings = await context.writeStateJson('config/settings.json', {
    active_provider: 'fixture', providers: { fixture: {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'fixture', context_window_tokens: 128000, output_headroom_tokens: 8192,
      max_output_tokens: 8192, no_proxy: true,
    } },
  });
  const servers = [];
  for (const id of ['a', 'b', 'c']) {
    const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: `sidebar-${id}` });
    servers.push({ id, label: `Server ${id}`, transport: 'local', command: binary, workspace, settingsFile: settings });
  }
  const serversFile = await context.writeStateJson('servers.json', servers);
  const gateway = await startGateway(context, { auth: true, workspace: servers[0].workspace, serversFile, kcoderBin: binary,
    env: { KCODER_CONFIG_DIR: resolve(settings, '..') } });
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 500 } });
  await page.goto(gateway.baseUrl);
  await page.locator('input[name="token"]').fill(gateway.authToken);
  await Promise.all([
    page.waitForURL(url => !url.pathname.startsWith('/login')),
    page.locator('button[type="submit"]').click(),
  ]);
  const openFor = (serverId, label, observerId = 'none') => openPageGatewayRpc(context, page, gateway, label, {
    open: (url, options) => {
      const scoped = new URL(url);
      scoped.searchParams.set('server', serverId);
      scoped.searchParams.set('runtimeObserver', observerId);
      return openRpc(scoped.toString(), options);
    },
  });
  let selectedThread;
  for (const server of servers) {
    const rpc = await openFor(server.id, `close seed ${server.id}`);
    await initializeRpc(rpc, 'send-stability-seed');
    for (let index = 0; index < 5; index++) {
      const thread = (await rpc.request('thread/start', {})).thread.id;
      await rpc.request('thread/metadata/update', { threadId: thread, title: `${server.id}-${index}` });
      if (server.id === 'c' && index === 0) {
        selectedThread = thread;
        const turn = await rpc.request('turn/start', { threadId: thread, input: [{ type: 'text', text: 'W2_INITIAL' }] });
        await rpc.waitFor(message => message.method === 'turn/completed' && message.params?.turnId === turn.turn.id, 15000, 'initial persisted turn');
      }
    }
    rpc.close();
  }
  const directoryObserver = await openFor('c', 'close independent directory observer', 'independent-directory-observer');
  await initializeRpc(directoryObserver, 'send-stability-observer');
  const activityNotices = () => directoryObserver.messages().filter(message => message.method === RUNTIME_ACTIVITY_CHANGED);
  await waitFor(() => activityNotices().length > 0, 5_000, 'independent observer initial directory refresh');
  const scans = [];
  let lastScanAt = 0;
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push({kind:'pageerror',message:context.redactText(String(error))}));
  page.on('console',message=>{if(message.type()==='error')pageErrors.push({kind:'console',message:context.redactText(message.text().slice(0,2000))});});
  page.on('requestfailed',request=>pageErrors.push({kind:'requestfailed',path:new URL(request.url()).pathname,error:request.failure()?.errorText}));
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    try {
      const message = JSON.parse(String(payload));
      if (['thread/list', 'runtime.workspaces.list', 'runtime.worktrees.list'].includes(message.method)) {
        scans.push({ method: message.method, server: new URL(socket.url()).searchParams.get('server') });
        lastScanAt = Date.now();
      }
    } catch { /* Ignore non-JSON frames. */ }
  }));
  let stage = 'initial-list';
  try {
    await page.goto(gateway.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('desktop-sidebar').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="project-item-button"]').length >= 3);
    for (const button of await page.getByTestId('project-item-button').all()) {
      if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
    }
    const selected = page.getByTestId(`runtime-local-task-row-kcoder:c:${selectedThread}`);
    await selected.waitFor();
    await selected.click();
    await page.getByTestId('message-assistant').filter({ hasText: 'W2_INITIAL' }).waitFor();
    // Complete a deliberate baseline scan before observing ordinary send traffic.
    await page.evaluate(() => window.__KCODER_STUDIO_E2E__.invokeRuntimeCommand('local_executor_request', { method: 'runtime.tasks.list', params: {} }));
    await waitFor(() => Date.now() - lastScanAt >= 500, 10_000, 'initial work-list scans settled');
    await page.evaluate(() => {
      const list = document.querySelector('[data-testid="sidebar-worklists-scroll"]');
      list.scrollTop = 0;
      const order = () => [...document.querySelectorAll('[data-testid="project-item-button"]')].map(node => node.closest('[data-sidebar-sortable-id]')?.getAttribute('data-sidebar-sortable-id'));
      const initialOrder = JSON.stringify(order());
      const probe = { scrollCalls: 0, scrollTop: list.scrollTop, orderChanges: [], rows: [...document.querySelectorAll('[data-testid^="runtime-local-task-row-"]')] };
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (...args) {
        if (this.getAttribute('data-testid')?.startsWith('runtime-local-task-row-')) probe.scrollCalls++;
        return original.apply(this, args);
      };
      new MutationObserver(() => { const value = JSON.stringify(order()); if (value !== initialOrder && probe.orderChanges.length < 10) probe.orderChanges.push(value); }).observe(list, { subtree: true, childList: true });
      window.__sendStability = probe;
    });
    const baseline = scans.length;
    const observerBaseline = activityNotices().length;
    stage = 'ordinary-send';
    await page.getByTestId('chat-message-input').click();
    await page.keyboard.insertText('W2_FOLLOWUP');
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('message-assistant').filter({ hasText: 'W2_FOLLOWUP' }).waitFor();
    await page.getByTestId('pause-response-button').waitFor({ state: 'hidden' });
    await page.waitForTimeout(250);
    await waitFor(() => activityNotices().length > observerBaseline, 5_000, 'peer directory received turn activity');
    assert.deepEqual(activityNotices().at(-1).params, {});
    const ordinaryScans = scans.slice(baseline);
    const ordinary = await page.evaluate(() => ({ scrollCalls: window.__sendStability.scrollCalls,
      scrollTop: document.querySelector('[data-testid="sidebar-worklists-scroll"]').scrollTop,
      expectedScrollTop: window.__sendStability.scrollTop, orderChanges: window.__sendStability.orderChanges,
      rowsPreserved: window.__sendStability.rows.every(node => node.isConnected) }));
    assert.deepEqual(ordinaryScans, []);
    assert.equal(ordinary.scrollCalls, 0);
    assert.equal(ordinary.scrollTop, ordinary.expectedScrollTop);
    assert.equal(ordinary.rowsPreserved, true);
    assert.deepEqual(ordinary.orderChanges, []);
    stage = 'new-conversation';
    const project = page.getByTestId('project-item').filter({ has: selected });
    await project.getByTestId('project-new-conversation-button').click();
    await page.getByTestId('chat-message-input').click();
    await page.keyboard.insertText('W2_NEW_CONVERSATION');
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('message-assistant').filter({ hasText: 'W2_NEW_CONVERSATION' }).waitFor();
    await page.getByTestId('pause-response-button').waitFor({ state: 'hidden' });
    const created = await page.evaluate(() => ({ orderChanges: window.__sendStability.orderChanges,
      rowsPreserved: window.__sendStability.rows.filter(node => !node.getAttribute('data-testid').startsWith('runtime-local-task-row-kcoder:c:')).every(node => node.isConnected) }));
    assert.deepEqual(created.orderChanges, []);
    assert.equal(created.rowsPreserved, true);
    assert.ok(model.requests.length <= 3);
    await page.screenshot({ path: context.pathInArtifacts('sidebar-stable.png') });
    return { ordinaryScans, ordinary, created, peerActivityObserved: true, providerRequests: model.requests.length, stage: 'complete' };
  } catch (error) {
    await context.writeArtifactJson('failure-state.json', { stage, scans, pageErrors, text: await page.locator('body').innerText() });
    await page.screenshot({ path: context.pathInArtifacts('failure.png') });
    throw error;
  } finally { await page.close(); }
});
