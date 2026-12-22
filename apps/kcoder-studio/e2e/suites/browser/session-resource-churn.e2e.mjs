import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { initializeRpc, openPageGatewayRpc, openRpc } from '../../harness/rpc.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
await assertRendererBuildFresh();
await runE2E(import.meta.url, { testId: 'bounded-ui-navigation-reconnect-cancel-resource-churn', tier: 'full-integration',
  modelPolicy: 'model-independent six-round UI/transport/process lifecycle under identical resource conditions' }, async context => {
  const rounds = 6;
  const multiple = process.env.KCODER_E2E_VARIANT_ID === 'navigation-cold-multiple';
  if (process.platform === 'win32' && (multiple || process.env.KCODER_E2E_VARIANT_ID === 'navigation-cold-start')) {
    throw new Error('UNMET_PREREQUISITE: standalone cold-start needs a run-owned Documents directory');
  }
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'ui-churn' });
  const model = await startApprovalModelFixture(context, { textOnly: true,
    ...(multiple ? { textOnlyResponse: 'SECOND_CHAT_READY' } : {}),
    delayedRequestNumbers: Array.from({ length: rounds }, (_, index) => index + 1), streamDelayMs: 30000 });
  const home = context.pathInState('config');
  await context.writeStateJson('config/settings.json', { active_provider: 'fixture', max_retries: 0, providers: { fixture: {
    api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
    // Count only the six foreground turns. The full tool catalog must fit without a pre-compaction request.
    default_model: 'fixture', context_window_tokens: 256000, output_headroom_tokens: 1024, max_output_tokens: 1024, no_proxy: true,
  } } });
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  // Windows resolves the account's actual Documents Known Folder for standalone chats.
  // Select the isolated project explicitly and still verify the observed process root below.
  const serversFile = process.platform === 'win32' ? await context.writeStateJson('servers.json', [{
    id: 'local', label: 'Churn workspace', runtime: 'kcoder', transport: 'local', command: binary, workspace,
  }]) : undefined;
  const start = label => startGateway(context, { label, workspace, serversFile, auth: true, kcoderBin: binary, env: { KCODER_CONFIG_DIR: home } });
  const gateway = await start('gateway');
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const observe = async (label, selected) => {
    const client = await openPageGatewayRpc(context, page, gateway, label, {
      open: (address, options) => {
        const url = new URL(address);
        if (selected) url.searchParams.set('workspace', selected);
        return openRpc(url.href, options);
      },
    });
    await initializeRpc(client, label);
    return client;
  };
  let rpc, processInfo;
  const listEvents = [];
  const turnRoutes = [];
  const failures = [];
  page.on('response', response => {
    if (response.status() >= 400 && failures.length < 30) {
      const url = new URL(response.url());
      failures.push({ local: url.origin === gateway.baseUrl, path: url.origin === gateway.baseUrl ? url.pathname : undefined,
        status: response.status() });
    }
  });
  page.on('websocket', socket => {
    const url = new URL(socket.url());
    const selected = url.searchParams.get('workspace');
    const requests = new Map();
    socket.on('framereceived', event => {
      let message;
      try { message = JSON.parse(String(event.payload)); } catch { return; }
      if (!requests.has(message?.id)) return;
      const method = requests.get(message.id);
      requests.delete(message.id);
      const result = message.result;
      listEvents.push({ method, generated: !!selected && selected !== workspace,
        code: message.error?.code, fields: Object.keys(result || {}).slice(0, 15),
        tasks: (result?.data || result?.items || result?.threads)?.length,
        containsTask: !!turnRoutes.length && JSON.stringify(result ?? null).includes(turnRoutes[0].thread) });
    });
    socket.on('framesent', event => {
      let request;
      try { request = JSON.parse(String(event.payload)); } catch { return; }
      if (/^(thread\/(list|standalone\/list|workspace\/lookup|resume)|runtime[./]work|workspace.*list)/.test(request?.method)) requests.set(request.id, request.method);
      if (request?.method !== 'turn/start') return;
      turnRoutes.push({ thread: request.params?.threadId,
        local: url.searchParams.get('server') === 'local', workspace: selected || workspace });
    });
  });
  await page.addInitScript(() => {
    const Native = window.WebSocket; const sockets = new Set(); window.__readStates = []; window.__liveSocketCount = () => sockets.size;
    window.WebSocket = class extends Native { constructor(...args) { super(...args); sockets.add(this);
      this.addEventListener('close', () => sockets.delete(this), { once: true }); this.addEventListener('message', event => { try { const m = JSON.parse(event.data); if (Array.isArray(m.result?.messages)) window.__readStates.push({thread:m.result.thread, messages:m.result.messages.map(x=>({role:x.role,turnId:x.turnId,status:x.status,id:x.id}))}); } catch {} }); } };
  });
  const login = async target => {
    await page.goto(target.baseUrl);
    await page.locator('input[name="token"]').fill(target.authToken);
    await Promise.all([page.waitForURL(target.baseUrl + '/'), page.locator('button[type="submit"]').click()]);
  };
  await login(gateway);
  if (process.platform === 'win32') {
    const project = page.getByTestId('project-item').filter({ hasText: 'Churn workspace' }).first();
    await project.hover();
    await project.getByTestId('project-new-conversation-button').click();
  }
  const base = await observe('default-resource-observer');
  const defaultProcess = await base.request('server/resources/read');
  const observations = [];
  const sidebar = page.getByTestId('desktop-sidebar');
  const snapshot = () => sidebar.evaluateAll(nodes => nodes.map(node => ({
    width: node.getBoundingClientRect().width, visible: node.getClientRects().length > 0,
    taskRows: Array.from(node.querySelectorAll('[data-testid^="runtime-local-task-row-"]'), row =>
      ({ visible: row.getClientRects().length > 0, id: row.dataset.testid })),
    expanded: Array.from(node.querySelectorAll('[aria-expanded]'), n =>
      ({ name: n.getAttribute('aria-label')?.slice(0, 80), expanded: n.getAttribute('aria-expanded') })),
    text: node.innerText.slice(0, 600),
  })));
  for (let round = 0; round < rounds; round++) {
    await page.getByTestId('chat-message-input').fill(`CHURN_ROUND_${round}`);
    await page.getByTestId('send-message-button').click();
    await waitFor(() => model.requests.length === round + 1, 15000, 'one intended streaming request');
    try {
      await page.getByTestId('desktop-chat-scroll-content').getByText(`ACTIVE_STREAM_PARTIAL: CHURN_ROUND_${round}`, { exact: true }).waitFor({ timeout: 15000 });
    } catch (error) {
      await context.writeArtifactJson('partial-diagnostic.json', { round, turns: turnRoutes.length, requests: model.requests.length,
        failures, resource: await (rpc ?? base).request('server/resources/read'), text: await page.getByTestId('desktop-chat-scroll-content').innerText() });
      throw error;
    }
    // Standalone conversations may create their own workspace. The catalog's
    // default app-server cannot report activity for that separate process.
    assert.equal(turnRoutes.length, round + 1);
    const route = turnRoutes[round];
    assert.ok(route.local && route.thread);
    assert.deepEqual(route, turnRoutes[0], 'reopening must keep the original thread and workspace');
    if (!rpc) {
      const subpath = relative(await realpath(context.stateDir), await realpath(route.workspace));
      assert.ok(subpath && !isAbsolute(subpath) && subpath.split(sep)[0] !== '..', 'expected a run-owned workspace');
      rpc = route.workspace === workspace ? base : await observe('task-resource-observer', route.workspace);
      processInfo = await rpc.request('server/resources/read');
    }
    const beforeNavigation = await rpc.request('server/resources/read');
    const beforeSidebar = await snapshot();
    await page.getByTestId('plugins-button').click(); await page.getByTestId('plugins-add-marketplace-button').waitFor();
    const active = await rpc.request('server/resources/read');
    await context.writeProgressJson('resource-scope.json', { round, taskWorkspace: rpc !== base,
      defaultProcess: defaultProcess.processId, beforeNavigation, active });
    assert.equal(beforeNavigation.activity.runningTurns, 1, 'observer must see the streaming turn before navigating');
    assert.equal(active.processId, processInfo.processId);
    assert.equal(active.activity.runningTurns, 1, 'navigation must not evict protected execution');
    try {
      await sidebar.getByTestId('runtime-local-task-row-kcoder:local:' + route.thread)
        .filter({visible:true}).click({ timeout: 6000 });
    } catch (error) {
      await context.writeArtifactJson('missing-task-row.json', { round, beforeSidebar, afterSidebar:await snapshot(),failures,listEvents,
        activity: (await rpc.request('server/resources/read')).activity });
      await page.screenshot({ path:context.pathInArtifacts('missing-task-row.png'), mask: [page.locator('input[name=token]')] });
      throw error;
    }
    try { await page.getByTestId('pause-response-button').click({ timeout: 5000 }); }
    catch (error) {
      await context.writeArtifactJson('reopen-diagnostic.json', { resource: await rpc.request('server/resources/read'), text: await page.locator('body').innerText(), reads: await page.evaluate(() => window.__readStates) });
      await page.screenshot({ path: context.pathInArtifacts('reopen-diagnostic.png') }); throw error;
    }
    await waitFor(async () => (await rpc.request('server/resources/read')).activity.runningTurns === 0, 15000, 'cancel acknowledged');
    await page.reload();
    await page.getByTestId('chat-message-input').waitFor({ timeout: 15000 });
    await waitFor(async () => {
      const resource = await rpc.request('server/resources/read');
      return resource.activity.pendingServiceRequests === 0 && resource.activity.runningTurns === 0;
    }, 15000, 'settled resource baseline');
    const resource = await rpc.request('server/resources/read');
    assert.equal(resource.processId, processInfo.processId, 'one shared app-server survives churn');
    assert.equal(resource.activity.residentThreads, 1, 'same conversation does not allocate more residents');
    assert.equal(resource.activity.pendingApprovals, 0);
    assert.equal(resource.activity.pendingQuestions, 0);
    assert.equal(resource.activity.terminalSessions, 0);
    assert.equal(resource.activity.browserSessions, 0);
    let lastSockets = -1; let stableSince = Date.now();
    const liveSockets = await waitFor(async () => {
      const count = await page.evaluate(() => window.__liveSocketCount());
      if (count !== lastSockets) { lastSockets = count; stableSince = Date.now(); }
      return Date.now() - stableSince >= 1000 ? { count } : null;
    }, 15000, 'same settled client-count baseline', 100);
    observations.push({ round: round + 1, liveSockets: liveSockets.count,
      processId: resource.processId, residentThreads: resource.activity.residentThreads, runningTurns: resource.activity.runningTurns });
  }
  await context.writeArtifactJson('churn-rounds.json', observations);
  assert.ok(observations.every(value => value.liveSockets <= observations[0].liveSockets + 1), 'live client count must not grow per navigation round');
  assert.equal(model.requests.length, rounds);
  const after = await base.request('server/resources/read');
  assert.equal(after.processId, defaultProcess.processId, 'the default background survives navigation');
  assert.equal(after.activity.runningTurns, 0);
  if (multiple) {
    await page.getByTestId('new-chat-button').click();
    await page.getByTestId('chat-message-input').fill('另一条独立会话');
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('message-assistant').filter({hasText:'SECOND_CHAT_READY'}).waitFor();
    assert.equal(model.requests.length, rounds + 1);
    assert.equal(turnRoutes.length, rounds + 1);
    assert.notEqual(turnRoutes[rounds].thread, turnRoutes[0].thread);
    assert.notEqual(turnRoutes[rounds].workspace, turnRoutes[0].workspace);
  }
  await page.goto('about:blank');
  rpc.close();
  if (rpc !== base) base.close();
  await context.stopOwned('gateway');
  const logs = (await readFile(gateway.logPath, 'utf8')).split('\n');
  const owners = new Set([defaultProcess.processId, processInfo.processId]);
  const brokers = owners.size + Number(multiple);
  if (process.platform === 'win32') {
    // The Windows job terminates Node without SIGTERM. Count launches and
    // verify every observed Native process exited, independently of stderr on exit.
    assert.equal(logs.filter(line => line.startsWith('{"event":"native-spawn",')).length, brokers);
    for (const pid of owners) {
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      await waitFor(() => {
        try { process.kill(pid, 0); return false; }
        catch (error) { if (error.code === 'ESRCH') return true; throw error; }
      }, 10000, 'the owned app-server to exit');
    }
  } else {
    const metrics = logs.filter(line => line.startsWith('{"event":"broker-lifecycle",')).map(JSON.parse);
    assert.equal(metrics.length, brokers, 'navigation reuses one broker per observed workspace');
    assert.equal(metrics.at(-1).brokerCount, 0, 'broker count returns to zero after shutdown');
  }
  await context.writeArtifactJson('churn-observations.json', { observations, brokersCreated: brokers, finalBrokerCount: 0,
    shutdownEvidence: process.platform === 'win32' ? 'native-process-exit' : 'broker-lifecycle' });
  if (multiple || process.env.KCODER_E2E_VARIANT_ID === 'navigation-cold-start') {
    const cold = await start('gateway-restarted');
    listEvents.length = 0;
    await login(cold);
    await page.getByTestId('chat-message-input').waitFor();
    const row = sidebar.getByTestId('runtime-local-task-row-kcoder:local:' + turnRoutes[0].thread);
    let listing;
    try {
      await row.waitFor({timeout: 15_000});
      listing = listEvents.slice();
      assert.ok(listing.some(event => event.method === 'thread/standalone/list' && event.containsTask));
      assert.ok(!listing.some(event => event.generated), 'listing metadata must not open a broker for the cold workspace');
      if (multiple) {
        const second = sidebar.getByTestId('runtime-local-task-row-kcoder:local:' + turnRoutes[rounds].thread);
        await second.filter({ hasText: '另一条独立会话' }).waitFor();
        assert.equal(await second.count(), 1);
        await second.click();
        await page.getByTestId('message-assistant').filter({ hasText: 'SECOND_CHAT_READY' }).waitFor();
      }
      await row.click();
      await page.getByTestId('desktop-chat-scroll-content').getByText('CHURN_ROUND_5', { exact: true }).waitFor();
      assert.ok(listEvents.some(event => event.generated && event.method === 'thread/list' && event.containsTask));
    } finally {
      await context.writeArtifactJson('cold-start.json', {
        originalInList: await row.count(), modelRequests: model.requests.length,
        visibleRows: (await snapshot()).filter(s => s.visible).flatMap(s => s.taskRows).length,
        listing, listEvents: listEvents.slice(-20),
      });
    }
    assert.equal(model.requests.length, rounds + Number(multiple), 'opening history never sends the input again');
  }
  await page.close();
  return { rounds, modelRequests: model.requests.length, stableProcess: true, finalBrokerCount: 0 };
});
