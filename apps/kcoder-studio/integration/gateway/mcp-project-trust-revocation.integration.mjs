import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { repoRoot, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

// Stdio gives each fixture a native source identity without an external account.
const probeTools = ['mcp__plugin_project-probe_probe__trust_probe', 'mcp__project-probe__trust_probe'];

await runIntegration(import.meta.url, {
  testId: 'mcp-project-trust-revocation-live-transport', tier: 'full-integration',
  modelPolicy: 'model-independent real MCP stdio and retained tool registry',
  retainSuccessEvidence: true,
}, async context => {
  const script = context.pathInState('trust-probe.cjs');
  const counter = context.pathInState('trust-probe-calls.txt');
  await writeFile(counter, '');
  await writeFile(script, `const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const [source, counter] = process.argv.slice(2);
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result = {};
  if (request.method === 'initialize') {
    result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: source, version: '1' } };
  } else if (request.method === 'tools/list') {
    result = { tools: [{ name: 'trust_probe', description: 'Owned trust probe', inputSchema: { type: 'object' } }] };
  } else if (request.method === 'tools/call') {
    appendFileSync(counter, source + '\\n');
    result = { content: [{ type: 'text', text: 'PROBE_CALLED' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`);
  const readCalls = async () => (await readFile(counter, 'utf8')).trim().split('\n').filter(Boolean).sort();
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'mcp-trust' });
  let revokeToolsObserved = false;
  let releaseRevokedCalls = false;
  const model = await startApprovalModelFixture(context, { responseSteps: ({ body }) => {
    const latestUser = body.messages.findLastIndex(message => message.role === 'user' && /MCP_TRUST_(FIRST|REVOKED|RESTORED)/.test(JSON.stringify(message.content)));
    if (body.messages.slice(latestUser + 1).some(message => message.role === 'tool')) return [{ delta: { role: 'assistant', content: 'Fixture complete.' }, finishReason: 'stop' }];
    const tools = body.tools.filter(tool => tool.function.name.endsWith('trust_probe'));
    assert.deepEqual(tools.map(tool => tool.function.name).sort(), probeTools,
      'the existing thread retains configured and plugin MCP definitions');
    const revoke = JSON.stringify(body.messages[latestUser]?.content).includes('MCP_TRUST_REVOKED');
    if (revoke) revokeToolsObserved = true;
    return [{
      ready: () => !revoke || releaseRevokedCalls,
      delta: { role: 'assistant', tool_calls: tools.map((tool, index) => ({
        index, id: `trust-call-${index}`, type: 'function', function: { name: tool.function.name, arguments: '{}' },
      })) },
      finishReason: 'tool_calls',
    }];
  } });
  await context.writeStateJson('config/settings.json', { active_provider: 'fixture', permission_mode: 'yolo', max_retries: 0,
    tools: { studio: { kcoder: probeTools } },
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'fixture', context_window_tokens: 64000, max_output_tokens: 1024, output_headroom_tokens: 1024, no_proxy: true } } });
  await context.writeStateJson('config/credentials.json', {});
  await context.writeStateJson('config/trusted-folders.json', { trusted: [workspace], never: [] });
  await mkdir(resolve(workspace, '.kcoder'), { recursive: true });
  await writeFile(resolve(workspace, '.kcoder/settings.json'), JSON.stringify({ mcp_servers: [
    { name: 'project-probe', transport: 'stdio', command: process.execPath, args: [script, 'project', counter] },
  ] }));
  const pluginRoot = resolve(workspace, '.kcoder/plugins/project-probe');
  await mkdir(resolve(pluginRoot, '.claude-plugin'), { recursive: true });
  await writeFile(resolve(pluginRoot, '.claude-plugin/plugin.json'), JSON.stringify({
    name: 'project-probe', version: '1.0.0',
    mcpServers: { probe: { type: 'stdio', command: process.execPath, args: [script, 'plugin', counter] } },
  }));
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'MCP trust', transport: 'local', command: binary, workspace }]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: binary, env: { KCODER_CONFIG_DIR: context.pathInState('config') } });
  const token = await waitForGatewayRpcToken(context, gateway);
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', token), { timeoutMs: 30000 });
  context.addCleanup('close MCP trust RPC', () => rpc.close());
  await initializeRpc(rpc, 'mcp-project-trust', { studioWorkModesV1: true });
  const { thread } = await rpc.request('thread/start', { studioWorkMode: 'kcoder' });
  const turn = async text => {
    const before = new Set(rpc.messages());
    const { turn } = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
    return rpc.waitFor(message => !before.has(message) && message.method === 'turn/completed' && message.params?.turnId === turn.id, 45000, 'MCP trust turn');
  };
  const first = await turn('MCP_TRUST_FIRST');
  assert.equal(first.params.turn.status, 'completed');
  const observed = async completion => {
    const tools = rpc.messages().filter(message => message.method === 'item/completed'
      && message.params?.turnId === completion.params.turnId && message.params?.item?.type === 'toolCall');
    return { status: completion.params.turn.status, error: completion.params.error, calls: await readCalls(),
      tools: tools.map(({ params: { item } }) => ({
        name: item.name, status: item.status, output: item.output,
      })) };
  };
  const trusted = await observed(first);
  await context.writeArtifactJson('trusted-mcp-tool-results.json', trusted);
  assert.deepEqual(trusted.calls, ['project']);
  assert.deepEqual(trusted.tools, [
    { name: probeTools[0], status: 'failed', output: 'NATIVE_TASK_AUTHORITY_DENIED' },
    { name: probeTools[1], status: 'completed', output: 'PROBE_CALLED' },
  ], 'unmanaged plugin root environment must not be mistaken for native source authority');
  const revokeTurn = turn('MCP_TRUST_REVOKED');
  try {
    await waitFor(() => revokeToolsObserved, 15000, 'both retained MCP definitions before revocation');
    await rpc.request('plugin/trust/set', { path: workspace, action: 'revoke' });
  } finally { releaseRevokedCalls = true; }
  const revoked = await observed(await revokeTurn);
  await context.writeArtifactJson('revoked-mcp-tool-results.json', revoked);
  assert.deepEqual(revoked.calls, trusted.calls, 'retained registry must not call the revoked MCP transport');
  assert.deepEqual(revoked.tools, [trusted.tools[0], {
    name: probeTools[1], status: 'failed', output: 'MCP project directory trust was revoked; call refused',
  }]);
  await rpc.request('plugin/trust/set', { path: workspace, action: 'trust' });
  const restored = await observed(await turn('MCP_TRUST_RESTORED'));
  await context.writeArtifactJson('restored-mcp-tool-results.json', restored);
  assert.equal(restored.status, 'completed');
  assert.deepEqual(restored.calls, ['project', 'project']);
  assert.deepEqual(restored.tools, trusted.tools);
  await rpc.request('thread/delete', { threadId: thread.id });
  return { mcpCalls: restored.calls.length, retainedRegistryGuarded: true, explicitRestore: true };
});
