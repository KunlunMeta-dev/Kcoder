import assert from 'node:assert/strict';
import { access, readFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs';
import { gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { exportMobileWeb } from '../../harness/mobile-web-export.mjs';
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from '../../../mobile/scripts/gateway-mobile-web-manifest.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

// Fixed model frames only validate the Mobile continuation protocol/UI and
// actual tool side effects, never the quality or tool choice of a real model.
await runE2E(import.meta.url, { testId: 'mobile-continues-failures-without-repeating-tools', tier: 'full-integration',
  modelPolicy: 'model-independent real Mobile Web, Gateway, persisted attempts and Bash counter' }, async context => {
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  await access(binary);
  let exportPhase;
  const prebuilt = process.env.KCODER_E2E_MOBILE_WEB_ROOT;
  const mobileWeb = prebuilt ? { path: resolve(prebuilt) } : await exportMobileWeb(context, { deployMount: true, timeoutMs: 600_000,
    mobileRoot: process.env.KCODER_E2E_MOBILE_SOURCE_ROOT || undefined,
    dependencyRoot: process.env.KCODER_E2E_MOBILE_DEPENDENCY_ROOT || undefined,
    onProgress: value => {
      if (value.phase === exportPhase) return;
      exportPhase = value.phase;
      process.stdout.write(`${JSON.stringify({ phase: value.phase })}\n`);
    } });
  const manifest = await buildGatewayMobileWebManifest(mobileWeb.path, { expectedFiles: mobileWeb.bundleFiles });
  if (prebuilt) {
    assert.deepEqual(JSON.parse(await readFile(resolve(mobileWeb.path, 'kcoder-mobile-web.json'), 'utf8')), manifest,
      'an explicitly supplied Mobile bundle must match its complete resource manifest');
    await context.writeArtifactJson('mobile-web-input.json', { path: mobileWeb.path, manifest });
  } else await writeGatewayMobileWebManifest(mobileWeb.path, manifest);
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const prompt = 'MOBILE_CONTINUE_ONCE';
  const modelOptions = {
    sessionApprovalPrompt: prompt, sessionApprovalCount: 1, sessionApprovalCommand: 'printf x >> mobile-once.txt',
    sessionApprovalFinalText: 'MOBILE_CONTINUATION_DONE', httpErrorPrompt: prompt,
    httpErrorAfterToolResults: 1, httpErrorMatchLimit: 2, httpErrorStatus: 503,
  };
  const model = await startApprovalModelFixture(context, modelOptions);
  const settings = { active_provider: 'fixture', permission_mode: 'yolo', max_retries: 0,
    providers: { fixture: { api_format: 'openai_chat_completions', endpoint: model.baseUrl,
      authentication: { mode: 'none' }, default_model: 'fixture', no_proxy: true,
      context_window_tokens: 128000, max_output_tokens: 1024, output_headroom_tokens: 1024,
      models: { fixture: { context_window_tokens: 128000, max_output_tokens: 1024, output_headroom_tokens: 1024, extra_body: { temperature: 0.2 } } } } } };
  await context.writeStateJson('profile/settings.json', settings);
  const gateway = await startGateway(context, { workspace, kcoderBin: binary,
    env: { KCODER_CONFIG_DIR: context.pathInState('profile'), KCODER_STUDIO_MOBILE_WEB_ROOT: mobileWeb.path } });
  const token = await waitForGatewayRpcToken(context, gateway);
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', token), { timeoutMs: 30_000 });
  context.addCleanup('close Mobile fixture seed', () => rpc.close()); await initializeRpc(rpc, 'mobile-continuation-seed', { studioWorkModesV1: true, inlineWidgetsV1: true });
  const { thread } = await rpc.request('thread/start', { studioWorkMode: 'kcoder' });
  const { turn } = await rpc.request('turn/start', { threadId: thread.id, clientPresentation: { version: 1, studioWorkMode: 'kcoder', inlineWidgets: true }, input: [{ type: 'text', text: prompt }] });
  await rpc.waitFor(message => message.method === 'turn/completed' && message.params?.turnId === turn.id && message.params.turn.status === 'failed', 30000, 'seed failure after committed tool');
  await rpc.request('thread/metadata/update', { threadId: thread.id, title: 'Mobile continuation fixture' });
  assert.equal(await readFile(resolve(workspace, 'mobile-once.txt'), 'utf8'), 'x'); rpc.close();
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => localStorage.setItem('kcoder-studio:mobile-app-preferences:v1', JSON.stringify({
    interfaceVersion: 'classic', language: 'zh-CN', theme: 'light',
  })));
  const starts = [];
  page.on('websocket', socket => socket.on('framesent', frame => {
    try { const message = JSON.parse(String(frame.payload)); if (message.method === 'turn/start') starts.push(message.params); } catch {}
  }));
  const selectFixtureModel = async () => {
    await page.getByTestId('conversation-model-selector').click();
    const option = page.getByTestId('conversation-model-list').getByRole('radio').filter({ hasText: 'fixture' });
    await option.waitFor({ state: 'visible', timeout: 30000 });
    assert.equal(await option.count(), 1, 'select the named fixture model, never an arbitrary catalog entry');
    await option.click();
  };
  try {
    await page.goto(`${gateway.baseUrl}/mobile/`);
    await page.getByTestId('welcome-direct-connection').click();
    await page.getByTestId('gateway-endpoint').fill(gateway.baseUrl);
    await page.getByTestId('gateway-connect').click();
    await page.getByTestId('new-workspace').waitFor({ timeout: 30000 });
    await page.getByTestId('sessions').click();
    await page.getByTestId('session-search').fill('Mobile continuation fixture');
    await page.getByTestId(`session-${thread.id}`).click();
    await page.getByTestId('failure-summary').first().getByText('模型服务暂不可用，请稍后重试。', { exact: true }).waitFor();
    await page.getByTestId('failure-technical-details').first().click();
    await page.getByTestId('failure-recovery-facts').first().getByText('失败阶段：模型请求', { exact: true }).waitFor();
    await page.getByTestId('message-attempt-failure').first().getByText('HTTP 503', { exact: true }).waitFor();
    await page.getByTestId('failure-technical-details').first().click();
    await page.getByTestId('message-continue-failure').click();
    await waitFor(async () => await page.getByTestId('message-attempt-failure').count() === 2, 30000, 'second failed attempt rendered');
    assert.equal(model.requests.at(-1).temperature, 0.2);
    settings.providers.fixture.models.fixture.extra_body.temperature = 0.7;
    const nextSettings = await context.writeStateJson('profile/next-settings.json', settings);
    await rename(nextSettings, context.pathInState('profile/settings.json'));
    await selectFixtureModel();
    await page.getByTestId('message-continue-selected-model').click();
    await page.getByText('MOBILE_CONTINUATION_DONE', { exact: true }).waitFor({ timeout: 30000 });
    assert.equal(starts.length, 2, 'both continuations must originate in Mobile UI');
    assert.ok(starts.every(value => value.retryFromTurnId === turn.id && value.input.length === 0 && value.retryOperationId));
    assert.notEqual(starts[0].retryFromAttemptId, starts[1].retryFromAttemptId);
    assert.equal(model.requests.length, 4);
    assert.equal(model.requests.at(-1).temperature, 0.7);
    assert.equal(starts[1].retryModelConfiguration, 'current');
    assert.equal(await readFile(resolve(workspace, 'mobile-once.txt'), 'utf8'), 'x');
    assert.equal(await page.getByTestId('message-user').count(), 1);
    assert.equal(await page.getByTestId('message-attempt-failure').count(), 2);
    await page.reload();
    await page.getByText('MOBILE_CONTINUATION_DONE', { exact: true }).waitFor({ timeout: 30000 });
    await waitFor(async () => await page.getByTestId('message-attempt-failure').count() === 2,
      30000, 'authoritative failed attempts restored after reload');
    assert.equal(await page.getByTestId('message-attempt-failure').count(), 2);
    assert.equal(await page.getByTestId('message-user').count(), 1);
    assert.equal(model.requests.length, 4);
    await page.screenshot({ path: context.pathInArtifacts('mobile-continuation.png') });
    const profileId = new URL(page.url()).pathname.match(/\/h\/([^/]+)\//)?.[1];
    assert.ok(profileId, 'the owned Mobile task has a profile locator');
    modelOptions.httpErrorPrompt = 'MOBILE_DESKTOP_CAPABILITY';
    modelOptions.httpErrorAfterToolResults = 0;
    modelOptions.textOnly = true;
    modelOptions.textOnlyResponse = 'MOBILE_KWORKER_CONTINUED';
    modelOptions.httpErrorMatchLimit = 3;
    const desktop = await openRpc(gatewayRpcUrl(gateway, 'local', token), { timeoutMs: 30_000 });
    context.addCleanup('close desktop-capability fixture seed', () => desktop.close());
    await initializeRpc(desktop, 'desktop-capability-fixture', { studioWorkModesV1: true, inlineWidgetsV1: true });
    const presentation = { version: 1, studioWorkMode: 'kworker', inlineWidgets: true };
    const preview = await desktop.request('tools/catalog', { clientPresentation: presentation });
    assert.ok(preview.tools.some(tool => tool.name === 'tool_search'), 'unbound KWorker previews retain their selected mode');
    const desktopThread = await desktop.request('thread/start', { studioWorkMode: 'kworker' });
    const names = result => result.tools.map(tool => tool.name).sort();
    const richCatalog = await desktop.request('tools/catalog', { threadId: desktopThread.thread.id, clientPresentation: presentation });
    const textCatalog = await desktop.request('tools/catalog', { threadId: desktopThread.thread.id });
    assert.deepEqual(names(textCatalog), names(richCatalog), 'a bound task keeps its tool selection without a rendering declaration');
    await assert.rejects(desktop.request('tools/catalog', { threadId: desktopThread.thread.id,
      clientPresentation: { ...presentation, studioWorkMode: 'kcoder' } }), /(?:must match the thread creation mode|does not match this conversation)/);
    const desktopTurn = await desktop.request('turn/start', { threadId: desktopThread.thread.id,
      clientPresentation: { version: 1, studioWorkMode: 'kworker', inlineWidgets: true },
      input: [{ type: 'text', text: 'MOBILE_DESKTOP_CAPABILITY' }] });
    await desktop.waitFor(message => message.method === 'turn/completed' && message.params?.threadId === desktopThread.thread.id &&
      message.params?.turnId === desktopTurn.turn.id && message.params.turn.status === 'failed', 30000, 'desktop-only failure');
    await desktop.request('thread/metadata/update', { threadId: desktopThread.thread.id, title: 'Desktop capability failure' });
    desktop.close();
    await page.goto(`${gateway.baseUrl}/mobile/sessions?profileId=${encodeURIComponent(profileId)}`);
    await page.getByTestId('session-search').fill('Desktop capability failure');
    await page.getByTestId(`session-${desktopThread.thread.id}`).click();
    await page.getByTestId('message-continue-failure').click();
    await page.getByText('MOBILE_KWORKER_CONTINUED', { exact: true }).waitFor({ timeout: 30000 });
    assert.equal(await page.getByTestId('runtime-error-banner').count(), 0);
    assert.equal(starts.length, 3, 'Mobile continues the original KWorker attempt');
    assert.equal(starts[2].input.length, 0, 'cross-client continuation never resends input');
    assert.equal(starts[2].clientPresentation, undefined, 'Mobile does not impersonate a desktop renderer');
    assert.equal(model.requests.length, 6);
    const toolNames = model.requests.at(-1).tools.map(tool => tool.function.name);
    assert.ok(toolNames.includes('tool_search'), 'the original KWorker execution policy survives a text-only client');
    assert.ok(toolNames.includes('show_widget'), 'managed artifacts remain available with a text fallback');
    assert.equal(await readFile(resolve(workspace, 'mobile-once.txt'), 'utf8'), 'x');
    await page.screenshot({ path: context.pathInArtifacts('mobile-cross-client-continuation.png') });
    modelOptions.httpErrorPrompt = 'MOBILE_OLD_CAPABILITY';
    modelOptions.httpErrorAfterToolResults = 0;
    modelOptions.httpErrorMatchLimit = 4;
    const seed = await openRpc(gatewayRpcUrl(gateway, 'local', token), { timeoutMs: 30_000 });
    context.addCleanup('close old-capability fixture seed', () => seed.close());
    await initializeRpc(seed, 'old-capability-fixture');
    const old = await seed.request('thread/start');
    const rejected = await seed.request('turn/start', { threadId: old.thread.id, input: [{ type: 'text', text: 'MOBILE_OLD_CAPABILITY' }] });
    await seed.waitFor(message => message.method === 'turn/completed' && message.params?.turnId === rejected.turn.id && message.params?.threadId === old.thread.id, 30000, 'legacy target failure');
    await seed.request('thread/metadata/update', { threadId: old.thread.id, title: 'Mobile old capability' });
    seed.close();
    await page.routeWebSocket('**/rpc*', socket => {
      const upstream = socket.connectToServer();
      upstream.onMessage(raw => {
        try {
          const message = JSON.parse(String(raw));
          const capabilities = message.result?.capabilities?.experimental;
          if (capabilities) {
            capabilities.failedTurnContinuationV1 = false;
            capabilities.turnAttemptRetryV1 = false;
            socket.send(JSON.stringify(message)); return;
          }
        } catch {}
        socket.send(raw);
      });
    });
    await page.goto(`${gateway.baseUrl}/mobile/sessions?profileId=${encodeURIComponent(profileId)}`);
    await page.getByTestId('session-search').fill('Mobile old capability');
    await page.getByTestId(`session-${old.thread.id}`).click();
    await page.getByTestId('continuation-unavailable').waitFor();
    assert.match(await page.getByTestId('continuation-unavailable').innerText(), /升级/);
    assert.equal(await page.getByTestId('message-continue-failure').isDisabled(), true);
    assert.equal(starts.length, 3, 'old capability must never cause Mobile to resend the prompt');
    assert.equal(model.requests.length, 7);
    await page.screenshot({ path: context.pathInArtifacts('mobile-old-capability.png') });

    return { mobileInitiatedContinuations: 3, failuresRetained: 2, providerRequests: 7, crossClientContinuationPreservesKworkerTools: true,
      workspacePreviewPreservesMode: true, boundCatalogIndependentOfRenderer: true, forgedModeRejected: true,
      oldCapabilityBlockedWithoutMutation: true, toolExecutions: 1, userMessages: 1, reloadPreservedHistory: true };
  } catch (error) {
    await context.writeArtifactJson('failure-state.json', { error: String(error), body: (await page.locator('body').innerText()).slice(0, 10000), starts, providerRequests: model.requests.length });
    await page.screenshot({ path: context.pathInArtifacts('failure.png') }).catch(() => {}); throw error;
  } finally { await page.close(); }
});
