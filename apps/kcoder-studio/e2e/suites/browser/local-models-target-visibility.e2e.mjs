import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { invokeDesktopMenu, startSourceDesktop } from '../../harness/source-desktop.mjs';
import { startSshFixture } from '../../harness/ssh-fixture.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

const liveMarket = process.env.KCODER_E2E_LOCAL_MODEL_MARKET_LIVE === '1';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'local-models-visibility-across-local-ssh-and-browser',
  tier: 'full-integration',
  retainSuccessLogs: liveMarket,
  modelPolicy: 'Real source Electron, browser, and loopback SSH. Opt-in public market metadata; no model downloads or turns',
}, async context => {
  if (process.platform !== 'linux') throw new Error('UNMET_PREREQUISITE: this Electron and SSH suite requires Linux');
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'local-models' });
  const { path: remoteWorkspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'local-models-ssh' });
  for (const profile of ['desktop', 'ssh', 'browser']) {
    await context.writeStateJson(`${profile}-native/settings.json`, { providers: {} });
  }
  const ssh = await startSshFixture(context, { configDirectory: context.pathInState('ssh-native'), strictKnownHost: true });
  const local = { id: 'local', label: 'Local models fixture', transport: 'local', command: binary, workspace };
  const servers = await context.writeStateJson('desktop-servers.json', [
    local,
    { id: 'ssh-fixture', label: 'Local models SSH fixture', transport: 'ssh', host: '127.0.0.1',
      port: ssh.port, user: ssh.user, command: binary, workspace: remoteWorkspace },
  ]);
  const { page, child } = await startSourceDesktop(context, {
    label: 'local-models-visibility', profile: context.pathInState('desktop-native'), servers, workspace,
    kcoderBin: binary, env: { ...ssh.gatewayEnv, KCODER_STUDIO_DISABLE_LOCAL_MODELS: '0' },
  });
  const desktopGateway = new URL(page.url());
  context.registerPort('local-models-desktop-gateway', Number(desktopGateway.port));
  const settingsPath = '/settings/personal/models';
  await page.getByTestId('desktop-sidebar').waitFor({ timeout: 60_000 });
  await page.goto(desktopGateway.origin + settingsPath);
  const targetSelect = page.getByTestId('provider-target');
  await targetSelect.selectOption('local');
  const card = page.getByTestId('provider-local-models');
  const remoteNotice = page.getByTestId('local-models-remote-notice');
  await card.getByTestId('local-models-footer').waitFor({ timeout: 30_000 });
  const hostFacts = await waitFor(() => page.evaluate(async () => {
    const snapshot = await window.kcoderDesktopHost.localModels.snapshot();
    return snapshot.endpoint.port && snapshot.host?.cpu
      ? { proxyPort: snapshot.endpoint.port, processors: snapshot.host.cpu.logicalProcessors }
      : null;
  }), 15_000, 'local models loopback and CPU facts', 100, context.abortSignal);
  context.registerPort('local-models-proxy', hostFacts.proxyPort);
  assert.ok(hostFacts.processors > 0);
  await card.getByTestId('local-models-cpu-threads')
    .filter({ hasText: new RegExp(`\\b${hostFacts.processors}\\b`) }).waitFor();
  assert.equal(await remoteNotice.count(), 0);

  const engine = card.getByTestId('local-models-engine');
  const directory = card.getByTestId('local-models-directory');
  const configuration = card.getByTestId('local-models-configuration');
  const settings = page.getByTestId('kcoder-provider-settings-page');
  const settingsBounds = await settings.boundingBox();
  assert.ok(settingsBounds);
  await page.setViewportSize({ width: 1440, height: Math.max(1530, Math.ceil(settingsBounds.y + settingsBounds.height + 70)) });
  const wideEngine = await engine.boundingBox();
  const wideDirectory = await directory.boundingBox();
  assert.ok(wideEngine && wideDirectory && wideDirectory.x >= wideEngine.x + wideEngine.width);
  assert.ok(Math.abs(wideEngine.width - wideDirectory.width) <= 1, 'the wide cards use equal columns');
  const engineHeading = await engine.getByRole('heading').first().boundingBox();
  const directoryHeading = await directory.getByRole('heading').first().boundingBox();
  assert.ok(engineHeading && directoryHeading && Math.abs(engineHeading.y - directoryHeading.y) <= 1,
    'the wide card headings share a baseline');
  const actionIds = ['local-models-engine-install', 'local-models-directory-open', 'local-models-directory-change'];
  const actions = card.locator(actionIds.map(id => `[data-testid="${id}"]`).join(', '));
  const assertActionsAligned = () => waitFor(async () => {
    // Measure all controls in the same frame while the page may be scrolling.
    const positions = await actions.evaluateAll(buttons => buttons.map(button => {
      const { y, height } = button.getBoundingClientRect();
      return { y, height };
    }));
    return positions.length === actionIds.length
      && positions.every(({ y, height }) => height > 0 && Math.abs(y - positions[0].y) <= 1);
  }, 3000, 'engine and directory actions share the same horizontal alignment', 50, context.abortSignal);
  const assertActionsContained = async () => {
    const contained = await configuration.evaluate(group => {
      const cards = [...group.querySelectorAll('[data-testid="local-models-engine"], [data-testid="local-models-directory"]')];
      return cards.length === 2 && cards.every(item => {
        const bounds = item.getBoundingClientRect();
        const buttons = [...item.querySelectorAll('button')].filter(button => button.getClientRects().length > 0);
        return buttons.length > 0 && buttons.every(button => {
          const action = button.getBoundingClientRect();
          return action.left >= bounds.left && action.right <= bounds.right;
        });
      });
    });
    assert.ok(contained, 'visible actions fit inside their own card');
  };
  await assertActionsAligned();
  await assertActionsContained();
  assert.equal(await card.getByText(/^(工具调用|Tool calling)$/).count(), 4, 'each curated model declares tool support');
  await page.screenshot({ path: context.pathInArtifacts('local-target-full.png'), fullPage: true, animations: 'disabled' });
  await configuration.screenshot({ path: context.pathInArtifacts('local-models-cards-wide.png'), animations: 'disabled' });
  const marketButton = card.getByTestId('local-models-market-open');
  await marketButton.waitFor();
  if (liveMarket) {
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 1440, height: 900 });
    await marketButton.click();
    const market = page.getByTestId('local-models-market-dialog');
    await market.getByTestId('local-models-market-repo').first().waitFor({ timeout: 30_000 });
    const repo = 'bartowski/SmolLM2-135M-Instruct-GGUF';
    await market.getByTestId('local-models-market-query').fill(repo);
    await market.getByTestId('local-models-market-search').click();
    await market.getByTestId('local-models-market-repo').filter({ hasText: repo }).click({ timeout: 30_000 });
    await market.getByTestId('local-models-market-file').first().waitFor({ timeout: 45_000 });
    await page.screenshot({ path: context.pathInArtifacts('model-market.png'), animations: 'disabled' });
    await market.getByTestId('local-models-market-download').first().click();
    const confirm = page.getByTestId('local-models-download-dialog');
    await confirm.waitFor();
    await confirm.getByTestId('local-models-download-target').waitFor();
    await confirm.getByTestId('local-models-download-cancel').click();
    if (viewport) await page.setViewportSize(viewport);
  }

  await card.getByTestId('local-models-advanced-toggle').click();
  const downloadSource = card.getByTestId('local-models-download-source');
  await downloadSource.click();
  const sourcePopup = page.locator('[data-settings-select-popup]');
  await sourcePopup.waitFor();
  assert.equal(await sourcePopup.getByRole('option').count(), 3);
  await page.keyboard.press('Escape');
  await sourcePopup.waitFor({ state: 'detached' });
  await assertActionsAligned();
  const detectionToggle = engine.getByTestId('local-models-backend-details-toggle');
  const detectionDetails = page.getByTestId('local-models-backend-details').and(page.getByRole('dialog'));
  const detectionAvailable = await detectionToggle.isVisible();
  if (detectionAvailable) {
    assert.equal(await detectionToggle.getAttribute('aria-haspopup'), 'dialog');
    await detectionDetails.waitFor({ state: 'hidden' });
    await detectionToggle.scrollIntoViewIfNeeded();
    const measureCards = () => configuration.evaluate((group, ids) => {
      const top = group.getBoundingClientRect().top;
      return {
        cardHeights: Array.from(group.children, item => item.getBoundingClientRect().height),
        actionOffsets: ids.map(id => group.querySelector(`[data-testid="${id}"]`).getBoundingClientRect().top - top),
      };
    }, actionIds);
    const beforeDialog = await measureCards();
    await detectionToggle.click();
    await detectionDetails.waitFor();
    assert.equal(await detectionDetails.getAttribute('aria-modal'), 'true');
    await waitFor(() => detectionDetails.evaluate(dialog => dialog.contains(document.activeElement)),
      3000, 'detection dialog receives keyboard focus', 50, context.abortSignal);
    assert.deepEqual(await measureCards(), beforeDialog, 'opening detection details keeps card heights and action rows stable');
    await detectionDetails.screenshot({ path: context.pathInArtifacts('local-models-detection-dialog.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await detectionDetails.waitFor({ state: 'hidden' });
    await waitFor(() => detectionToggle.evaluate(button => document.activeElement === button),
      3000, 'detection dialog restores focus to its trigger', 50, context.abortSignal);
  }
  await card.getByTestId('local-models-advanced').scrollIntoViewIfNeeded();
  await page.screenshot({ path: context.pathInArtifacts('advanced-settings.png'), animations: 'disabled' });
  await card.getByTestId('local-models-advanced-toggle').click();

  await page.setViewportSize({ width: 960, height: 900 });
  const narrowEngine = await engine.boundingBox();
  const narrowDirectory = await directory.boundingBox();
  assert.ok(narrowEngine && narrowDirectory && narrowDirectory.y >= narrowEngine.y + narrowEngine.height);
  await assertActionsContained();
  await directory.scrollIntoViewIfNeeded();
  await page.screenshot({ path: context.pathInArtifacts('narrow-settings.png'), animations: 'disabled' });
  await configuration.screenshot({ path: context.pathInArtifacts('local-models-cards-narrow.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await targetSelect.selectOption('ssh-fixture');
  await remoteNotice.waitFor();
  await card.waitFor({ state: 'detached' });
  await page.screenshot({ path: context.pathInArtifacts('ssh-target.png') });
  await invokeDesktopMenu(page, 'quit');
  await waitFor(() => child.exitCode !== null, 15_000, 'local models desktop graceful quit', 100, context.abortSignal);
  assert.equal(child.exitCode, 0);

  const browserServers = await context.writeStateJson('browser-servers.json', [local]);
  const gateway = await startGateway(context, {
    workspace, kcoderBin: binary, serversFile: browserServers,
    env: { KCODER_CONFIG_DIR: context.pathInState('browser-native') },
  });
  const chromium = await startChromium(context, { label: 'local-models-browser' });
  const web = await chromium.newPage();
  await web.goto(gateway.baseUrl + settingsPath);
  await waitFor(() => web.getByTestId('provider-new').isEnabled(), 30_000, 'browser provider settings', 100, context.abortSignal);
  assert.equal(await web.getByTestId('provider-target').inputValue(), 'local');
  assert.equal(await web.getByTestId('provider-local-models').count(), 0);
  assert.equal(await web.getByTestId('local-models-remote-notice').count(), 0);
  await web.close();
  return { localCard: true, responsiveCards: true, detectionDetails: detectionAvailable,
    sshNotice: true, browserCardAbsent: true, desktopGracefulQuit: true, liveMarketPreview: liveMarket };
});
