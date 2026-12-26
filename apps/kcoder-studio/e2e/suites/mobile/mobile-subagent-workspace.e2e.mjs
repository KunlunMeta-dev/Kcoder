import assert from 'node:assert/strict';
import { basename, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startSubagentModelFixture, subagentFixtureSettings, recordSubagentTestInputs } from '../../harness/subagent-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from '../../../mobile/scripts/gateway-mobile-web-manifest.mjs';
import { exportMobileWeb } from '../../harness/mobile-web-export.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

// Model-independent: actual Mobile UI/Gateway/Engine receipts, parent-owned questions, paging and stop CAS.
// Fixed SSE triggers these protocol states; no inference about model behavior or native devices.
const inboxOnly = process.env.KCODER_E2E_MOBILE_INBOX_ONLY === '1';
await runE2E(import.meta.url, {
  testId: inboxOnly ? 'mobile-interaction-inbox-parent-escalation' : 'mobile-subagent-public-workspace-receipt-recovery',
  tier: 'full-integration',
  modelPolicy: inboxOnly
    ? 'model-independent real Mobile Web and Gateway; exact parent-question Inbox route, reply, authoritative resolved receipt and row removal; fixed protocol fixture; no public-output folding or recovery claim'
    : 'model-independent real Mobile Web and Gateway; malformed committed reply and original-ID recovery',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const fixture = await startSubagentModelFixture(context, { shellCommand: 'echo S03_TOOL_DONE' });
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  let dist = process.env.KCODER_E2E_MOBILE_WEB_ROOT;
  if (dist) {
    const manifestBytes = await readFile(resolve(dist, 'kcoder-mobile-web.json'));
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    assert.equal(manifestSha256, process.env.KCODER_E2E_MOBILE_WEB_MANIFEST_SHA256, 'the selected Mobile build must match its pin');
    assert.deepEqual(await buildGatewayMobileWebManifest(dist), JSON.parse(manifestBytes.toString('utf8')));
    await context.writeArtifactJson('mobile-static-input.json', { manifestSha256 });
  } else {
    const mobileWeb = await exportMobileWeb(context, {
      label: 'mobile-subagent-workspace-export', outputName: 'mobile-web-export', deployMount: true,
    });
    dist = mobileWeb.path;
    await writeGatewayMobileWebManifest(dist, await buildGatewayMobileWebManifest(dist, { expectedFiles: mobileWeb.bundleFiles }));
  }
  await recordSubagentTestInputs(context, binary, dist);
  const settings = await context.writeStateJson('config/settings.json', subagentFixtureSettings(fixture.baseUrl));
  const key = 'owned-mobile-subagent-fixture'; context.registerSecret(key);
  await context.writeStateJson('config/credentials.json', { fixture: { type: 'api', key } });
  const servers = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned local target', runtime: 'kcoder',
    transport: 'local', command: binary, workspacePath: workspace, settingsFile: settings }]);
  const gateway = await startGateway(context, { workspace, kcoderBin: binary, auth: true, serversFile: servers,
    env: { KCODER_CONFIG_DIR: context.pathInState('config'), KCODER_STUDIO_MOBILE_WEB_ROOT: dist } });
  let thread, primary, stoppable;
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const activeControl = page.locator(':not([inert], [inert] *, [aria-hidden="true"], [aria-hidden="true"] *):visible');
  const ui = id => page.getByTestId(id).and(activeControl);
  const steers = [], stops = [], questionResponses = [], questionRequests = [], resolvedQuestions = [],
    interactionStatusReads = [], turnCompletions = [];
  let nextSocketId = 0, threadStartConnectionId = null;
  let corruptNext = true, queries = 0, agents = [];
  const publicPages = [], finishedChildRuns = [];
  await page.routeWebSocket('**/rpc*', socket => {
    const connectionId = ++nextSocketId;
    let initializedAppServerId = null;
    const upstream = socket.connectToServer(), methods = new Map();
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.id !== undefined && frame.method) methods.set(frame.id, frame.method);
      if (frame.method === 'turn/start') { thread = frame.params.threadId; threadStartConnectionId = connectionId; }
      if (frame.method === 'agent/steer') steers.push(frame.params);
      if (frame.method === 'agent/stop') stops.push(frame.params);
      if (frame.method === 'interaction/status/read') interactionStatusReads.push({
        connectionId,
        requestId: frame.id,
        kind: frame.params?.kind ?? null,
        requestIdentity: frame.params?.requestId ?? null,
        interactionId: frame.params?.questionId ?? frame.params?.approvalId ?? null,
        threadId: frame.params?.threadId ?? null,
        turnId: frame.params?.turnId ?? null,
        appServerEpoch: frame.params?.appServerEpoch ?? null,
      });
      if (frame.result?.answers) questionResponses.push(frame);
      upstream.send(raw);
    });
    upstream.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.method === 'question/request') {
        questionRequests.push({
          connectionId,
          requestId: frame.id,
          questionId: frame.params.questionId ?? String(frame.id),
          serverId: frame.params.serverId ?? null,
          backendIdentityMatchesInitialize: frame.params.serverId === initializedAppServerId,
          threadId: frame.params.threadId ?? null,
          turnId: frame.params.turnId ?? null,
          appServerEpoch: frame.params.appServerEpoch ?? null,
          agentId: frame.params.sourceAgent?.agentId ?? null,
          parentSessionId: frame.params.sourceAgent?.parentSessionId ?? null,
          containsForegroundQuestion: JSON.stringify(frame.params.questions ?? []).includes('S03_ACTUAL_FOREGROUND_QUESTION'),
        });
      }
      if (frame.method === 'question/resolved') resolvedQuestions.push({
        connectionId,
        requestId: frame.params?.requestId ?? null,
        questionId: frame.params?.questionId ?? null,
        threadId: frame.params?.threadId ?? null,
        turnId: frame.params?.turnId ?? null,
        appServerEpoch: frame.params?.appServerEpoch ?? null,
      });
      if (frame.method === 'turn/completed') turnCompletions.push({
        connectionId,
        threadId: frame.params?.threadId ?? null,
        turnId: frame.params?.turnId ?? null,
        status: frame.params?.status ?? null,
      });
      if (methods.get(frame.id) === 'initialize' && frame.result) {
        initializedAppServerId = typeof frame.result.sessionId === 'string' && frame.result.sessionId.length
          ? `server-${frame.result.sessionId}` : null;
      }
      if (methods.get(frame.id) === 'agent/list' && frame.result) agents = frame.result.agents;
      if (frame.method === 'agent/stream/event' && frame.params?.method === 'turn/completed')
        finishedChildRuns.push({ agentId: frame.params.agentId, runId: frame.params.runId, status: frame.params.params?.turn?.status });
      const snapshot = frame.method === 'agent/stream/reset' ? frame.params : methods.get(frame.id) === 'agent/stream/subscribe' ? frame.result : null;
      if (snapshot?.active === false) finishedChildRuns.push({ agentId: snapshot.agentId, runId: snapshot.runId, status: snapshot.status });
      if (methods.get(frame.id) === 'agent/artifact/read' && frame.result) publicPages.push({
        agentId: frame.result.agentId, revision: frame.result.revision, offset: frame.result.offset, nextOffset: frame.result.nextOffset,
        hasPrivateThinking: (frame.result.content ?? '').includes('S03_PRIVATE_THINKING'),
        hasFinalOutput: (frame.result.content ?? '').includes('S03_AGENT_DONE'),
      });
      if (methods.get(frame.id) === 'agent/message/read') queries++;
      if (methods.get(frame.id) === 'interaction/status/read') interactionStatusReads.push({
        connectionId,
        requestId: frame.id,
        kind: frame.result?.kind ?? null,
        requestIdentity: frame.result?.requestId ?? null,
        interactionId: frame.result?.questionId ?? frame.result?.approvalId ?? null,
        threadId: frame.result?.threadId ?? null,
        turnId: frame.result?.turnId ?? null,
        appServerEpoch: frame.result?.appServerEpoch ?? null,
        status: frame.result?.status ?? null,
      });
      if (methods.get(frame.id) === 'agent/steer' && frame.result && corruptNext) {
        corruptNext = false;
        socket.send(JSON.stringify({ ...frame, result: { ...frame.result, clientMessageId: 'cmd:0:wrong-identity' } })); return;
      }
      socket.send(raw);
    });
  });
  try {
    await page.goto(`${gateway.baseUrl}/mobile/`);
    await ui('welcome-direct-connection').click();
    await ui('gateway-endpoint').fill(gateway.baseUrl);
    await ui('gateway-token').fill(gateway.authToken);
    await ui('gateway-connect').click();
    const selectedProject = ui('draft-context-project-name').and(page.getByText(basename(workspace), { exact: true }));
    await selectedProject.waitFor({ timeout: 30000 });
    assert.equal((await selectedProject.textContent())?.trim(), basename(workspace),
      'the Gateway connection opens its owned default project');
    await ui('message-input').fill('S03_START');
    await ui('send-message').click();
    await waitFor(() => questionRequests.find(row => row.containsForegroundQuestion),
      60000, 'parent question after child guidance');
    const foregroundRequest = questionRequests.find(row => row.containsForegroundQuestion);
    assert.ok(foregroundRequest, 'the parent question must have an exact owner locator');
    assert.equal(foregroundRequest.backendIdentityMatchesInitialize, true,
      'the request backend ID must match server-${initialize.sessionId}, independent of Gateway target ID');
    assert.equal(foregroundRequest.threadId, thread, 'the request must belong to the current runtime thread');
    assert.equal(foregroundRequest.agentId, null);
    assert.equal(foregroundRequest.parentSessionId, null);
    assert.ok(fixture.observations.some(row => row.kind === 'child-question-guidance' && row.tag === 'history1'));
    await ui('task-header').getByRole('button').first().click();
    await page.waitForURL(url => /^\/mobile\/h\/[^/]+\/?$/.test(url.pathname), { timeout: 15000 });
    await ui('interaction-inbox').waitFor({ timeout: 15000 });
    await ui('interaction-inbox').click();
    await page.waitForURL(url => /^\/mobile\/h\/[^/]+\/inbox$/.test(url.pathname), { timeout: 15000 });
    const inboxUrl = page.url();
    const foregroundRow = ui(`inbox-row-question-${foregroundRequest.requestId}`);
    await foregroundRow.waitFor({ timeout: 15000 });
    await page.screenshot({ path: context.pathInArtifacts('interaction-inbox-390x844-zh.png'), fullPage: true });
    await page.setViewportSize({ width: 320, height: 844 });
    const inboxRowBox = await foregroundRow.boundingBox();
    assert.ok(inboxRowBox && inboxRowBox.x >= 0 && inboxRowBox.x + inboxRowBox.width <= 320,
      'the Inbox row must remain inside a 320px Mobile Web viewport');
    await page.screenshot({ path: context.pathInArtifacts('interaction-inbox-320x844-zh.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await ui(`inbox-open-question-${foregroundRequest.requestId}`).click();
    await page.waitForURL(url => url.pathname.includes('/task/') &&
      url.searchParams.get('requestId') === String(foregroundRequest.requestId), { timeout: 15000 });
    const foregroundUrl = new URL(page.url());
    assert.equal(foregroundUrl.searchParams.get('kind'), 'question');
    assert.equal(foregroundUrl.searchParams.get('interactionId'), foregroundRequest.questionId);
    assert.equal(foregroundUrl.searchParams.get('turnId'), foregroundRequest.turnId);
    assert.equal(foregroundUrl.searchParams.get('appServerEpoch'), foregroundRequest.appServerEpoch);
    assert.equal(foregroundUrl.searchParams.has('token'), false);
    assert.deepEqual([...foregroundUrl.searchParams.keys()].sort(),
      ['appServerEpoch', 'interactionId', 'kind', 'requestId', 'turnId'],
      'the URL carries only the exact non-secret interaction locator');
    const foreground = ui('question-card')
      .filter({ hasText: 'S03_ACTUAL_FOREGROUND_QUESTION' });
    await foreground.waitFor({ timeout: 30000 });
    await page.screenshot({ path: context.pathInArtifacts('interaction-inbox-parent-focus-390x844-zh.png'), fullPage: true });
    await page.setViewportSize({ width: 320, height: 844 });
    const focusedQuestionBox = await foreground.boundingBox();
    assert.ok(focusedQuestionBox && focusedQuestionBox.x >= 0 && focusedQuestionBox.x + focusedQuestionBox.width <= 320,
      'the exact parent question must remain inside a 320px Mobile Web viewport');
    await page.screenshot({ path: context.pathInArtifacts('interaction-inbox-parent-focus-320x844-zh.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await context.writeArtifactJson('interaction-inbox-route.json', {
      platform: 'Mobile Web Chromium', nativeDevice: false,
      homeToInboxToParent: true,
      locator: {
        kind: 'question', requestId: foregroundRequest.requestId,
        interactionId: foregroundRequest.questionId, turnId: foregroundRequest.turnId,
        appServerEpoch: foregroundRequest.appServerEpoch,
      },
      profileScopeSerialized: false, promptSerialized: false, answerSerialized: false,
      parentQuestionSelected: true,
    });
    await foreground.getByRole('radio', { name: /Proceed/ }).click();
    await foreground.getByTestId('question-submit').click();
    await page.getByText('S03_PARENT_DONE', { exact: true }).and(activeControl).waitFor({ timeout: 60000 });
    if (inboxOnly) {
      assert.ok(questionResponses.some(frame => frame.result.answers), 'the focused parent question was answered once');
      await waitFor(() => resolvedQuestions.some(row => row.requestId === foregroundRequest.requestId &&
        row.questionId === foregroundRequest.questionId && row.threadId === foregroundRequest.threadId &&
        row.turnId === foregroundRequest.turnId && row.appServerEpoch === foregroundRequest.appServerEpoch),
      15000, 'authoritative resolution for the parent request');
      await page.goto(inboxUrl);
      await page.getByText('待处理请求', { exact: true }).and(activeControl).first().waitFor({ timeout: 15000 });
      const resolvedRow = ui(`inbox-row-question-${foregroundRequest.requestId}`);
      await waitFor(async () => await resolvedRow.count() === 0, 15000, 'resolved request removed from Inbox');
      return {
        platform: 'Mobile Web Chromium', nativeDevice: false, homeToInboxToParent: true,
        exactLocatorRoute: true, parentAnswered: true, authoritativeResolutionObserved: true,
        inboxRowRemoved: true, viewportWidths: [320, 390],
      };
    }
    const taskUrl = new URL(page.url());
    assert.ok(taskUrl.pathname.endsWith('/' + thread));
    taskUrl.search = '';
    await page.goto(taskUrl.toString());
    await page.getByTestId('subagent-steer-open').and(activeControl).first().waitFor();
    await ui('message-input').fill('父任务中文草稿\n下一行');
    await ui('task-more').click();
    await ui('mobile-subagents-open').click();
    await waitFor(() => agents.length === 6, 15000, 'authoritative Mobile agent list');
    primary = agents.find(row => row.presentation?.goal?.includes('S03_WORKER_primary'));
    stoppable = agents.find(row => row.presentation?.goal?.includes('S03_WORKER_stoppable'));
    assert.ok(primary && stoppable);
    await ui(`mobile-subagent-${primary.agentId}`).click();
    await ui('mobile-subagent-panel').getByText('中文记录', { exact: false }).waitFor({ timeout: 15000 });
    await ui('mobile-subagent-draft').fill('S03_ADJUST_ONE');
    await ui('mobile-subagent-send').click();
    await ui('mobile-subagent-query').waitFor();
    await page.getByText('结果可能未知', { exact: false }).and(activeControl).waitFor();
    const id = steers[0].clientMessageId;
    assert.deepEqual(steers[0].expectedBackgroundRun, primary.backgroundRun);
    const saved = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kcoder.mobile.agent-intent.v1:')).map(key => localStorage.getItem(key)));
    assert.ok(saved.some(row => row.includes(id)));
    assert.ok(saved.every(row => !row.includes('S03_ADJUST_ONE')));
    await page.reload();
    await ui(`activity-background-${primary.agentId}`).getByTestId('subagent-steer-open').waitFor();
    await ui('task-more').click();
    await ui('mobile-subagents-open').click();
    await ui(`mobile-subagent-${primary.agentId}`).click();
    await ui('mobile-subagent-query').waitFor();
    assert.equal(steers.length, 1, 'reload never resends unknown command');
    await ui('mobile-subagent-query').click();
    await waitFor(() => queries === 1, 10000, 'received the original message receipt');
    await ui('mobile-subagent-query').waitFor({ state: 'hidden', timeout: 10000 });
    await ui('mobile-subagent-send').waitFor();
    assert.equal(queries, 1); assert.equal(steers.length, 1);
    await ui('mobile-subagent-draft').fill('S03_ADJUST_TWO');
    await ui('mobile-subagent-interrupt-send').waitFor({ timeout: 5000 });
    await ui('mobile-subagent-send').click();
    await waitFor(() => steers.length === 2, 10000, 'explicit second instruction');
    assert.deepEqual(steers[1].expectedBackgroundRun, primary.backgroundRun);
    fixture.release('primary-model');
    await waitFor(() => fixture.observations.filter(row => row.kind === 'child-question-guidance' && row.tag === 'primary').length === 2,
      30000, 'two child requests returned control to the parent');
    assert.deepEqual(fixture.observations.filter(row => row.kind === 'child-question-guidance' && row.tag === 'primary')
      .map(row => row.count), [2, 3]);
    await waitFor(() => finishedChildRuns.some(run => run.agentId === primary.agentId && run.runId === primary.backgroundRun.runId && run.status === 'completed'), 20000, 'terminal status on the selected child stream');
    assert.ok(questionRequests.every(row => row.requestId === foregroundRequest.requestId && row.agentId === null));
    assert.equal(await ui('question-card').count(), 0);
    await ui('mobile-subagent-more').click();
    await ui('mobile-subagent-history').click();
    const childPages = () => publicPages.filter(row => row.agentId === primary.agentId);
    let currentPage = await waitFor(() => childPages().at(-1), 15000, 'first public transcript page');
    assert.equal(currentPage.offset, 0);
    for (let i = 0; currentPage.nextOffset != null && i < 32; i++) {
      const expectedOffset = currentPage.nextOffset;
      assert.ok(expectedOffset > currentPage.offset);
      await ui('mobile-subagent-panel').getByText('下一页', { exact: true }).click();
      currentPage = await waitFor(() => childPages().find(row => row.offset === expectedOffset),
        10000, 'next page for the same public transcript');
    }
    const pages = childPages();
    assert.ok(pages.length > 1 && currentPage.nextOffset == null);
    assert.ok(pages.every(row => row.revision === pages[0].revision && !row.hasPrivateThinking));
    assert.ok(pages.some(row => row.hasFinalOutput), 'complete public history includes the terminal output');
    await ui('mobile-subagent-back').click();
    await ui(`mobile-subagent-${stoppable.agentId}`).click();
    await ui('mobile-subagent-composer').getByTestId('stop-turn').click();
    await ui('mobile-subagent-panel').getByText('停止状态：stopped', { exact: true }).waitFor();
    assert.deepEqual(stops[0].expectedBackgroundRun, stoppable.backgroundRun);
    await ui('mobile-subagent-back').click();
    await ui('mobile-subagent-back').click();
    assert.equal(await ui('message-input').inputValue(), '父任务中文草稿\n下一行');
    assert.ok(fixture.observations.some(row => row.kind === 'worker-request' && row.tag === 'primary' && row.commandOne && row.commandTwo));
    assert.equal(questionResponses.length, 1);
    assert.ok(resolvedQuestions.some(row => row.requestId === foregroundRequest.requestId && row.questionId === foregroundRequest.questionId));
    return { platform: 'Mobile Web Chromium', nativeDevice: false, originalIdRecovery: true, interactionInboxRoute: true,
      parentQuestionAnswered: true, childRequestsRedirected: 2, explicitSteers: steers.length,
      humanQuestionsAnswered: questionResponses.length, pagedPublicOutput: true, publicTranscriptPages: pages.length, stopRunCas: true, parentChineseDraft: true };
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts('mobile-subagent-failure.png') }).catch(() => {});
    await context.writeArtifactJson('mobile-subagent-failure.json', {
      location: new URL(page.url()).pathname,
      visibleTestIds: await page.locator('[data-testid]:visible').evaluateAll(elements => elements.map(node => node.getAttribute('data-testid')).slice(-100)),
      fixture: fixture.observations,
      questionLocators: questionRequests,
      resolvedQuestions,
      interactionStatusReads,
      turnCompletions,
      parentThreadId: thread ?? null,
      threadStartConnectionId,
      listedAgents: agents.map(row => ({ agentId: row.agentId, status: row.status })),
      steers: steers.map(row => ({ agentId: row.agentId, clientMessageId: row.clientMessageId })), stops, queries,
    });
    throw error;
  } finally { await page.close(); }
});
