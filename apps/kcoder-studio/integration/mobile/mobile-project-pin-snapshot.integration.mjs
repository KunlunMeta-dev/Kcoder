import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { cp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runIntegration, repoRoot, retainedArtifactRunRoot } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { startGateway } from '../../e2e/harness/gateway.mjs';
import { startChromium } from '../../e2e/harness/chromium.mjs';
import { exportMobileWeb } from '../../e2e/harness/mobile-web-export.mjs';
import { captureMobileExportSourceSnapshot } from '../../e2e/harness/mobile-export-source-snapshot.mjs';
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from '../../mobile/scripts/gateway-mobile-web-manifest.mjs';

process.umask(0o077);
await runIntegration(import.meta.url, {
  testId: 'mobile-project-pin-snapshot', tier: 'full-integration', retainSuccessEvidence: true,
  modelPolicy: 'Real exported Mobile Web, authenticated owned Gateway, explicit synthetic workspace/pin RPC fixture; no model or real app-server pin persistence claim',
}, async run => {
  const workspace = await materializeWorkspace(run, 'minimal', { instanceId: 'pin-snapshot' });
  const frozen = run.pathInState('frozen-source');
  const source = await captureMobileExportSourceSnapshot({ snapshotRoot: frozen, layout: 'preflight-source-root', freezeFiles: true,
    sourceRoots: [
      { name: 'mobile', path: resolve(repoRoot, 'apps/kcoder-studio/mobile'), destination: 'apps/kcoder-studio/mobile' },
      { name: 'studio-shared', path: resolve(repoRoot, 'apps/kcoder-studio/shared'), destination: 'apps/kcoder-studio/shared' },
    ] });
  await run.writeArtifactJson('frozen-source.json', source);
  let mobile;
  const reuseId = process.env.KCODER_SIDEBAR_SNAPSHOT_REUSE_RUN_ID;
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
    mobile = await exportMobileWeb(run, { label: 'pin-snapshot-export', deployMount: true,
      mobileRoot: resolve(frozen, 'apps/kcoder-studio/mobile'), dependencyRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile/node_modules'),
      onProgress: progress => { if (progress.state !== 'progress') console.log(`${progress.phase}: ${progress.state}`); } });
  }
  await cp(mobile.path, run.pathInArtifacts('verified-mobile-web'), { recursive: true });
  await run.writeArtifactJson('mobile-export.json', mobile);
  await writeGatewayMobileWebManifest(mobile.path, await buildGatewayMobileWebManifest(mobile.path, { expectedFiles: mobile.bundleFiles }));
  const directory = run.pathInState('gateway-data');
  const gateway = await startGateway(run, { auth: true, workspace: workspace.path, startTimeoutMs: 180000,
    env: { KCODER_STUDIO_MOCK: '1', KCODER_STUDIO_DATA_DIR: directory, KCODER_STUDIO_MOBILE_WEB_ROOT: mobile.path } });
  const browser = await startChromium(run, { label: 'project-pin-snapshot', noSandbox: true });
  const cases = [];
  for (const variant of [{ width: 390, language: 'zh-CN', theme: 'light' }, { width: 320, language: 'en', theme: 'dark' }]) {
    const fixture = { online: true, pinned: true, catalogReads: 0 };
    const page = await browser.newPage({ viewport: { width: variant.width, height: 844 }, hasTouch: true });
    await page.addInitScript(value => {
      const key = 'kcoder-studio:mobile-app-preferences:v1';
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ ...value, interfaceVersion: 'v3' }));
    }, variant);
    await page.routeWebSocket('**/rpc*', socket => {
      const upstream = socket.connectToServer(), methods = new Map();
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw));
        if (frame.id !== undefined) methods.set(String(frame.id), frame.method);
        if (frame.method === 'runtime.workspaces.list') {
          fixture.catalogReads++;
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...(fixture.online
            ? { result: { items: [], rootProjectPinned: fixture.pinned } }
            : { error: { code: -32000, message: 'Owned offline workspace fixture' } }) }));
        } else upstream.send(raw);
      });
      upstream.onMessage(raw => {
        const frame = JSON.parse(String(raw));
        if (frame.id !== undefined && methods.get(String(frame.id)) === 'initialize' && frame.result) {
          frame.result.capabilities ??= {};
          frame.result.capabilities.experimental = { ...frame.result.capabilities.experimental, sidebarRootPinning: true };
        }
        socket.send(JSON.stringify(frame));
      });
    });
    try {
      await page.goto(`${gateway.baseUrl}/mobile/`);
      await page.getByTestId('welcome-direct-connection').click();
      await page.getByTestId('gateway-endpoint').fill(gateway.baseUrl);
      await page.getByTestId('gateway-token').fill(gateway.authToken);
      await page.getByTestId('gateway-connect').click();
      const pinned = page.getByTestId('v3-pinned-conversation-local-0');
      await pinned.waitFor({ timeout: 45000 });
      await page.waitForFunction(() => Object.keys(localStorage).some(key => key.includes('mobile-workspace-sidebar:v1:')));
      const reads = fixture.catalogReads;
      fixture.online = false;
      await page.reload();
      await pinned.waitFor({ timeout: 45000 });
      await page.getByTestId('home-projects-unsynced').waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="v3-project-pin-local-0"]')?.getAttribute('aria-disabled') === 'true');
      await page.screenshot({ path: run.pathInArtifacts(`pin-snapshot-${variant.width}-${variant.theme}.png`) });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      assert.ok(fixture.catalogReads > reads, 'the reloaded page tries to synchronize instead of treating cache as authority');
      // An owned cache-missing control, not an old installer or hand-built page.
      const saved = await page.evaluate(() => {
        const rows = Object.keys(localStorage).filter(key => key.includes('mobile-workspace-sidebar:v1:'))
          .map(key => [key, localStorage.getItem(key)]);
        for (const [key] of rows) localStorage.removeItem(key);
        return rows;
      });
      await page.reload();
      await page.getByTestId('v3-project-folder-local-0').waitFor({ timeout: 45000 });
      await page.screenshot({ path: run.pathInArtifacts(`pin-snapshot-before-${variant.width}-${variant.theme}.png`) });
      await page.evaluate(rows => { for (const [key, value] of rows) localStorage.setItem(key, value); }, saved);
      fixture.online = true; fixture.pinned = false;
      await page.reload();
      await page.getByTestId('v3-project-folder-local-0').waitFor({ timeout: 45000 });
      await pinned.waitFor({ state: 'hidden' });
      await page.getByTestId('home-projects-unsynced').waitFor({ state: 'hidden' });
      await page.reload();
      await page.getByTestId('v3-project-folder-local-0').waitFor({ timeout: 45000 });
      assert.equal(await pinned.count(), 0, 'the refreshed snapshot preserves the authoritative unpin');
      cases.push(variant);
    } catch (error) {
      await page.screenshot({ path: run.pathInArtifacts(`failure-${variant.width}.png`) }).catch(() => {});
      throw error;
    } finally { await page.close(); }
  }
  return { cases, scope: 'real Mobile Web persistence and recovery with controlled catalog RPC outcomes' };
});
