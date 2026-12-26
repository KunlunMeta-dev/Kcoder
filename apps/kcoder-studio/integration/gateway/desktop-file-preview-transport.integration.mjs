import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { requireExecutable, repoRoot, runIntegration } from '../../e2e/harness/run-context.mjs';

const managementFlags = {
  gatewaySharedThreadsV1: false, taskSourcesV1: false, threadRuntimeHandoffV1: false,
};

await runIntegration(import.meta.url, {
  testId: 'desktop-file-preview-transport',
  tier: 'full-integration',
  modelPolicy: 'Authenticated loopback Gateway with a real isolated Native file reader; no model calls.',
  budgets: { modelRequests: 0, wallClockMs: 45_000 },
}, async context => {
  const binary = await requireExecutable(
    process.env.KCODER_E2E_KCODER_BIN || join(repoRoot, 'target/debug/kcoder'),
    'Native file-preview app-server',
  );
  const root = context.pathInState('registered-workspace');
  const other = context.pathInState('unregistered-workspace');
  const content = '# 本机文档\n';
  const file = join(root, '中文 file.md');
  await mkdir(root, { mode: 0o700 });
  await mkdir(other, { mode: 0o700 });
  await writeFile(file, content);
  const outside = join(other, 'also-owned.md');
  await writeFile(outside, '# Other fixture\n');
  const gateway = await startGateway(context, {
    workspace: root,
    auth: true,
    kcoderBin: binary,
    env: { KCODER_STUDIO_DESKTOP_HOST: '1' },
  });
  const login = await fetch(new URL('/login', gateway.baseUrl), {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ token: gateway.authToken }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie?.startsWith('kcoder_studio_session='));
  context.registerSecret(cookie);
  const token = await waitForGatewayRpcToken(context, gateway, { headers: { Cookie: cookie } });
  const connect = async (label, { management = false, workspace, bearer = false } = {}) => {
    const url = new URL(gatewayRpcUrl(gateway, 'local', token));
    if (management) url.searchParams.set('nativeManagement', '1');
    if (workspace) url.searchParams.set('workspace', workspace);
    const headers = { Origin: gateway.baseUrl };
    if (bearer) headers.Authorization = `Bearer ${decodeURIComponent(cookie.split('=')[1])}`;
    else headers.Cookie = cookie;
    const rpc = await openRpc(url.href, { headers });
    context.addCleanup(label, () => closeRpcAndWait(rpc, label));
    const initialized = await initializeRpc(rpc, label, management ? managementFlags : undefined);
    assert.equal(initialized.capabilities.experimental.workspaceExternalFilePreviewV1, true);
    return rpc;
  };
  const ordinary = await connect('ordinary-cookie-task');
  assert.equal((await ordinary.request('runtime.workspaces.open', { workspacePath: root })).accepted, true);
  const locate = { command_key: 'workspace_external_file_locate', path: file };
  await assert.rejects(ordinary.request('device/execute', locate), /external_file_not_local/);
  const management = await connect('desktop-cookie-management', { management: true, workspace: root });
  const { stdout } = await management.request('device/execute', locate);
  assert.equal(stdout.root, root);
  assert.equal(stdout.relative, '中文 file.md');
  const result = await management.request('device/execute', {
    command_key: 'workspace_external_file_read',
    path: stdout.root,
    args: [stdout.rootIdentity, stdout.relative, 'text', '0'],
  });
  assert.equal(result.success, true);
  assert.equal(Buffer.from(result.stdout.contentBase64, 'base64').toString('utf8'), content);
  await assert.rejects(management.request('device/execute', {
    command_key: 'workspace_external_file_locate', path: outside,
  }), /external_file_outside_workspace/);
  await assert.rejects(management.request('device/execute', {
    command_key: 'workspace_read_text_file', path: file,
  }), /Native management transport cannot execute task commands/);

  const bearer = await connect('management-bearer', { management: true, bearer: true });
  await assert.rejects(bearer.request('device/execute', locate), /external_file_not_local/);
  const otherWorkspace = await connect('management-replaced-workspace', { management: true, workspace: other });
  await assert.rejects(otherWorkspace.request('device/execute', locate), /external_file_not_local/);
  return { registerReadAndScopeChecksPassed: true, modelCalls: 0 };
});
