import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { appRoot, runE2E, waitFor } from '../../harness/run-context.mjs';
import { readWindowsCurrentIdentity } from '../../../src/windows-current-identity.mjs';
import { windowsShortProfile } from '../../harness/windows-short-profile.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../harness/gateway.mjs';

// Runs in a dedicated Windows logon session. It never attaches to a user's installed window.
await runE2E(import.meta.url, {
  testId: 'windows-workbench-accessibility-and-conversation',
  tier: 'manual-live',
  modelPolicy: 'Windows Electron, real Studio renderer and local Gateway. No external provider or desktop input.',
}, async context => {
  const electron = process.env.KCODER_E2E_ELECTRON_BIN;
  const binary = process.env.KCODER_E2E_KCODER_BIN;
  if (process.platform !== 'win32' || !electron || !binary || !isAbsolute(electron) || !isAbsolute(binary)) {
    throw new Error('UNMET_PREREQUISITE: Windows with owned Electron and KCoder binaries required');
  }
  const state = await windowsShortProfile(context);
  const workspace = resolve(state, 'workspace');
  const config = resolve(state, 'config');
  const profile = resolve(state, 'profile');
  const roaming = resolve(state, 'Roaming');
  const local = resolve(state, 'Local');
  for (const directory of [workspace, profile, config, roaming, local]) await mkdir(directory, { recursive: true });
  const model = await startApprovalModelFixture(context, {
    textOnly: true, textOnlyResponse: () => 'WINDOWS_FUNCTIONAL_REPLY',
  });
  const settingsFile = await context.writeStateJson('settings.json', {
    active_provider: 'fixture', max_retries: 0, credential_store: 'file',
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'fixture', discover_models: false, context_window_tokens: 64000,
      output_headroom_tokens: 1024, max_output_tokens: 1024, no_proxy: true } },
  });
  const serversFile = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Local test', transport: 'local', command: binary, workspace, settingsFile },
  ]);
  // Native reads the Windows Known Folder to validate the Gateway's home.
  // Keep the same identity without sharing any of its storage roots.
  const { userProfile } = await readWindowsCurrentIdentity();
  const env = {
    USERPROFILE: userProfile, HOME: userProfile, APPDATA: roaming, LOCALAPPDATA: local,
    KCODER_CONFIG_DIR: config, KCODER_HOME: config, KCODER_CACHE_DIR: resolve(state, 'cache'),
    KCODER_STUDIO_DATA_DIR: resolve(state, 'gateway'), KCODER_STUDIO_DESKTOP_USER_DATA_DIR: profile,
  };
  const gatewayRoot = process.env.KCODER_E2E_GATEWAY_ROOT;
  if (gatewayRoot) {
    assert.ok(isAbsolute(gatewayRoot), 'Expected an absolute Studio application directory');
    const desktopData = resolve(state, 'desktop-entry');
    await mkdir(desktopData);
    const host = context.spawnOwned('desktop-entry', electron, [
      '--user-data-dir=' + desktopData, resolve(gatewayRoot, 'desktop/main.mjs'),
    ], { cwd: gatewayRoot, env: context.isolatedEnvironment({
      ...env, ELECTRON_RUN_AS_NODE: '', KCODER_STUDIO_KCODER_BIN: binary,
      KCODER_STUDIO_WEB_ROOT: process.env.KCODER_E2E_RENDERER_ROOT,
      KCODER_STUDIO_MOBILE_WEB_ROOT: resolve(gatewayRoot, 'mobile/dist'),
      KCODER_STUDIO_WORKSPACE: workspace, KCODER_STUDIO_SERVERS_FILE: serversFile,
      KCODER_STUDIO_DESKTOP_USER_DATA_DIR: desktopData, KCODER_STUDIO_DATA_DIR: resolve(state, 'desktop-gateway'),
      KCODER_E2E_PROCESS_SUPERVISOR_BIN: process.env.KCODER_E2E_PROCESS_SUPERVISOR_BIN,
      KCODER_STUDIO_DESKTOP_SMOKE_MS: '1800', KCODER_TRAINING_UPLOAD_URL: 'disabled-for-test',
    }) });
    let events = '';
    host.stdout.on('data', bytes => { events = (events + bytes).slice(-12000); });
    await waitFor(() => host.exitCode !== null, 90000, 'owned desktop startup and graceful shutdown', 150, context.abortSignal);
    assert.equal(host.exitCode, 0, 'the owned Studio entry must exit cleanly');
    assert.match(events, /KCODER_STARTUP_WINDOW workbench [0-9]+ 1/);
    const ready = events.match(/KCoder Studio desktop ready: http:\/\/127\.0\.0\.1:(\d+)/);
    assert.ok(ready, 'Expected a ready workbench on the owned loopback Gateway');
    context.registerPort('desktop-entry', Number(ready[1]));
  }
  const gateway = await startGateway(context, { workspace, gatewayRoot, kcoderBin: binary, serversFile,
    env: { ...env, KCODER_STUDIO_WEB_ROOT: process.env.KCODER_E2E_RENDERER_ROOT || resolve(appRoot, 'renderer/dist') } });
  await waitForGatewayRpcToken(context, gateway);
  const output = context.pathInState('workbench.json');
  const child = context.spawnOwned('electron-uia', electron, [
    '--user-data-dir=' + profile, resolve(appRoot, 'e2e/harness/windows-feedback-host.mjs'),
  ], { cwd: workspace, env: context.isolatedEnvironment({ ...env, NODE_ENV: 'test',
    KCODER_FEEDBACK_URL: gateway.baseUrl, KCODER_FEEDBACK_PROFILE: profile,
    KCODER_FEEDBACK_RESULT: output,
  }) });
  const report = await waitFor(async () => {
    const text = await readFile(output, 'utf8').catch(() => null);
    if (text) return JSON.parse(text);
    if (child.exitCode !== null) throw new Error('Windows test host stopped without a receipt');
  }, 150000, 'Windows UIA and conversation receipt', 150, context.abortSignal);
  await context.writeArtifactJson('workbench.json', report);
  assert.equal(report.error, undefined, report.error);
  await waitFor(() => child.exitCode !== null, 20000, 'Windows test host exit');
  assert.equal(child.exitCode, 0);
  assert.equal(report.startupOverlayClosed, true);
  assert.equal(report.restored, true);
  assert.equal(report.minimized, true);
  assert.equal(report.accessibility, true);
  assert.equal(report.crashes, 0);
  assert.equal(report.reply, true);
  assert.equal(model.requests.filter(request => JSON.stringify(request.messages).includes('WINDOWS_OWNED_PROMPT')).length, 1);
  for (const stage of ['initial', 'restored', 'afterNavigation', 'afterReply']) {
    const snapshot = report.automation[stage];
    assert.ok(snapshot && snapshot.buttons > 0 && snapshot.editable > 0,
      'Windows UI Automation must expose controls at ' + stage);
  }
  return { restored: true, accessible: true, reply: true };
});
