import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { cp } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ChannelStore } from '../../../kcoder-channel-host/src/channels/store.mjs';
import { runIntegration, repoRoot, retainedArtifactRunRoot } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { startGateway } from '../../e2e/harness/gateway.mjs';
import { startChromium } from '../../e2e/harness/chromium.mjs';
import { exportMobileWeb } from '../../e2e/harness/mobile-web-export.mjs';
import { captureMobileExportSourceSnapshot } from '../../e2e/harness/mobile-export-source-snapshot.mjs';
import { materializeOwnedDependencies } from '../../e2e/harness/owned-dependencies.mjs';
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from '../../mobile/scripts/gateway-mobile-web-manifest.mjs';

process.umask(0o077);

await runIntegration(import.meta.url, {
  testId: 'mobile-channel-binding-indicators', tier: 'full-integration', retainSuccessEvidence: true,
  modelPolicy: 'Real exported Mobile Web and authenticated owned Gateway, synthetic Gateway thread metadata and isolated channel store; no model, external platform connection or native-device claim',
}, async run => {
  const workspace = await materializeWorkspace(run, 'minimal', { instanceId: 'channel-indicators' });
  const frozen = run.pathInState('frozen-source');
  const source = await captureMobileExportSourceSnapshot({ snapshotRoot: frozen, layout: 'preflight-source-root', freezeFiles: true,
    sourceRoots: [
      { name: 'mobile', path: resolve(repoRoot, 'apps/kcoder-studio/mobile'), destination: 'apps/kcoder-studio/mobile' },
      { name: 'studio-shared', path: resolve(repoRoot, 'apps/kcoder-studio/shared'), destination: 'apps/kcoder-studio/shared' },
    ] });
  await run.writeArtifactJson('frozen-source.json', source);
  let mobile;
  const reuseId = process.env.KCODER_CHANNEL_ICONS_REUSE_RUN_ID;
  if (reuseId) {
    const previous = resolve(retainedArtifactRunRoot(fileURLToPath(import.meta.url), reuseId), 'artifacts');
    const priorSource = JSON.parse(await readFile(resolve(previous, 'frozen-source.json'), 'utf8'));
    assert.equal(source.sourceTreeSha256, priorSource.sourceTreeSha256, 'reuse requires the same frozen Mobile/shared source');
    const receipt = JSON.parse(await readFile(resolve(previous, 'mobile-export.json'), 'utf8'));
    await buildGatewayMobileWebManifest(resolve(previous, 'verified-mobile-web'), { expectedFiles: receipt.bundleFiles });
    const path = run.pathInState('mobile-web-export');
    await cp(resolve(previous, 'verified-mobile-web'), path, { recursive: true });
    mobile = { ...receipt, path };
    await run.writeArtifactJson('reused-export.json', { reuseId, sourceTreeSha256: source.sourceTreeSha256 });
  } else {
    const dependencies = await materializeOwnedDependencies(run, {
      sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile/node_modules'),
      destination: run.pathInState('dependencies'), label: 'channel-icons-dependencies',
    });
    mobile = await exportMobileWeb(run, { label: 'channel-icons-export', deployMount: true,
      mobileRoot: resolve(frozen, 'apps/kcoder-studio/mobile'), dependencyRoot: dependencies.root,
      onProgress: progress => { if (progress.state !== 'progress') console.log(`${progress.phase}: ${progress.state}`); } });
  }
  await cp(mobile.path, run.pathInArtifacts('verified-mobile-web'), { recursive: true });
  await run.writeArtifactJson('mobile-export.json', mobile);
  await writeGatewayMobileWebManifest(mobile.path, await buildGatewayMobileWebManifest(mobile.path, { expectedFiles: mobile.bundleFiles }));
  const directory = run.pathInState('gateway-data');
  const gateway = await startGateway(run, { auth: true, workspace: workspace.path, startTimeoutMs: 180000,
    env: { KCODER_STUDIO_MOCK: '1', KCODER_STUDIO_DATA_DIR: directory, KCODER_STUDIO_MOBILE_WEB_ROOT: mobile.path } });
  const store = new ChannelStore(resolve(directory, 'channels'), { settingsDirectory: directory });
  run.addCleanup('channel-icon-fixture-store', () => store.close());
  store.saveConnection({ id: 'fixture-qq', platform: 'qq', label: 'QQ fixture', configuration: { appId: 'fixture-app' } });
  const chat = store.observeChat('fixture-qq', { platform: 'qq', eventId: 'fixture-event', conversationId: 'chat', senderId: 'fixture-user', text: '' });
  store.bind(chat.id, { serverId: 'local', workspacePath: workspace.path, threadId: 'mock-active-session' }, 0);
  assert.equal((await fetch(`${gateway.baseUrl}/api/mobile/channel-bindings`)).status, 401);
  const browser = await startChromium(run, { label: 'mobile-channel-icons', noSandbox: true });
  const cases = [];
  for (const variant of [
    { width: 390, language: 'zh-CN', theme: 'light' },
    { width: 320, language: 'en', theme: 'dark' },
  ]) {
    const page = await browser.newPage({ viewport: { width: variant.width, height: 844 }, hasTouch: true });
    await page.addInitScript(value => {
      if (!localStorage.getItem('kcoder-studio:mobile-app-preferences:v1'))
        localStorage.setItem('kcoder-studio:mobile-app-preferences:v1', JSON.stringify({ ...value, interfaceVersion: 'v3' }));
    }, variant);
    await page.goto(`${gateway.baseUrl}/mobile/`);
    await page.getByTestId('welcome-direct-connection').click();
    await page.getByTestId('gateway-endpoint').fill(gateway.baseUrl);
    await page.getByTestId('gateway-token').fill(gateway.authToken);
    const paired = page.waitForResponse(response => response.url().endsWith('/api/mobile/session') && response.request().method() === 'POST');
    await page.getByTestId('gateway-connect').click();
    const session = await (await paired).json();
    run.registerSecret(session.accessToken); run.registerSecret(session.rpcToken);
    const headers = { authorization: `Bearer ${session.accessToken}` };
    const projection = await fetch(`${gateway.baseUrl}/api/mobile/channel-bindings`, { headers });
    assert.equal(projection.status, 200);
    assert.deepEqual((await projection.json()).bindings, [{ serverId: 'local', workspacePath: workspace.path,
      threadId: 'mock-active-session', platform: 'qq', connectionLabel: 'QQ fixture' }]);
    assert.equal((await fetch(`${gateway.baseUrl}/api/channels`, { headers })).status, 403, 'Mobile remains unable to read channel management');
    assert.equal((await fetch(`${gateway.baseUrl}/api/mobile/channel-bindings`, { headers, method: 'POST' })).status, 405);
    await page.getByTestId('home-interface-v3').waitFor({ timeout: 45000 });
    await page.getByTestId('v3-project-folder-local-0').waitFor({ timeout: 45000 });
    await page.getByTestId('v3-project-toggle-local-0').click();
    const icon = page.getByTestId('task-channel-local-mock-active-session');
    const row = page.getByTestId('thread-mock-active-session');
    try {
      await row.waitFor({ state: 'visible', timeout: 45000 });
      await icon.waitFor({ state: 'visible', timeout: 45000 });
    } catch (error) {
      await page.screenshot({ path: run.pathInArtifacts(`failed-home-${variant.width}.png`) });
      await run.writeArtifactJson(`failed-home-${variant.width}.json`, { text: await page.locator('body').innerText() });
      throw error;
    }
    const before = run.pathInArtifacts(`channel-icon-${variant.width}-${variant.theme}.png`);
    await page.screenshot({ path: before });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.ok((await icon.getAttribute('aria-label')).includes('QQ fixture'));
    const image = icon.locator('img');
    assert.ok(await image.evaluate(node => node.complete && node.naturalWidth > 0), 'the platform SVG actually loads');
    // Record a reliable old presentation in the same DOM/data/viewport for visual comparison.
    await icon.evaluate(node => { node.style.display = 'none'; });
    await page.screenshot({ path: run.pathInArtifacts(`channel-icon-before-${variant.width}-${variant.theme}.png`) });
    await icon.evaluate(node => { node.style.display = ''; });
    await page.getByTestId('home-search').click();
    await page.getByTestId('session-mock-active-session').waitFor({ timeout: 45000 });
    await page.getByTestId('session-mock-active-session').getByTestId('task-channel-local-mock-active-session').waitFor();
    await page.screenshot({ path: run.pathInArtifacts(`channel-history-${variant.width}-${variant.theme}.png`) });
    await page.getByTestId('session-mock-active-session').click();
    await page.getByTestId('task-header').waitFor({ timeout: 45000 });
    // V3 navigates to its project page; Classic retains the conversation drawer.
    await page.evaluate(() => {
      const key = 'kcoder-studio:mobile-app-preferences:v1';
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), interfaceVersion: 'classic' }));
    });
    await page.reload();
    const openDrawer = page.getByRole('button', { name: variant.language === 'zh-CN' ? '打开任务列表' : 'Open task list', exact: true });
    await openDrawer.click({ timeout: 45000 });
    try {
      await page.getByTestId('drawer-thread-mock-active-session').waitFor({ timeout: 30000 });
    } catch (error) {
      await page.screenshot({ path: run.pathInArtifacts(`failed-drawer-${variant.width}.png`) });
      await run.writeArtifactJson(`failed-drawer-${variant.width}.json`, { text: await page.locator('body').innerText() });
      throw error;
    }
    await page.getByTestId('drawer-thread-mock-active-session').getByTestId('task-channel-local-mock-active-session').waitFor();
    const login = await fetch(`${gateway.baseUrl}/login?${new URLSearchParams({ token: gateway.authToken })}`, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie').split(';', 1)[0];
    run.registerSecret(cookie);
    const unbind = await fetch(`${gateway.baseUrl}/api/channels`, { method: 'POST',
      headers: { cookie, origin: gateway.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'unbind', chatId: chat.id, expectedBindingRevision: store.bindingRevision(chat.id) }) });
    assert.equal(unbind.status, 200);
    await page.getByTestId('drawer-thread-mock-active-session').getByTestId('task-channel-local-mock-active-session').waitFor({ state: 'hidden', timeout: 10000 });
    cases.push(variant);
    await page.close();
    store.bind(chat.id, { serverId: 'local', workspacePath: workspace.path, threadId: 'mock-active-session' }, store.bindingRevision(chat.id));
  }
  return { cases, scope: 'real Mobile Web presentation/authenticated Gateway with mock thread metadata' };
});
