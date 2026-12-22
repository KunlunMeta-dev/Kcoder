import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { startMobileDevelopmentServer } from '../../harness/mobile-development-server.mjs';
import { captureMobileExportSourceSnapshot } from '../../harness/mobile-export-source-snapshot.mjs';
import { materializeOwnedDependencies } from '../../harness/owned-dependencies.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await runE2E(import.meta.url, {
  testId: 'mobile-mounted-development', tier: 'full-integration', retainSuccessLogs: true,
  modelPolicy: 'Real Metro and Gateway mounted Mobile Web asset, navigation and development WebSocket acceptance; no model calls',
}, async run => {
  const snapshotRoot = run.pathInState('source');
  const snapshot = await captureMobileExportSourceSnapshot({ snapshotRoot, layout: 'preflight-source-root', sourceRoots: [
    { name: 'mobile', path: resolve(repoRoot, 'apps/kcoder-studio/mobile'), destination: 'apps/kcoder-studio/mobile' },
    { name: 'studio-shared', path: resolve(repoRoot, 'apps/kcoder-studio/shared'), destination: 'apps/kcoder-studio/shared' },
  ] });
  await run.writeArtifactJson('source-snapshot.json', snapshot);
  const mobileRoot = resolve(snapshotRoot, 'apps/kcoder-studio/mobile');
  await materializeOwnedDependencies(run, { sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile/node_modules'), destination: resolve(mobileRoot, 'node_modules') });
  const metro = await startMobileDevelopmentServer(run, { mobileRoot, mountBasePath: '/mobile' });
  const workspace = await materializeWorkspace(run, 'minimal');
  const gateway = await startGateway(run, { auth: true, workspace: workspace.path, env: {
    KCODER_STUDIO_RENDERER_MODE: 'vite', KCODER_STUDIO_MOBILE_DEV_PORT: String(metro.port),
  } });
  const chromium = await startChromium(run, { startTimeoutMs: 60_000 });
  const page = await chromium.browser.contexts()[0].newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  const assets = [], pageErrors = [];
  let publicUpgrades = [], adminUpgrades = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/mobile/assets/')) assets.push({ path: decodeURIComponent(url.pathname + url.search), status: response.status() });
  });
  try {
    await page.goto(`${gateway.baseUrl}/mobile/`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    await page.getByTestId('welcome-paste-pairing-link').waitFor({ timeout: 90_000 });
    await page.evaluate(() => document.fonts.ready);
    await waitFor(() => assets.some(item => /\.(?:otf|ttf|woff2?)(?:&|$)/.test(item.path)), 30_000, 'mounted font request');
    assert.deepEqual(assets.filter(item => item.status >= 400), [], 'public development fonts and images must load');
    for (let index = 0; index < 6; index += 1) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByTestId('welcome-paste-pairing-link').waitFor();
    }
    const profileRoute = '/mobile/h/https---49.234.36.54-8451-demo-1';
    const profileResponse = await page.goto(`${gateway.baseUrl}${profileRoute}`, { waitUntil: 'domcontentloaded' });
    assert.equal(profileResponse.status(), 200);
    await page.getByTestId('missing-profile-pair-gateway').waitFor();
    const probeUpgrades = () => page.evaluate(async base => {
      const results = [];
      for (const path of ['/mobile/message', '/mobile/hot']) {
        results.push(await new Promise(resolve => {
          const socket = new WebSocket(base.replace(/^http/, 'ws') + path);
          const timeout = setTimeout(() => { socket.close(); resolve({ path, opened: false }); }, 10_000);
          socket.onopen = () => { clearTimeout(timeout); socket.close(); resolve({ path, opened: true }); };
          socket.onerror = () => { clearTimeout(timeout); socket.close(); resolve({ path, opened: false }); };
        }));
      }
      return results;
    }, gateway.baseUrl);
    publicUpgrades = await probeUpgrades();
    assert.ok(publicUpgrades.every(item => !item.opened), 'anonymous Mobile cannot obtain developer control sockets');
    const login = await page.request.post(`${gateway.baseUrl}/login`, { form: { token: gateway.authToken }, maxRedirects: 0 });
    assert.equal(login.status(), 303);
    adminUpgrades = await probeUpgrades();
    assert.ok(adminUpgrades.every(item => item.opened), 'authenticated administrator Metro sockets must accept the upgrade');
    await page.goto(`${gateway.baseUrl}/mobile/settings/connection`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('mobile-not-found-screen').waitFor({ timeout: 30_000 });
    assert.deepEqual(pageErrors, []);
    await page.screenshot({ path: run.pathInArtifacts('mounted-not-found.png') });
    await run.writeArtifactJson('mounted-development.json', { assets, publicUpgrades, adminUpgrades, profileRoute, reloads: 6, pageErrors, modelRequests: 0 });
  } catch (error) {
    await page.screenshot({ path: run.pathInArtifacts('failure.png') }).catch(() => {});
    await run.writeArtifactJson('failure-state.json', { assets, publicUpgrades, adminUpgrades, pageErrors, body: await page.locator('body').innerText() });
    throw error;
  }
});
