import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { repoRoot, requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { discoveryResult, toolResult, toolSteps } from '../office/native-download-model.mjs';

// QA: owned plugin requiring a synthetic private field; stale identity rejection,
// next-turn injection, real MCP invocation, parsed skill and executed Hook facts,
// disable/uninstall. Model selection is fixed; no autonomy/third-party claim.
await runIntegration(import.meta.url, { testId: 'plugin-private-next-turn-runtime-lifecycle', tier: 'full-integration',
  modelPolicy: 'model-independent real Gateway/app-server/MCP/Hook/skill transport' }, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'), 'KCoder');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'plugin-private' });
  const source = context.pathInState('private-plugin');
  const counter = context.pathInState('private-probe.count');
  const controlCounter = context.pathInState('unchanged-server.count');
  await mkdir(resolve(source, '.claude-plugin'), { recursive: true });
  await mkdir(resolve(source, 'skills/probe'), { recursive: true });
  await writeFile(resolve(source, 'server.cjs'), await readFile(resolve(repoRoot, 'apps/kcoder-studio/e2e/harness/plugin-private-probe-mcp.cjs')));
  await writeFile(resolve(source, 'skills/probe/SKILL.md'), '---\nname: private-lifecycle-probe\ndescription: Owned parsed skill fixture\n---\nUse the existing private_probe tool.\n');
  await writeFile(resolve(source, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'private-lifecycle', version: '1.0.0', skills: './skills',
    mcpServers: { private: { type: 'stdio', command: process.execPath, args: ['${CLAUDE_PLUGIN_ROOT}/server.cjs', counter],
      env: { FOO: '${FOO}' } } },
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', shell: 'bash', command: 'true', timeout: 5 }] }] } }));
  let configuredTurn = false;
  let discovered = false;
  let dispatched = false;
  let configLookup = false;
  let inspected = false;
  let probeName;
  let revoking = false;
  let pendingInvocation = false;
  let released = false;
  const model = await startApprovalModelFixture(context, { responseSteps: ({ body }) => {
    const available = new Set(body.tools?.map(item => item.function?.name));
    if (revoking && !pendingInvocation && available.has('ToolExecute')) {
      pendingInvocation = true;
      const steps = toolSteps('private-after-disable', 'ToolExecute', { tool_name: probeName, arguments: {} });
      steps[0].ready = () => released;
      return steps;
    }
    if (configuredTurn && !discovered && available.has('ToolSearch')) {
      discovered = true;
      return toolSteps('private-discover', 'ToolSearch', { query: 'private_probe' });
    }
    if (discovered && !dispatched && available.has('ToolExecute')) {
      const { tools: matches } = discoveryResult(body, 'private-discover');
      const probe = matches?.find(item => item.name.endsWith('__private_probe') && item.call_via === 'ToolExecute');
      if (probe) {
        dispatched = true;
        probeName = probe.name;
        return toolSteps('private-probe-call', 'ToolExecute', { tool_name: probeName, arguments: {} });
      }
    }
    if (dispatched && !configLookup && available.has('ToolSearch') && toolResult(body, 'private-probe-call')) {
      configLookup = true;
      return toolSteps('private-config-lookup', 'ToolSearch', { query: 'Config', limit: 1 });
    }
    if (configLookup && !inspected && available.has('Config')) {
      const { tools } = discoveryResult(body, 'private-config-lookup');
      if (tools.some(tool => tool.name === 'Config' && tool.call_via === 'direct' && tool.availability === 'discovered')) {
        inspected = true;
        return toolSteps('private-config-read', 'Config', { setting: 'mcp_servers' });
      }
    }
    return [{ delta: { role: 'assistant', content: 'Protocol fixture completed.' } }, { finishReason: 'stop' }];
  } });
  const profile = context.pathInState('profile');
  await context.writeStateJson('profile/settings.json', { active_provider: 'fixture', credential_store: 'file', permission_mode: 'yolo',
    mcp_servers: [{ name: 'unchanged-control', transport: 'stdio', command: process.execPath, args: [resolve(source, 'server.cjs'), controlCounter, 'control'] }],
    max_retries: 0, tools: { profile: 'full' }, providers: { fixture: { api_format: 'openai_chat_completions',
      authentication: { mode: 'none' }, endpoint: model.baseUrl, default_model: 'model', context_window_tokens: 100000,
      max_output_tokens: 1024, output_headroom_tokens: 1024, no_proxy: true } } });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned plugin lifecycle', transport: 'local', command: binary, workspace }]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: binary, env: { KCODER_CONFIG_DIR: profile, RUST_LOG: 'debug' } });
  const token = await waitForGatewayRpcToken(context, gateway);
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', token));
  context.addCleanup('close private plugin RPC', () => rpc.close());
  await initializeRpc(rpc, 'private-plugin-lifecycle');
  const installed = await rpc.request('plugin/install', { path: source });
  const id = installed.plugin.id;
  const before = await rpc.request('plugin/activation/read', { pluginId: id });
  assert.equal(before.phase, 'credentials_required');
  assert.deepEqual(before.components[0].missingNames, ['FOO']);
  const thread = (await rpc.request('thread/start', { cwd: workspace })).thread;
  const run = async text => {
    const { turn } = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
    const completed = await rpc.waitFor(message => message.method === 'turn/completed' && message.params?.turnId === turn.id, 45000, 'owned plugin turn');
    assert.equal(completed.params.turn.status, 'completed');
  };
  await run('Before private configuration.');
  const controlStarts = await readFile(controlCounter + '.starts', 'utf8');
  await assert.rejects(rpc.request('plugin/credentials/configure', { pluginId: id, values: { FOO: 'p09-public-synthetic-fixture' },
    expectedOperationId: installed.plugin.operationId, expectedGeneration: 0 }), /scope_changed/);
  const configured = await rpc.request('plugin/credentials/configure', { pluginId: id, values: { FOO: 'p09-public-synthetic-fixture' },
    expectedOperationId: installed.plugin.operationId, expectedGeneration: installed.generation });
  assert.equal(configured.effectiveFrom, 'next_turn');
  assert.deepEqual(configured.missingNames, []);
  configuredTurn = true;
  await run('Check the private protocol fixture.');
  const receipt = JSON.stringify(toolResult(model.requests.at(-1), 'private-probe-call') ?? '');
  const handshake = await readFile(counter + '.starts', 'utf8');
  const returned = receipt.includes('PRIVATE_PLUGIN_PROBE_OK');
  await context.writeArtifactJson('probe-state.json', {
    discovered, dispatched, configLookup, inspected, requests: model.requests.length, returned,
    authorityDenied: receipt.includes('NATIVE_TASK_AUTHORITY_DENIED'), starts: handshake.length,
  });
  assert.ok(discovered && dispatched, 'the configured turn must discover and dispatch the actual private extension');
  assert.equal(handshake, 'i', 'one authenticated initialization is required');
  assert.ok(returned, 'the model must receive the real private extension result');
  assert.equal(await readFile(counter, 'utf8'), 'x', 'actual tool process must run once');
  assert.equal(await readFile(controlCounter + '.starts', 'utf8'), controlStarts, 'unchanged MCP server must not reconnect for another plugin credential change');
  for (const body of model.requests) {
    const names = (body.tools ?? []).map(tool => tool.function?.name);
    assert.equal(names.includes('Config'), Boolean(toolResult(body, 'private-config-lookup')));
    assert.ok(!names.includes(probeName), 'MCP must continue to use ToolExecute');
  }
  assert.ok(inspected && toolResult(model.requests.at(-1), 'private-config-read')?.text?.includes('mcp_servers ='),
    'the discovered Config tool must return the model-facing MCP settings');
  const safeMcp = await rpc.request('mcp/list', {});
  assert.equal(JSON.stringify(safeMcp).includes('p09-public-synthetic-fixture'), false);
  const active = await rpc.request('plugin/activation/read', { pluginId: id, threadId: thread.id });
  assert.equal(active.threadId, thread.id);
  assert.ok(active.components.some(item => item.kind === 'mcp' && item.phase === 'usable' && item.toolCount > 0));
  assert.ok(active.components.some(item => item.kind === 'skill' && item.phase === 'usable'));
  assert.ok(active.components.some(item => item.kind === 'hook' && item.phase === 'usable'));
  // Keep the model response in flight while the installed source is revoked.
  revoking = true;
  const { turn } = await rpc.request('turn/start', { threadId: thread.id,
    input: [{ type: 'text', text: 'Check revocation of the private fixture.' }] });
  try {
    await waitFor(() => pendingInvocation, 15000, 'private extension visible before disable');
    await rpc.request('plugin/disable', { pluginId: id });
  } finally { released = true; }
  const terminal = await rpc.waitFor(message => message.method === 'turn/completed' && message.params?.turnId === turn.id,
    45000, 'settled turn after private source revocation');
  const signals = rpc.messages().filter(message => message.params?.turnId === turn.id);
  const guarded = signals.some(message => message.method === 'item/completed' &&
    message.params.item?.id === 'private-after-disable' && message.params.item.status === 'failed' &&
    /^NATIVE_TASK_AUTHORITY_(DENIED|UNAVAILABLE)$/.test(message.params.item.output));
  assert.ok(guarded || terminal.params.error?.message === 'NATIVE_TASK_AUTHORITY_UNAVAILABLE',
    'the retained connection must be denied at the native source boundary');
  assert.equal(await readFile(counter, 'utf8'), 'x', 'a revoked source must not execute again');
  assert.equal(JSON.stringify(rpc.messages()).includes('p09-public-synthetic-fixture'), false, 'secrets never enter transcript/events');
  assert.equal(JSON.stringify(model.requests).includes('p09-public-synthetic-fixture'), false, 'schema, Config and tool data are safe in the actual model request');
  const logs = await readFile(resolve(context.logsDir, 'gateway.log'), 'utf8');
  assert.equal(logs.includes('p09-public-synthetic-fixture'), false, 'untrusted serverInfo never reaches debug logging');
  assert.equal(logs.includes('c-synthetic-fixture'), false, 'split/multiline private stderr never reaches logging');
  assert.equal((await rpc.request('plugin/activation/read', { pluginId: id })).phase, 'disabled');
  await rpc.request('thread/delete', { threadId: thread.id });
  await rpc.request('plugin/uninstall', { pluginId: id });
  assert.equal((await rpc.request('plugin/list', { all: true })).plugins.some(item => item.id === id), false);
  await context.writeArtifactJson('plugin-private-results.json', { staleCasRejected: true, privateNextTurn: true,
    actualMcpCallCount: 1, revokedCallBlocked: true, unchangedServerReused: true, modelConfigAndMcpSummaryPrivate: true, observedSkillAndHook: true, disabled: true, uninstalled: true });
});
