import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { exportMobileWeb } from '../../harness/mobile-web-export.mjs';
import { materializeOwnedDependencies } from '../../harness/owned-dependencies.mjs';
import { archiveMobileWebExport, inspectMobileWebExportSourceIdentity, restoreMobileWebExportArchive } from '../../harness/mobile-web-export-archive.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from '../../../mobile/scripts/gateway-mobile-web-manifest.mjs';

const matrix = [320, 390].flatMap(width => ['zh-CN', 'en'].flatMap(language => ['light', 'dark'].map(theme => ({
  width, language, theme, label: `${width}-${language}-${theme}`,
}))));
const selected = process.argv.find(argument => argument.startsWith('--case='))?.slice(7);
if (selected && !matrix.some(item => item.label === selected)) throw new Error('Unknown Mobile recovery matrix case');

await runE2E(import.meta.url, {
  testId: 'mobile-connection-recovery', tier: 'full-integration', variantId: selected ?? 'matrix',
  modelPolicy: 'real exported Mobile Web and Gateway; connection recovery UI only, no model requests',
  retainSuccessLogs: true,
}, async context => {
  const sourceRoots = [
    { name: 'mobile', sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile'), destination: 'apps/kcoder-studio/mobile' },
    { name: 'studio-shared', sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/shared'), destination: 'apps/kcoder-studio/shared' },
  ];
  let mobile;
  if (process.env.KCODER_E2E_MOBILE_EXPORT_ARCHIVE) {
    const sourceIdentity = await inspectMobileWebExportSourceIdentity({ sourceRoots });
    mobile = await restoreMobileWebExportArchive(context, { sourceIdentity,
      archivePath: process.env.KCODER_E2E_MOBILE_EXPORT_ARCHIVE,
      expectedArchiveSha256: process.env.KCODER_E2E_MOBILE_EXPORT_ARCHIVE_SHA256 });
  } else {
    const dependencies = await materializeOwnedDependencies(context, {
      sourceRoot: resolve(repoRoot, 'apps/kcoder-studio/mobile/node_modules'),
      destination: context.pathInState('dependency-source'),
    });
    const sourceIdentity = await inspectMobileWebExportSourceIdentity({ sourceRoots });
    mobile = await exportMobileWeb(context, { dependencyRoot: dependencies.root, deployMount: true, timeoutMs: 600_000,
      onProgress: ({ phase, state }) => { if (state !== 'progress') console.log(`[mobile-export] ${phase} ${state}`); } });
    await archiveMobileWebExport(context, { exportResult: mobile, sourceIdentity });
  }
  const mobileManifest = await buildGatewayMobileWebManifest(mobile.path, { expectedFiles: mobile.bundleFiles });
  await writeGatewayMobileWebManifest(mobile.path, mobileManifest);
  const workspace = context.pathInState('workspace');
  await mkdir(workspace, { recursive: true });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned recovery target', transport: 'local' }]);
  const gateway = await startGateway(context, {
    auth: true, workspace, serversFile,
    env: { KCODER_STUDIO_MOBILE_WEB_ROOT: mobile.path, KCODER_STUDIO_WEB_ROOT: mobile.path },
  });
    const destinationHome = context.pathInState('destination-home');
    await mkdir(destinationHome, { mode: 0o700 });
    const destination = await startGateway(context, {
      label: 'destination-gateway', auth: true, workspace, serversFile,
      env: { KCODER_HOME: destinationHome, KCODER_STUDIO_MOBILE_WEB_ROOT: mobile.path, KCODER_STUDIO_WEB_ROOT: mobile.path },
    });

  const chromium = await startChromium(context, { startTimeoutMs: 60_000 });
  const results = [];
  for (const scenario of matrix.filter(item => !selected || item.label === selected)) {
    const browserContext = await chromium.browser.newContext({ viewport: { width: scenario.width, height: 844 } });
    context.addCleanup(`close context ${scenario.label}`, () => browserContext.close());
    const page = await browserContext.newPage();
    await page.addInitScript(preferences => {
      // Exercise the supported paste fallback without relying on a physical camera.
      Object.defineProperty(globalThis, "BarcodeDetector", { configurable: true, value: undefined });
      const key = "kcoder-studio:mobile-app-preferences:v1";
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(preferences));
    }, { language: scenario.language, theme: scenario.theme, interfaceVersion: "v3" });
  const failures = [];
  page.on('pageerror', error => failures.push(error.name));
  page.on('response', response => {
    if (/\.(?:otf|ttf|woff2?|css)(?:\?|$)/.test(response.url()) && response.status() >= 400)
      failures.push(`asset:${response.status()}`);
  });
  const checks = [];
  const visit = path => page.goto(`${gateway.baseUrl}/mobile/${path}`, { waitUntil: 'domcontentloaded' });
  const pairInput = page.getByTestId('pair-link-input');
  const pairAction = page.getByTestId('pair-link-connect');
  const pairButton = page.getByRole('button', { name: /使用配对链接|Use a pairing link/i, exact: true });
  try {
    await visit('');
    await page.getByTestId('welcome-paste-pairing-link').waitFor({ timeout: 30_000 });
    checks.push('cold-entry');
    await page.getByRole('button', { name: /打开设置|Open settings/ }).click();
    await page.getByTestId('settings-home').waitFor();
    const focusIsolation = await page.evaluate(() => {
      const inactive = [...document.querySelectorAll('[data-testid="screen-focus-boundary"][inert]')];
      return { hiddenCount: inactive.length, allHidden: inactive.every(node => node.closest('[aria-hidden="true"]')), activeHidden: Boolean(document.activeElement?.closest('[inert],[aria-hidden="true"]')) };
    });
    assert.ok(focusIsolation.hiddenCount > 0);
    assert.equal(focusIsolation.allHidden, true);
    assert.equal(focusIsolation.activeHidden, false);
    await page.screenshot({ path: context.pathInArtifacts(`${scenario.label}-settings.png`), animations: 'disabled' });
    await page.getByTestId('settings-detail-back').click();
    await page.getByTestId('welcome-scan-qr').waitFor();
    checks.push('retained-route-inert-and-accessibility-hidden');
    await page.getByTestId('welcome-scan-qr').click();
    await page.getByTestId('pairing-web-paste-link').click();
    await pairInput.waitFor();
    checks.push('web-camera-unavailable-paste-recovery');
    await visit('settings');
    const targetSettings = page.getByTestId('settings-section-models_services');
    assert.match(await targetSettings.getAttribute('aria-label'), /连接后可用|Connect to configure/);
    for (const path of ['new?profileId=removed', 'open-project?profileId=removed']) {
      await visit(path);
      await pairButton.click();
      await pairInput.waitFor();
      assert.equal(await pairAction.getAttribute('aria-disabled'), 'true');
      checks.push(`invalid-profile:${path.split('?')[0]}`);
    }
    for (const section of ['models_services', 'execution_permissions', 'custom_instructions',
      'tool_configuration', 'plugins_skills', 'migration_results', 'usage']) {
      await visit(`settings-section?section=${section}`);
      await page.getByTestId('settings-connect-gateway').click();
      await pairInput.waitFor();
      checks.push(`settings-recovery:${section}`);
    }
    await visit('settings-connections');
    await page.getByTestId('settings-add-gateway').click();
    await pairInput.waitFor();
    assert.equal(await pairInput.evaluate(element => element.tagName), 'INPUT');
    assert.ok(await pairInput.getAttribute('placeholder'));
    checks.push('add-gateway-direct-pairing');
    await visit('settings-diagnostics');
    await pairButton.click();
    await pairInput.waitFor();
    checks.push('diagnostics-recovery');
    await browserContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: gateway.baseUrl });
    await page.evaluate(() => navigator.clipboard.writeText('invalid-pairing-link'));
    await page.getByTestId('pair-link-paste').click();
    await waitFor(async () => await pairInput.inputValue() === 'invalid-pairing-link', 5000, 'explicit paste input');
    checks.push('explicit-clipboard-paste');
    await page.screenshot({ path: context.pathInArtifacts(`${scenario.label}-paste-input.png`), animations: 'disabled' });
    await pairAction.click();
    assert.equal(await pairInput.inputValue(), 'invalid-pairing-link');
    assert.ok(await page.getByTestId('gateway-http-error').count() ||
      /配对链接|pairing link/i.test(await page.locator('body').innerText()));
    checks.push('invalid-pairing-preserves-input');
    await visit('welcome?connectMode=direct');
    await page.getByTestId('gateway-endpoint').waitFor();
    assert.equal(await page.getByTestId('gateway-connect').getAttribute('aria-disabled'), 'true');
    checks.push('manual-missing-credential-disabled');
    let release;
    let sessionRequests = 0;
    const replyReleased = new Promise(resolve => { release = resolve; });
    await page.route('**/api/mobile/session', async route => {
      sessionRequests += 1;
      await replyReleased;
      await route.fulfill({ status: 401, contentType: 'application/json', headers: { 'x-request-id': 'owned-request-401' }, body: '{"error":"Pairing credential rejected"}' });
    });
    let connect;
    try {
      await page.getByTestId('gateway-token').fill('controlled-invalid-token');
      await page.getByTestId('gateway-connect').click();
      await waitFor(() => sessionRequests === 1, 10_000, "held pairing request");
      connect = page.getByTestId('gateway-connect');
      assert.equal(await connect.getAttribute('aria-busy'), 'true');
      assert.equal(await connect.getAttribute('aria-disabled'), 'true');
      assert.match(await connect.innerText(), /连接|Connect/i);
      assert.equal(await connect.getByRole('progressbar').count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      await page.waitForFunction(() => {
        let element = document.querySelector('[data-testid="gateway-token"]');
        if (!element) return false;
        for (; element; element = element.parentElement) if (Number(getComputedStyle(element).opacity) < 0.999) return false;
        return true;
      });
      await page.screenshot({ path: context.pathInArtifacts(`${scenario.label}-connecting.png`), animations: 'disabled' });
    } finally { release(); }
    await page.getByTestId('gateway-http-error').waitFor();
    assert.equal(await connect.getAttribute('aria-busy'), 'false');
    assert.equal(sessionRequests, 1);
    assert.equal(await page.getByTestId('gateway-http-error-status').count(), 0);
    await page.getByTestId('gateway-http-error-details-toggle').click();
    const errorDetails = await page.getByTestId('gateway-http-error-status').innerText();
    assert.match(errorDetails, /401/);
    assert.match(errorDetails, /api\/mobile\/session/);
    assert.match(errorDetails, /owned-request-401/);
    assert.doesNotMatch(errorDetails, /controlled-invalid-token/);
    checks.push('error-request-facts-behind-details');
    await page.unroute('**/api/mobile/session');
    checks.push('pending-connection-visible-and-401-recovery');

    await visit('settings-section?section=quick_phrases');
    await page.getByTestId('quick-phrase-add').click();
    assert.equal(await page.getByTestId('quick-phrase-save').getAttribute('aria-disabled'), 'true');
    await page.getByTestId('quick-phrase-title-input').fill('Recovery QA');
    await page.getByTestId('quick-phrase-content-input').fill('Owned phrase');
    await page.getByTestId('quick-phrase-save').click();
    const removePhrase = page.getByTestId(/^quick-phrase-delete-/);
    await removePhrase.waitFor();
    page.once('dialog', dialog => dialog.dismiss());
    await removePhrase.click();
    assert.equal(await removePhrase.count(), 1);
    page.once('dialog', dialog => dialog.accept());
    await removePhrase.click();
    await removePhrase.waitFor({ state: 'detached' });
    checks.push('delete-phrase-cancel-and-confirm');
    await visit('settings-section?section=conversation_preferences');
    const preview = page.getByTestId('conversation-reading-preview');
    await preview.waitFor();
    await page.getByTestId('conversation-font-scale-row').click();
    await page.getByTestId('conversation-font-scale-choice-large').click();
    await page.getByTestId('conversation-line-spacing-row').click();
    await page.getByTestId('conversation-line-spacing-choice-airy').click();
    await page.getByTestId('conversation-block-spacing-row').click();
    await page.getByTestId('conversation-block-spacing-choice-relaxed').click();
    await page.getByTestId('conversation-letter-spacing-row').click();
    await page.getByTestId('conversation-letter-spacing-choice-relaxed').click();
    for (const value of ['19 px', '39 px', '18 px', '0.6 px']) assert.ok((await page.locator('body').innerText()).includes(value), value);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="conversation-reading-preview"] *')].some(element => element.textContent && getComputedStyle(element).fontSize === '19px' && getComputedStyle(element).lineHeight === '39px'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    await preview.screenshot({ path: context.pathInArtifacts(`${scenario.label}-reading-preview.png`) });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('conversation-font-scale-row').filter({ hasText: '19 px' }).waitFor();
    checks.push('reading-preview-real-style-and-persistence');
    await visit('new');
    await page.getByTestId('welcome-paste-pairing-link').waitFor();
    checks.push('unpaired-parameterless-new-recovers');
    await visit('settings-section?section=storage_cache');
    assert.equal(await page.getByTestId('settings-storage-cache-clear').getAttribute('aria-disabled'), 'true');
    checks.push('unpaired-cache-clear-disabled');
    await page.getByTestId('settings-storage-estimate-checked').waitFor();
    const storageDetails = page.getByTestId('settings-storage-details');
    assert.equal(await storageDetails.getAttribute('aria-expanded'), 'false');
    await storageDetails.click();
    assert.equal(await storageDetails.getAttribute('aria-expanded'), 'true');
    assert.match(await page.locator('body').innerText(), /1 MB = 1,000,000|1 MB 为 1,000,000/);
    await page.getByTestId('settings-storage-refresh').click();
    await page.getByTestId('settings-storage-refresh').filter({ hasText: /刷新|Refresh/ }).waitFor();
    await page.getByTestId('settings-storage-estimate-checked').waitFor();
    checks.push('storage-decimal-units-details-refresh-completion');
    await visit('welcome?connectMode=direct');
    await page.getByTestId('gateway-endpoint').fill(destination.baseUrl);
    await page.getByTestId('gateway-token').fill(destination.authToken);
    await page.getByTestId('gateway-connect').click();
    await page.waitForURL(url => url.origin === destination.baseUrl && /^\/mobile\/h\/[^/]+\/new$/.test(url.pathname));
    await page.getByTestId('new-task-draft').waitFor();
    assert.equal(new URL(page.url()).hash, '');
    const pairedId = decodeURIComponent(new URL(page.url()).pathname.split('/')[3]);
    assert.match(pairedId, /^gateway-[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/);
    assert.ok(!pairedId.includes('127.0.0.1'));
    checks.push('cross-origin-real-gateway-pairing-and-opaque-profile-path');
    await page.goto(`${destination.baseUrl}/mobile/new?profileId=${encodeURIComponent(pairedId)}`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('new-task-draft').waitFor();
    checks.push('legacy-new-query-link-compatible');
    await page.goto(`${destination.baseUrl}/mobile/settings-section?section=storage_cache`, { waitUntil: 'domcontentloaded' });
    const clearCache = page.getByTestId('settings-storage-cache-clear');
    await clearCache.waitFor();
    const preferencesBefore = await page.evaluate(() => localStorage.getItem('kcoder-studio:mobile-app-preferences:v1'));
    page.once('dialog', dialog => dialog.dismiss());
    await clearCache.click();
    assert.equal(await page.getByTestId('settings-storage-cache-status').count(), 0);
    page.once('dialog', dialog => dialog.accept());
    await clearCache.click();
    await page.getByTestId('settings-storage-cache-status').waitFor();
    assert.match(await page.getByTestId('settings-storage-cache-status').innerText(), /已清理|cleared/i);
    assert.equal(await page.evaluate(() => localStorage.getItem('kcoder-studio:mobile-app-preferences:v1')), preferencesBefore);
    checks.push('cache-clear-cancel-confirm-preserves-preferences');
    await visit('settings/connection');
    await page.getByTestId('mobile-not-found-screen').waitFor();
    checks.push('unknown-route-mobile-recovery');
    assert.deepEqual(failures, []);
    await page.screenshot({ path: context.pathInArtifacts(`${scenario.label}-mobile-not-found.png`), animations: 'disabled' });
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts(`${scenario.label}-failure.png`) }).catch(() => {});
    await context.writeArtifactJson(`${scenario.label}-failure-state.json`, { checks, failures, body: await page.locator('body').innerText() });
    throw error;
  }
  results.push({ ...scenario, checks, failures });
    await browserContext.close();
    console.log(`[mobile-recovery] ${scenario.label} passed`);
  }
  await context.writeArtifactJson("connection-recovery.json", { cases: results, modelRequests: 0, transport: "real Gateway HTTP + exported Mobile Web" });
});
