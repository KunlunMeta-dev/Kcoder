import assert from 'node:assert/strict';
import { isAbsolute, join } from 'node:path';
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs';
import { verifyGroupPreview } from '../../../desktop/package-group-preview.mjs';
import { runE2E } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { writeNativeFixtureSettings } from '../../harness/native-fixture-settings.mjs';
import { startSourceDesktop } from '../../harness/source-desktop.mjs';
import { initializeRpc, openPageGatewayRpc } from '../../harness/rpc.mjs';

const root = process.env.KCODER_E2E_PORTABLE_PREVIEW_ROOT;
assert.ok(process.platform === 'win32' && root && isAbsolute(root), 'An explicit actual Windows portable preview is required');

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-portable-preview', tier: 'manual-live', retainSuccessLogs: true,
  modelPolicy: 'Actual packaged preview files in Windows Electron and Native; startup and empty room list only, no model inference or NSIS installation claim',
}, async context => {
  const verified = await verifyGroupPreview(root, process.env.KCODER_E2E_PORTABLE_PREVIEW_MANIFEST_SHA256);
  const binary = join(root, 'bin/kcoder.exe');
  process.env.KCODER_E2E_ELECTRON_BIN = join(root, 'electron/electron.exe');
  process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN = join(root, 'bin/kcoder-process-supervisor.exe');
  const { path: workspace } = await materializeWorkspace(context, 'git-history', { instanceId: 'preview' });
  const profile = context.pathInState('profile');
  await writeNativeFixtureSettings(context, 'profile/settings.json', {
    active_provider: 'preview-fixture', model: 'preview-fixture', max_retries: 0,
    group_chat: { enabled: true },
    providers: { 'preview-fixture': { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: 'http://127.0.0.1:1/v1', default_model: 'preview-fixture', discover_models: false,
      context_window_tokens: 128000, max_output_tokens: 4096, output_headroom_tokens: 4096 } },
  }, { binary, workspace });
  await context.writeStateJson('profile/trusted-folders.json', { trusted: [workspace], never: [] });
  const servers = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Owned portable preview', transport: 'local', runtime: 'kcoder', command: binary, workspace },
  ]);
  const { page } = await startSourceDesktop(context, { label: 'portable-preview', profile, servers, workspace,
    sourceAppRoot: join(root, 'apps/kcoder-studio'), kcoderBin: binary,
    rendererRoot: join(root, 'apps/kcoder-studio/renderer/dist'), retireNativeScope: true });
  const navigation = page.getByTestId('desktop-sidebar').getByTestId('group-chat-button');
  await expect(navigation).toBeVisible({ timeout: 90000 });
  await navigation.click();
  await expect(page.getByTestId('group-chat-workspace')).toBeVisible();
  const origin = new URL(page.url()).origin;
  const rpc = await openPageGatewayRpc(context, page,
    { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') }, 'portable-preview-observer');
  const initialized = await initializeRpc(rpc, 'portable-preview-observer', {
    integrationScopeV1: true, groupChatSetupV1: true, groupChatListV1: true, groupChatRuntimeV1: true,
  });
  assert.equal(initialized.capabilities.experimental.groupChatRuntimeV1, true);
  assert.equal(initialized.capabilities.experimental.groupChatListV1, true);
  assert.deepEqual((await rpc.request('group/list', {}, 15000)).rooms, []);
  await page.screenshot({ path: context.pathInArtifacts('portable-preview.png') });
  const report = { actualWindowsElectron: true, actualNative: true, packagedFilesVerified: verified.files,
    nativeSourceTree: verified.build.nativeRuntimeBuild.sourceTree, nativeSha256: verified.build.nativeRuntimeBuild.sha256,
    manifestSha256: verified.manifestSha256, isolatedProfile: true, modelInference: false,
    nsisInstallationAcceptance: false, fullR6Acceptance: false };
  await context.writeArtifactJson('portable-preview-result.json', report);
  return report;
});
