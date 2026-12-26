import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { startSourceDesktop } from '../../harness/source-desktop.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { appRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

// Hold this run's app-server so the isolated startup view can be observed.
await assertRendererBuildFresh();
await runE2E(import.meta.url, { testId: 'native-startup-motion', tier: 'manual-live',
  modelPolicy: 'model-independent real native startup layout and CSS animation' }, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'native-startup' });
  const profile = context.pathInState('profile');
  const settingsFile = await context.writeStateJson('profile/settings.json', { providers: {} });
  const kcoderBin = resolve(appRoot, 'e2e/fixtures/runtime/delayed-startup-kcoder.sh');
  const servers = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Current computer', transport: 'local', command: kcoderBin, workspace, settingsFile },
  ]);
  const rendererRoot = process.env.KCODER_E2E_RENDERER_ROOT || resolve(appRoot, 'renderer/dist');
  const { page, browser } = await startSourceDesktop(context, { label: 'native-startup', profile, servers, workspace, kcoderBin, rendererRoot });
  const startup = await waitFor(() => browser.contexts().flatMap(item => item.pages()).find(item =>
    item.url().startsWith('data:text/html;charset=utf-8,') && item.url().includes('kcoder-desktop-startup'),
  ), 5000, 'isolated Electron startup view');
  try {
    await startup.getByTestId('kcoder-startup-scene').waitFor();
    const brand = await startup.getByRole('img', { name: 'KunlunMeta' }).evaluate(async image => {
      await image.decode();
      return [image.naturalWidth, image.naturalHeight, image.currentSrc.startsWith('data:image/png')];
    });
    assert.deepEqual(brand, [311, 64, true]);
    const progress = startup.getByRole('progressbar');
    assert.equal(await progress.count(), 1);
    assert.equal(await progress.getAttribute('aria-valuenow'), null);
    assert.equal(await progress.locator('.kcoder-startup-track').count(), 1);
    assert.equal(await startup.locator('.kcoder-startup-step').count(), 3);
    assert.equal(await startup.locator('.kcoder-startup-step-track').count(), 0);
    const style = (selector, property) => startup.locator(selector).first().evaluate(
      (element, name) => getComputedStyle(element).getPropertyValue(name), property,
    );
    assert.equal(await style('.kcoder-startup-card', 'font-weight'), '400');
    const caption = '.kcoder-startup-description';
    assert.match(await style(caption, 'background-image'), /linear-gradient/);
    const captionBefore = await style(caption, 'background-position');
    await waitFor(async () => (await style(caption, 'background-position')) !== captionBefore, 2000, 'startup description gradient animates');
    const plane = '[data-testid="startup-plane"]';
    const before = await style(plane, 'transform');
    await waitFor(async () => (await style(plane, 'transform')) !== before, 2000, 'startup plane animates');
    await waitFor(async () => (await style('.kcoder-startup-card-chat', 'opacity')) === '1', 3000, 'all startup cards fully visible');
    await startup.screenshot({ path: context.pathInArtifacts('native-startup.png') });
    await page.locator('[data-kcoder-startup-ready="true"]').waitFor({ timeout: 30000 });
    await waitFor(() => startup.isClosed(), 10000, 'startup view handed off to the workbench');
    await page.getByTestId('knowledge-button').waitFor({ timeout: 10000 });
    await page.screenshot({ path: context.pathInArtifacts('native-workbench.png') });
    return { isolatedStartupView: true, indeterminateProgress: true, workbenchHandoff: true };
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts('failure.png') }).catch(() => {});
    throw error;
  }
});
