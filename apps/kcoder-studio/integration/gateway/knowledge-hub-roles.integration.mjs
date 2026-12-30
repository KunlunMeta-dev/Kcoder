import { resolve } from 'node:path';
import { repoRoot, runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { startKnowledgeHubModelFixture } from '../../e2e/harness/knowledge-hub-model.mjs';
import { observeRolePreview, roleCapabilities, verifyKnowledgeRoles } from './knowledge-hub-roles.mjs';

async function previewObserver(context, gateway, evidence) {
  const { startChromium } = await import('../../e2e/harness/chromium.mjs');
  const browser = await startChromium(context, { label: 'knowledge-role-browser' });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  context.addCleanup('close temporary knowledge role page', () => page.close());
  return observeRolePreview(page, gateway.baseUrl, evidence);
}

const raw = process.env.KH_LIVE_ROLES_JSON;
delete process.env.KH_LIVE_ROLES_JSON;
if (process.env.KH_LIVE_WRITE !== '1' || process.env.KCODER_E2E_LIVE_KNOWLEDGE !== '1' || !raw)
  throw Error('An owned loopback knowledge service, synthetic accounts and explicit write consent are required.');

await runIntegration(import.meta.url, {
  testId: 'knowledge-hub-owned-roles-and-revocation',
  tier: 'manual-live',
  modelPolicy: 'Only a disposable loopback Kunlun KB deployment with synthetic users, source files and local indexing. No chat.',
  retainSuccessLogs: true,
}, async context => {
  let fixture;
  try { fixture = JSON.parse(raw); } catch { throw Error('Invalid role fixture input'); }
  // The streaming log filter buffers the longest secret. Register credentials individually.
  for (const actor of Object.values(fixture.accounts)) context.registerSecret(actor.password);
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  const model = await startKnowledgeHubModelFixture(context);
  const settingsFile = await context.writeStateJson('config/settings.json', {
    credential_store: 'file',
    active_provider: 'fixture',
    providers: { fixture: {
      api_format: 'openai_chat_completions', endpoint: model.baseUrl, default_model: 'kh-e2e-model',
      context_window_tokens: 128000, output_headroom_tokens: 8192, max_output_tokens: 8192,
      discover_models: false, no_proxy: true,
    } },
  });
  const serversFile = await context.writeStateJson('servers.json', [{
    id: 'local', label: 'Owned Native', transport: 'local', workspace, settingsFile,
    command: process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'),
  }]);
  const gateway = await startGateway(context, { workspace, serversFile,
    env: { KCODER_CONFIG_DIR: context.pathInState('config') } });
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', await waitForGatewayRpcToken(context, gateway)));
  const evidence = {};
  try {
    const response = await initializeRpc(rpc, 'knowledge-roles', roleCapabilities);
    if (response.capabilities?.experimental?.knowledgeHubConsoleV1 !== true)
      throw Error('Native does not offer the management capability');
    const observer = process.env.KCODER_E2E_KH_ROLE_BROWSER === '1' ? await previewObserver(context, gateway, evidence) : {};
    if (process.env.KH_LIVE_MANAGE_FIXTURE === '1')
      observer.registerSecret = value => context.registerSecret(value);
    await verifyKnowledgeRoles(async (method, params) => {
      const cursor = rpc.messages().length;
      try { return { result: await rpc.request(method, params) }; }
      catch {
        // The actor is serial. Only classify an actual reply to this call as a denial.
        const frames = rpc.messages().slice(cursor).filter(event => event.error && !event.method);
        if (frames.length !== 1) throw Error('No authoritative knowledge response: ' + method);
        return { error: frames[0].error };
      }
    }, fixture, evidence, observer);
    return evidence;
  } finally {
    await closeRpcAndWait(rpc);
    await context.writeArtifactJson('roles.json', evidence);
  }
});
