import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { repoRoot, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

// Fixed model transport; all assertions concern real versioned scripts and store state.
const nativeSourceLeases = process.env.KCODER_E2E_NATIVE_PLUGIN_SOURCE_LEASE === '1';
await runIntegration(import.meta.url, {
  testId: nativeSourceLeases ? 'native-plugin-source-original-version-lease-update-disable-revoke' : 'plugin-version-update-uninstall-retained-conversations', tier: 'full-integration',
  modelPolicy: 'model-independent real plugin scripts, atomic store and live thread snapshots',
  retainSuccessLogs: nativeSourceLeases,
}, async context => {
  if (nativeSourceLeases) {
    const { verifyNativePluginSourceLeases } = await import('../../e2e/harness/native-plugin-source-leases.mjs');
    return verifyNativePluginSourceLeases(context);
  }
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'versions' });
  const { path: writerWorkspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'version-writer' });
  const source = context.pathInState('source with spaces');
  await mkdir(resolve(source, '.claude-plugin'), { recursive: true });
  const version = async number => {
    await writeFile(resolve(source, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'version-demo', version: `${number}.0.0`, hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', shell: 'bash', command: 'bash "${CLAUDE_PLUGIN_ROOT}/run.sh"', timeout: 5 }] }] } }));
    await writeFile(resolve(source, 'run.sh'), `printf ${number} >> version-count\n`);
  };
  await version(1);
  const model = await startApprovalModelFixture(context, { responseSteps: () => [{ delta: { role: 'assistant', content: 'Fixture complete.' }, finishReason: 'stop' }] });
  await context.writeStateJson('config with spaces/settings.json', { active_provider: 'fixture', max_retries: 0,
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl, default_model: 'fixture', context_window_tokens: 64000, max_output_tokens: 1024, output_headroom_tokens: 1024, no_proxy: true } } });
  await context.writeStateJson('config with spaces/credentials.json', {});
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  // Local target aliases do not isolate two Native owners of the same workspace.
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Plugin versions reader', transport: 'local', command: binary, workspace }, { id: 'writer', label: 'Plugin versions writer', transport: 'local', command: binary, workspace: writerWorkspace }]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: binary, env: { KCODER_CONFIG_DIR: context.pathInState('config with spaces') } });
  const token = await waitForGatewayRpcToken(context, gateway);
  const connect = async (target, label, cwd) => {
    const connection = await openRpc(gatewayRpcUrl(gateway, target, token));
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(connection));
    const identity = await initializeRpc(connection, label);
    assert.equal(identity.cwd, cwd);
    assert.ok(identity.sessionId, 'the Native process identity must be present');
    return { connection, identity };
  };
  const { connection: initialReader, identity: readerIdentity } = await connect('local', 'plugin-version-retention', workspace);
  const { connection: writer, identity: writerIdentity } = await connect('writer', 'plugin-version-writer', writerWorkspace);
  assert.notEqual(readerIdentity.sessionId, writerIdentity.sessionId, 'reader and writer must be separate app-server instances');

  const stopReader = async connection => {
    const result = await connection.request('gateway/app-server/restart', { confirm: true, force: false }, 30000);
    assert.equal(result.stopped, true, 'only the original reader app-server must stop');
    await closeRpcAndWait(connection);
  };
  // The transactional uninstall entry collects retired versions before reporting
  // that this test's already-uninstalled plugin has no installed record.
  const collectRetiredVersions = pluginId => assert.rejects(
    writer.request('plugin/uninstall', { pluginId, purgeData: false }),
    /plugin is not installed/,
  );
  const versionExists = async root => {
    try {
      assert.ok((await stat(root)).isDirectory(), 'an existing version root must remain a directory');
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  const run = async (rpc, threadId, text) => {
    const before = new Set(rpc.messages());
    const { turn } = await rpc.request('turn/start', { threadId, input: [{ type: 'text', text }] });
    const completed = await rpc.waitFor(message => !before.has(message) && message.method === 'turn/completed' && message.params?.threadId === threadId && message.params?.turnId === turn.id, 45000, 'version hook turn');
    assert.equal(completed.params.turn.status, 'completed');
  };
  const first = await writer.request('plugin/install', { path: source });
  assert.ok(first.plugin.root.includes('config with spaces'));
  let rpc = initialReader;
  const a = (await rpc.request('thread/start', {})).thread;
  await run(rpc, a.id, 'A1');
  await version(2);
  const second = await writer.request('plugin/install', { path: source });
  assert.notEqual(first.plugin.root, second.plugin.root);
  await run(rpc, a.id, 'A still version 1');
  const b = (await rpc.request('thread/start', {})).thread;
  await run(rpc, b.id, 'B version 2');
  assert.equal(await readFile(resolve(workspace, 'version-count'), 'utf8'), '112');
  await writer.request('plugin/disable', { pluginId: second.plugin.id });
  const disabled = (await rpc.request('thread/start', {})).thread;
  await run(rpc, disabled.id, 'Disabled for new conversation');
  assert.equal(await readFile(resolve(workspace, 'version-count'), 'utf8'), '112');
  await run(rpc, a.id, 'A remains bound while disabled');
  await writer.request('plugin/enable', { pluginId: second.plugin.id });
  const enabled = (await rpc.request('thread/start', {})).thread;
  await run(rpc, enabled.id, 'Enabled for new conversation');
  assert.equal(await readFile(resolve(workspace, 'version-count'), 'utf8'), '11212');

  await assert.rejects(writer.request('plugin/uninstall', { pluginId: second.plugin.id, purgeData: true }), /busy/);
  assert.ok(writer.messages().some(message => message.error?.data?.kind === 'busy'));
  await writer.request('plugin/uninstall', { pluginId: second.plugin.id, purgeData: false });
  const c = (await rpc.request('thread/start', {})).thread;
  await run(rpc, c.id, 'C without plugin');
  await run(rpc, a.id, 'A after uninstall');
  await run(rpc, b.id, 'B after uninstall');
  assert.equal(await readFile(resolve(workspace, 'version-count'), 'utf8'), '1121212');
  assert.ok(await stat(first.plugin.root));
  assert.ok(await stat(second.plugin.root));
  for (const thread of [a, b, c, disabled, enabled]) await rpc.request('thread/delete', { threadId: thread.id });
  await writer.request('plugin/list', { all: true });
  assert.ok(await versionExists(first.plugin.root), 'browsing keeps the released old version');
  assert.ok(await versionExists(second.plugin.root), 'browsing keeps the released uninstalled version');
  // The current Native process can still own cached runtime resources after thread deletion.
  // Verify reclamation after the real reader has released its app-server lifetime.
  await stopReader(rpc);
  await collectRetiredVersions(second.plugin.id);
  assert.equal(await versionExists(first.plugin.root), false, 'uninstall maintenance reclaims the released old version');
  assert.equal(await versionExists(second.plugin.root), false, 'uninstall maintenance reclaims the released uninstalled version');
  // An async hook owns its version even after its originating thread is removed.
  await writeFile(resolve(source, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'version-demo', version: '3.0.0', hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', shell: 'bash', command: 'bash "${CLAUDE_PLUGIN_ROOT}/run.sh"', timeout: 30, async: true }] }] } }));
  await writeFile(resolve(source, 'payload.txt'), 'ASYNC_VERSION3');
  await writeFile(resolve(source, 'run.sh'), 'while [ ! -f release-async ]; do sleep 0.01; done\ncat "${CLAUDE_PLUGIN_ROOT}/payload.txt" > async-result\n');
  const freshReader = await connect('local', 'plugin-async-version-retention', workspace);
  assert.notEqual(freshReader.identity.sessionId, readerIdentity.sessionId, 'reconnect must start a fresh Native reader');
  rpc = freshReader.connection;
  const third = await writer.request('plugin/install', { path: source });
  const d = (await rpc.request('thread/start', {})).thread;
  await run(rpc, d.id, 'D starts detached hook');
  await writer.request('plugin/uninstall', { pluginId: third.plugin.id, purgeData: false });
  const e = (await rpc.request('thread/start', {})).thread;
  await rpc.request('thread/delete', { threadId: d.id });
  await collectRetiredVersions(third.plugin.id);
  assert.ok(await versionExists(third.plugin.root), 'uninstall maintenance must preserve the detached hook version');
  await writeFile(resolve(workspace, 'release-async'), 'go');
  await waitFor(async () => (await readFile(resolve(workspace, 'async-result'), 'utf8').catch(() => '')) === 'ASYNC_VERSION3', 10000, 'async hook reads retained support file', 50, context.abortSignal);
  await rpc.request('thread/delete', { threadId: e.id });
  await stopReader(rpc);
  await collectRetiredVersions(third.plugin.id);
  assert.equal(await versionExists(third.plugin.root), false, 'the detached hook version is reclaimed after completion and reader exit');
  return { oldVersionPreserved: true, asyncResourcesPreserved: true, independentAppServerWriter: true, newConversationUsesUpdate: true, disableIsSnapshotScoped: true, pluginRootContainsSpaces: true, ordinaryUninstallPreservesReaders: true, purgeWhileBusyRejected: true, readOnlyBrowsingPreservesReleasedVersions: true, versionsReclaimedAfterReaderExit: true };
});
