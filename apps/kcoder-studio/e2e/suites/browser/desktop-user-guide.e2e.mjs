import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { invokeDesktopMenu, startSourceDesktop } from '../../harness/source-desktop.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'desktop-bundled-user-guide',
  tier: 'full-integration',
  modelPolicy: 'Actual source Electron and the bundled guide from the owned Gateway. No model turns.',
}, async context => {
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'desktop-guide' });
  await context.writeStateJson('profile/settings.json', { providers: {} });
  const servers = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Guide fixture', transport: 'local', command: binary, workspace },
  ]);
  const { child, page } = await startSourceDesktop(context, {
    label: 'desktop-guide', profile: context.pathInState('profile'), servers, workspace, kcoderBin: binary,
  });
  const origin = new URL(page.url()).origin;
  await page.getByTestId('desktop-sidebar').waitFor({ timeout: 60_000 });
  await page.goto(`${origin}/settings/about`, { waitUntil: 'domcontentloaded' });
  const logo = page.getByRole('img', { name: 'KCoder', exact: true });
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await expect(logo).toBeVisible();
    await expect.poll(() => logo.evaluate(img => img.complete && img.naturalWidth === 256)).toBe(true);
    await page.screenshot({ path: context.pathInArtifacts(`about-${colorScheme}.png`) });
  }
  const windowCount = page.context().pages().length;
  await page.getByRole('link', { name: /使用指南|User guide/ }).click();
  const guideDialog = page.getByTestId('about-user-guide');
  const guideFrame = guideDialog.frameLocator('iframe');
  await expect(guideFrame.getByRole('heading', { name: '使用指南', exact: true })).toBeVisible();
  await guideFrame.getByRole('link', { name: '首次配置' }).click();
  const guide = page.frames().find(frame => frame.url().startsWith(`${origin}/guide/index.html`));
  assert.ok(guide);
  await expect.poll(() => new URL(guide.url()).hash).toBe('#start');
  await guideFrame.getByRole('link', { name: '服务器知识库', exact: true }).click();
  await expect.poll(() => new URL(guide.url()).hash).toBe('#knowledge-hub');
  await expect(guideFrame.getByRole('heading', { name: '服务器知识库', exact: true })).toBeVisible();
  assert.equal(await guide.evaluate(() => document.querySelector('meta[name="kcoder-rpc-token"]')), null);
  assert.equal(await guide.evaluate(() => typeof window.kcoderDesktopHost), 'undefined');
  await page.screenshot({ path: context.pathInArtifacts('about-user-guide.png') });
  await guideDialog.getByTestId('about-user-guide-close').click();
  await expect(guideDialog).toHaveCount(0);
  await expect(page).toHaveURL(`${origin}/settings/about`);
  assert.equal(page.context().pages().length, windowCount);
  await invokeDesktopMenu(page, 'quit');
  await waitFor(() => child.exitCode !== null, 15_000, 'guide desktop graceful quit', 100, context.abortSignal);
  assert.equal(child.exitCode, 0);
  return { bundledUserGuide: true, sectionNavigation: true, guestNativeBridgeAbsent: true, aboutPreserved: true, modelTurns: 0 };
});
