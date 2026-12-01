import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { startOwnedAiVerify } from '../../harness/ai-verify-client.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { appRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
// QA: hold only this run's backend startup so the real startup surface can be
// observed. Assert readable card labels and plane transform;
// then verify readiness replaces the scene. No model or user state involved.
await assertRendererBuildFresh();
await runE2E(import.meta.url, { testId: 'native-startup-motion', tier: 'manual-live',
  modelPolicy: 'model-independent real native startup layout and CSS animation' }, async context => {
  const client = await startOwnedAiVerify(context, {
    electronBin: process.env.KCODER_E2E_ELECTRON_BIN || resolve(appRoot, 'node_modules/electron/dist/electron'),
    kcoderBin: resolve(appRoot, 'e2e/fixtures/runtime/delayed-startup-kcoder.sh'),
    rendererRoot: process.env.KCODER_E2E_RENDERER_ROOT || resolve(appRoot, 'renderer/dist'),
  });
  try {
    await client.command('waitFor', { selector: '[data-testid="kcoder-startup-scene"]', timeoutMs: 5000 });
    await client.command('resizeWindow', { value: '1280x900' });
    const style = (selector, value) => client.command('getStyle', { selector, value });
    assert.equal(await style('.kcoder-startup-card', 'font-weight'), '400');
    const title = '[data-testid="local-runtime-initializer"] h1';
    assert.ok(parseFloat(await style(title, 'width')) > 1);
    const caption = '.kcoder-startup-description';
    assert.match(await style(caption, 'background-image'), /linear-gradient/);
    const captionBefore = await style(caption, 'background-position');
    await waitFor(async () => (await style(caption, 'background-position')) !== captionBefore, 2000, 'startup description gradient animates');
    assert.equal(Number(await client.command('getElementCount', { selector: '[data-testid="local-runtime-slow-startup-help"]' })), 0);
    const plane = '[data-testid="startup-plane"]';
    const before = await style(plane, 'transform');
    await waitFor(async () => (await style(plane, 'transform')) !== before, 2000, 'startup plane animates');
    await waitFor(async () => (await style('.kcoder-startup-card-chat', 'opacity')) === '1', 3000, 'all startup cards fully visible');
    await client.capture('native-startup.png');
    await waitFor(async () => Number(await client.command('getElementCount', { selector: '[data-testid="kcoder-startup-scene"]' })) === 0, 30000, 'readiness ends startup immediately');
    await client.command('waitFor', { selector: '[data-testid="knowledge-button"]', timeoutMs: 10000 });
    await client.capture('native-workbench.png');
  } catch (error) { client.markFailed(); await client.capture('failure.png').catch(() => {}); throw error; }
});
