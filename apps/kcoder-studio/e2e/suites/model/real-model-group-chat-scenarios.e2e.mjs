import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runE2E, requireExecutable } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { trustNativeFixtureWorkspace, writeNativeFixtureSettings } from '../../harness/native-fixture-settings.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../harness/real-model.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { startSourceDesktop } from '../../harness/source-desktop.mjs';
import { capturePageGatewayRpc, initializeRpc } from '../../harness/rpc.mjs';
import { groupScenarios } from './group-chat-plan/scenarios.mjs';
import { startWireRelay } from './group-chat-plan/wire-relay.mjs';
import { runRoom } from './group-chat-plan/room-session.mjs';
import { groupScenarioCredentialEnvironment, groupScenarioModelSelection, groupScenarioOutputLimit, groupScenarioProviderConfig } from './group-chat-plan/model-selection.mjs';

assert.equal(process.platform, 'win32', 'Actual Windows Native and Electron required');
assert.equal(process.env.KCODER_E2E_REAL_MODEL, '1', 'Explicit live-model consent required');
const selection = groupScenarioModelSelection(process.env);
const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'current Native with omitted-output support');
await requireExecutable(process.env.KCODER_E2E_ELECTRON_BIN, 'actual Electron');
await assertRendererBuildFresh();
const binarySha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
const selected = (process.env.KCODER_E2E_GROUP_SCENARIOS ?? groupScenarios.map(scene => scene.id).join(',')).split(',');
assert.ok(selected.length && new Set(selected).size === selected.length && selected.every(id => groupScenarios.some(scene => scene.id === id)));
const outcomes = [];
// Separate owned runs keep Native/profile/desktop cleanup authoritative for every scene.
for (const scene of groupScenarios.filter(scene => selected.includes(scene.id))) {
  try {
    const result = await runE2E(import.meta.url, { testId: `group-four-scenes-${scene.id}`,
      tier: 'manual-live', modelPolicy: 'real-model-required', retainSuccessLogs: true }, async context => {
      const { path: workspace } = await materializeWorkspace(context, scene.fixture);
      const provider = selection.provider;
      const approvedProfile = selection.kind === 'configured' ? selection.configDir : context.pathInState('approved-profile');
      if (selection.kind === 'keyless') {
        await mkdir(approvedProfile, { recursive: true, mode: 0o700 });
        await writeFile(resolve(approvedProfile, '.env'), '# Owned explicit keyless preflight.\n', { flag: 'wx', mode: 0o600 });
        await writeNativeFixtureSettings(context, 'approved-profile/settings.json', { active_provider: provider,
          max_retries: 0, providers: { [provider]: {
            api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: selection.endpoint,
            default_model: selection.model, context_window_tokens: 262144, max_output_tokens: 16384, output_headroom_tokens: 16384,
            capabilities: { text: true, tools: true, vision: false, reasoning: false, structured_output: false },
            discover_models: false, no_proxy: true,
          } } }, { binary, workspace });
      }
      const preflightEnvironment = {
        KCODER_E2E_REAL_MODEL: '1', KCODER_E2E_KCODER_BIN: binary, KCODER_CONFIG_DIR: approvedProfile,
        KCODER_E2E_ALLOW_INSECURE_REMOTE: process.env.KCODER_E2E_ALLOW_INSECURE_REMOTE,
      };
      const approved = await realModelPreflight(provider, { cwd: workspace,
        env: selection.kind === 'configured'
          ? { ...process.env, ...preflightEnvironment }
          : context.isolatedEnvironment(preflightEnvironment) });
      if (selection.kind === 'keyless') assert.equal(approved.providerConfig.authentication.mode, 'none');
      const model = approved.model;
      const wirePolicy = process.env.KCODER_E2E_GROUP_WIRE_POLICY ?? 'explicit';
      assert.ok(['explicit', 'profile', 'unbounded'].includes(wirePolicy), 'Unknown group wire policy');
      const outputTokens = wirePolicy === 'explicit' ? groupScenarioOutputLimit(approved, process.env.KCODER_E2E_GROUP_OUTPUT_TOKENS) : undefined;
      const relay = await startWireRelay(context, { upstream: approved.providerConfig.endpoint, models: [model],
        certificate: process.env.KCODER_E2E_GROUP_GATEWAY_CERT, profileWirePolicy: wirePolicy !== 'unbounded', outputTokens });
      const config = wirePolicy === 'profile' ? { ...approved.providerConfig, endpoint: relay.endpoint }
        : groupScenarioProviderConfig(approved, relay.endpoint, outputTokens);
      const credentialEnv = groupScenarioCredentialEnvironment(approved, process.env);
      const { configDir: profile } = await prepareIsolatedRealModelConfig(context, { ...approved, providerConfig: config }, {
        env: credentialEnv,
        ...(Object.keys(credentialEnv).length ? { credentialSource: 'environment-only' } : {}),
      });
      await writeNativeFixtureSettings(context, 'real-model-config/settings.json', { active_provider: provider, max_retries: 0,
        providers: { [provider]: config },
        group_chat: { enabled: true, auto_adopt_decisions: true, max_workers_per_provider: 4,
          bid_window_secs: 60, quiet_countdown_secs: 10, speak_timeout_secs: 600, proposal_timeout_secs: 1200,
          review_timeout_secs: 1200, ballot_timeout_secs: 600, draft_timeout_secs: 1800, audit_timeout_secs: 1200 },
      }, { binary, workspace });
      await trustNativeFixtureWorkspace(context, binary, workspace, profile);
      const servers = await context.writeStateJson('servers.json', [
        { id: 'local', label: scene.title, transport: 'local', runtime: 'kcoder', command: binary, workspace },
      ]);
      await context.writeArtifactJson('native-identity.json', { binarySha256, scene: scene.id });
      const { page } = await startSourceDesktop(context, { label: 'scene-electron', profile, servers, workspace,
        kcoderBin: binary, retireNativeScope: true, env: credentialEnv,
        // A real meeting may observe for 90 minutes; its owner must not expire after eight.
        // Functional RPC and phase deadlines stay unchanged.
        ownerLifetimeMs: 2 * 60 * 60_000 });
      const origin = new URL(page.url()).origin;
      const open = await capturePageGatewayRpc(context, page, { baseUrl: origin, wsUrl: origin.replace(/^http/, 'ws') });
      const connect = async label => {
        const rpc = await open(label);
        const initialized = await initializeRpc(rpc, label, { integrationScopeV1: true, groupChatSetupV1: true,
          groupChatRuntimeV1: true, groupChatArbitrationV1: true, groupChatDecisionPolicyV2: true });
        assert.equal(initialized.capabilities.experimental.groupChatDecisionPolicyV2, true);
        return rpc;
      };
      const meeting = await runRoom(context, { connect, scene, workspace, provider, model });
      // Owned state is removed during teardown. Retain only the Native actor's content-free stop diagnostics.
      const nativeLog = await readFile(resolve(profile, 'kcoder.log'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const stops = nativeLog.split(/\r?\n/).filter(line => line.includes('kcoder_group_runtime: group actor stopped before normal completion'));
      await context.writeArtifactJson('runtime-stops.json', stops.map(line => context.redactText(line)));
      await context.writeArtifactJson('wire-requests.json', relay.records);
      const requests = relay.records.filter(record => record.model);
      const report = { scene: scene.id, model, binarySha256, wirePolicy, outputTokens, ...meeting,
        requests: requests.length, outputLimitsOmitted: requests.every(record => !Object.keys(record.outputLimits).length),
        thinkingDisabled: requests.every(record => record.thinkingDisabled),
        limitation: 'Real Windows Native/Electron via RPC. No manual advancement or final confirmation. Incident narrative needs separate evidence review.' };
      await context.writeArtifactJson('report.json', report);
      assert.ok(requests.some(record => record.state === 'completed' && record.status === 200), 'Successful actual upstream calls required');
      if (wirePolicy === 'unbounded') assert.ok(report.outputLimitsOmitted && report.thinkingDisabled);
      if (wirePolicy === 'explicit') assert.ok(report.thinkingDisabled && requests.every(record =>
        Object.values(record.outputLimits).length === 1 && Object.values(record.outputLimits)[0] === outputTokens));
      assert.ok(meeting.flowPassed && meeting.transportHealthy && meeting.quality?.passed, meeting.failure ?? 'Meeting or scene quality failed');
      return report;
    });
    outcomes.push({ id: scene.id, passed: true, elapsedMs: result.elapsedMs });
  } catch (error) {
    outcomes.push({ id: scene.id, passed: false });
    console.error(`${scene.id}: ${error.message}`);
  }
}
console.log(JSON.stringify({ fourSceneOutcomes: outcomes }));
if (outcomes.some(result => !result.passed)) process.exitCode = 1;
