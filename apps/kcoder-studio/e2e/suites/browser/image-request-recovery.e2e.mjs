import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { appRoot, repoRoot, runE2E } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'image-request-recovery', tier: 'full-integration',
  modelPolicy: 'A loopback Anthropic Messages endpoint rejects the actual image request above a byte limit.',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const limit = 900 * 1024;
  const model = await startApprovalModelFixture(context, {
    protocol: 'anthropic', requestSizeLimitBytes: limit, textOnlyResponse: 'SCALED_IMAGE_ACCEPTED',
  });
  const key = 'isolated-image-fixture-only';
  context.registerSecret(key);
  await context.writeStateJson('config/credentials.json', { fixture: { type: 'api', key } });
  const settingsFile = await context.writeStateJson('config/settings.json', {
    active_provider: 'fixture', credential_store: 'file', max_retries: 1, retry_base_delay_ms: 0,
    session_memory: { enabled: false },
    providers: { fixture: {
      api_format: 'anthropic_messages', endpoint: new URL(model.baseUrl).origin,
      authentication: { mode: 'api_key' }, default_model: 'fixture', context_window_tokens: 128000,
      max_output_tokens: 8192, output_headroom_tokens: 8192, no_proxy: true, discover_models: false,
    } },
  });
  const kcoderBin = process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder');
  const serversFile = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Local', transport: 'local', command: kcoderBin, workspace, settingsFile },
  ]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin,
    env: { KCODER_CONFIG_DIR: context.pathInState('config') } });
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const file = await readFile(resolve(appRoot, 'mobile/assets/k-icon.png'));
  try {
    await page.goto(gateway.baseUrl);
    await page.getByTestId('attachment-file-input').first().setInputFiles([
      { name: 'owned-image.png', mimeType: 'image/png', buffer: file },
    ]);
    await page.getByTestId('remove-attachment-button').first().waitFor();
    await page.getByTestId('chat-message-input').first().fill('DESCRIBE_THIS_IMAGE');
    await page.getByTestId('send-message-button').first().click();
    await page.getByTestId('message-assistant').filter({ hasText: 'SCALED_IMAGE_ACCEPTED' }).first().waitFor({ timeout: 30000 });
    await page.getByTestId('pause-response-button').waitFor({ state: 'hidden' });
    const sizes = model.requestOutcomes.map(item => item.bodyBytes);
    assert.equal(sizes.length, 2, 'one rejected request and one smaller retry');
    assert.ok(sizes[0] > limit && sizes[1] <= limit);
    const inputs = model.requests.map(request => request.messages.flatMap(message =>
      message.role === 'user' && Array.isArray(message.content) ? message.content : []));
    const images = inputs.map(blocks => blocks.filter(block => block.type === 'image'));
    assert.ok(images.every(items => items.length === 1 && items[0].source?.type === 'base64'));
    assert.ok(images[1][0].source.data.length < images[0][0].source.data.length);
    const texts = inputs.map(blocks => blocks.filter(block => block.type === 'text').map(block => block.text));
    assert.deepEqual(texts[0], texts[1]);
    assert.ok(texts[0].some(value => value.includes('DESCRIBE_THIS_IMAGE')));
    assert.equal(await page.getByTestId('assistant-error-card').count(), 0);
    await page.reload();
    await page.getByTestId('message-assistant').filter({ hasText: 'SCALED_IMAGE_ACCEPTED' }).first().waitFor();
    assert.equal(model.requests.length, 2);
    return { requestBytes: sizes, limit, retainedImages: images.map(items => items.length) };
  } catch (error) {
    await context.writeArtifactJson('request-observation.json', {
      sizes: model.requestOutcomes.map(item => item.bodyBytes),
      visible: await page.getByTestId('assistant-error-card').count(),
    });
    await page.screenshot({ path: context.pathInArtifacts('image-request-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await page.close();
  }
});
