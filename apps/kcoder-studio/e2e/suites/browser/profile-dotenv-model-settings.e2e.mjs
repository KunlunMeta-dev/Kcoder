import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { openPageGatewayRpc } from '../../harness/rpc.mjs';
import { repoRoot, requireExecutable, runE2E } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

await assertRendererBuildFresh();

for (const active of [false, true]) {
  await runE2E(import.meta.url, {
    testId: 'profile-dotenv-model-settings-native',
    variantId: active ? 'legacy-route-values-active' : 'legacy-route-values-commented',
    tier: 'full-integration',
    modelPolicy: 'Real authenticated Gateway and scoped Native configuration reads. No model generation or live provider.',
    retainSuccessEvidence: true,
  }, async context => {
    const binary = await requireExecutable(
      process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'),
      'current native app-server',
    );
    const { path: workspace } = await materializeWorkspace(context, 'minimal');
    const modelId = 'Configured-Model';
    const provider = {
      endpoint: 'https://configured-provider.example.invalid/v1',
      api_format: 'anthropic_messages',
      default_model: modelId,
      models: {
        [modelId]: { context_window_tokens: 128000, max_output_tokens: 1024, output_headroom_tokens: 1024 },
      },
      discover_models: false,
      no_proxy: true,
    };
    const settingsFile = await context.writeStateJson('profile/settings.json', {
      active_provider: 'kunlunmeta',
      providers: { kunlunmeta: provider },
      session_memory: { enabled: false },
    });
    const originalSettings = await readFile(settingsFile, 'utf8');
    const key = 'owned-profile-dotenv-fixture-key';
    context.registerSecret(key);
    const obsolete = [
      'KUNLUNMETA_BASE_URL=http://127.0.0.1:9/v1',
      'KUNLUNMETA_BASE_MODEL=obsolete-dotenv-model',
    ];
    const contents = [`KUNLUNMETA_BASE_API_KEY=${key}`, ...obsolete.map(line => active ? line : `# ${line}`), ''].join('\n');
    const dotenv = context.pathInState('profile/.env');
    await writeFile(dotenv, contents, { mode: 0o600 });
    const serversFile = await context.writeStateJson('servers.json', [
      { id: 'local', label: 'Owned model settings target', transport: 'local', command: binary, workspace, settingsFile },
    ]);
    const gateway = await startGateway(context, {
      workspace, serversFile, kcoderBin: binary, auth: true,
      env: { KCODER_CONFIG_DIR: context.pathInState('profile') },
    });
    const chromium = await startChromium(context);
    const page = await chromium.newPage();
    await page.goto(gateway.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([
      page.waitForURL(url => !url.pathname.startsWith('/login')),
      page.locator('button[type="submit"]').click(),
    ]);
    const rpc = await openPageGatewayRpc(context, page, gateway, 'close profile model settings RPC');
    const initialization = await rpc.request('initialize', {
      protocolVersion: '2026-07-27',
      clientInfo: { name: 'profile-dotenv-model-settings', version: '1' },
      capabilities: { experimental: { integrationScopeV1: true, modelPoliciesV1: true, modelPolicySettingsV1: true } },
    });
    assert.equal(initialization.capabilities?.experimental?.modelPolicySettingsV1, true);
    const scope = await rpc.request('integrations/scope/read', {});
    const settings = await rpc.request('integrations/models/settings/read', {
      contractVersion: 'parallel-v1', requestId: 'profile-dotenv-settings-read', scope, timeoutMs: 10000, payload: {},
    });
    assert.equal(settings.status, 'completed');
    assert.deepEqual(settings.result.models.map(entry => [entry.provider, entry.model]), [['kunlunmeta', modelId]]);

    await page.goto(`${gateway.baseUrl}/settings/personal/models`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('provider-target').selectOption('local');
    await page.getByTestId('provider-new').click({ timeout: 30000 });
    await page.getByTestId('provider-form').waitFor({ state: 'visible' });
    const projection = await rpc.request('runtime.providers.list', {});
    const entry = projection.profiles.find(item => item.id === 'kunlunmeta');
    assert.equal(entry?.endpoint, provider.endpoint);
    assert.equal(entry?.model, modelId);
    assert.equal(entry?.contextWindowTokens, 128000);
    assert.equal(entry?.apiKeyConfigured, true);
    assert.ok(await readFile(dotenv, 'utf8') === contents, 'The startup read preserved the original dotenv');
    assert.equal(await readFile(settingsFile, 'utf8'), originalSettings);
    assert.equal((await rpc.request('thread/list', { limit: 10 })).threads.length, 0);
    return { legacyRouteValuesActive: active, model: modelId, modelPolicySettingsReadable: true, apiConnectionFormOpened: true, threadCount: 0 };
  });
}
