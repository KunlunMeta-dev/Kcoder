import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { skillCases } from "../../integration/model/tool-matrix-skills.mjs";
import { selectSuites, suiteEnvironmentNames, suiteTimeoutMs } from "./runner-options.mjs";
import { matrixCases, selectToolUsabilityCase } from "./tool-usability-cases.mjs";

test('Windows workbench verification receives the selected staged host and isolated output', () => {
  const env = suiteEnvironmentNames('suites/browser/windows-feedback.e2e.mjs');
  for (const name of ['KCODER_E2E_KCODER_BIN', 'KCODER_E2E_ELECTRON_BIN', 'KCODER_E2E_PROCESS_SUPERVISOR_BIN',
    'KCODER_E2E_RENDERER_ROOT', 'KCODER_E2E_GATEWAY_ROOT', 'KCODER_E2E_OUTPUT_ROOT']) assert.ok(env.includes(name), name);
  assert.ok(!env.includes('KCODER_CONFIG_DIR'));
});

test('task viewers using the Gateway automation bridge can select the test renderer', () => {
  for (const suite of ['task-member-exact-readonly', 'task-capability-scope-records-native']) {
    assert.ok(suiteEnvironmentNames(`suites/browser/${suite}.e2e.mjs`).includes('KCODER_E2E_RENDERER_ROOT'));
  }
});

test("desktop renewal and evolution checks accept their pinned local executables", () => {
  const renewal = suiteEnvironmentNames("suites/browser/desktop-session-renewal.e2e.mjs");
  assert.ok(renewal.includes("KCODER_E2E_ELECTRON_BIN"));
  for (const name of ["evolution-memory-restart", "evolution-skill-rollout"]) {
    const suite = "../integration/gateway/" + name + ".integration.mjs";
    assert.deepEqual(selectSuites([suite], ["--suite", name], {}), [suite]);
    const names = suiteEnvironmentNames(suite);
    assert.ok(names.includes("KCODER_E2E_KCODER_BIN"));
    assert.ok(names.includes("KCODER_E2E_KCODER_BIN_SHA256"));
    assert.ok(!names.includes("KCODER_E2E_REAL_MODEL"));
  }
});

test("small-asset migration has time for both scales and honors explicit shorter deadlines", () => {
  const suite = "suites/browser/migration-large-history.e2e.mjs";
  const small = { KCODER_E2E_MIGRATION_PERF_CASE: "small-assets" };
  assert.equal(suiteTimeoutMs(suite, small), 32 * 60_000);
  assert.equal(suiteTimeoutMs(suite, { ...small, KCODER_E2E_SUITE_TIMEOUT_MS: "5000" }), 5000);
  assert.equal(suiteTimeoutMs(suite, {}), 20 * 60_000);
  assert.equal(suiteTimeoutMs("suites/browser/desktop-request-cost.e2e.mjs", small), 20 * 60_000);
});

test("explicit variant labels pass through the normal runner environment", () => {
  for (const suite of ["suites/gateway/auth.e2e.mjs", "../integration/model/real-model-task.integration.mjs"]) {
    assert.ok(suiteEnvironmentNames(suite).includes("KCODER_E2E_VARIANT_ID"));
  }
});

test('desktop request-cost suite receives its Native resource root only', () => {
  const suite = 'suites/browser/desktop-request-cost.e2e.mjs';
  assert.ok(suiteEnvironmentNames(suite).includes('KCODER_TARGET_DIR'));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes('KCODER_TARGET_DIR'), false);
});

test('subagent stream-rate uses the exact candidate inputs without rebuilding shared products', async () => {
  const suite = 'suites/browser/subagent-stream-rate.e2e.mjs';
  for (const name of ['KCODER_E2E_RENDERER_ROOT', 'KCODER_TARGET_DIR', 'KCODER_E2E_SUBAGENT_STREAM_PROFILE',
    'KCODER_E2E_CLI_SHA256', 'KCODER_E2E_CLI_SOURCE_REVISION']) {
    assert.ok(suiteEnvironmentNames(suite).includes(name));
    assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(name), false);
  }
  const { prepareSuiteArtifacts } = await import('../run-all.mjs');
  await prepareSuiteArtifacts([suite], {
    environment: { KCODER_E2E_KCODER_BIN: '/owned/native', KCODER_E2E_RENDERER_ROOT: '/owned/renderer' },
    run: async () => assert.fail('Pinned stream-rate acceptance must not rebuild another candidate'),
  });
});

test('background peer reply and conversation use the owned Gateway integration suites', async () => {
  const { registeredSuites, modelIndependentSuites } = await import('../suite-registry.mjs');
  for (const suffix of ['peer-background-reply', 'peer-background-conversation']) {
    const suite = `../integration/gateway/${suffix}.integration.mjs`;
    assert.deepEqual(selectSuites(registeredSuites, ['--suite', suffix]), [suite]);
    assert.ok(modelIndependentSuites.includes(suite));
    for (const name of ['KCODER_E2E_KCODER_BIN', 'KCODER_E2E_RENDERER_ROOT', 'KCODER_E2E_GATEWAY_ROOT']) {
      assert.ok(suiteEnvironmentNames(suite).includes(name));
    }
  }
});

test("cached-session preview is explicitly selectable as manual-live and receives only its review inputs", async () => {
  const suite = "suites/mobile/mobile-cached-session-preview.e2e.mjs";
  const { registeredSuites, manualLiveSuites, modelIndependentSuites, smokeSuites } = await import("../suite-registry.mjs");
  assert.deepEqual(selectSuites(registeredSuites, ["--suite", "mobile-cached-session-preview"]), [suite]);
  assert.ok(manualLiveSuites.includes(suite));
  assert.equal(modelIndependentSuites.includes(suite), false);
  assert.equal(smokeSuites.includes(suite), false);
  const inputs = ["KCODER_E2E_CACHE_FIXTURE_RUN_ROOT", "KCODER_CACHE_FIXTURE_ORIGIN", "KCODER_CACHE_FIXTURE_PREFIX"];
  for (const input of inputs) assert.ok(suiteEnvironmentNames(suite).includes(input));
  assert.ok(inputs.every(input => !suiteEnvironmentNames("../integration/mobile/mobile-web-smoke.integration.mjs").includes(input)));
});

test('real-model peer reply requires explicit model consent', async () => {
  const suite = '../integration/model/real-model-peer-reply.integration.mjs';
  const { registeredSuites, realModelSuites, modelIndependentSuites } = await import('../suite-registry.mjs');
  assert.ok(realModelSuites.includes(suite));
  assert.equal(modelIndependentSuites.includes(suite), false);
  assert.throws(() => selectSuites(registeredSuites, ['--suite', 'real-model-peer-reply'], {}), /--real-model/);
  assert.throws(() => selectSuites(registeredSuites, ['--real-model', '--suite', 'real-model-peer-reply'], {}), /KCODER_E2E_REAL_MODEL/);
  assert.deepEqual(selectSuites(registeredSuites, ['--real-model', '--suite', 'real-model-peer-reply'],
    { KCODER_E2E_REAL_MODEL: '1' }), [suite]);
  for (const name of ['KCODER_E2E_REAL_MODEL', 'KCODER_E2E_MODEL_PROFILE', 'KCODER_CONFIG_DIR', 'KCODER_E2E_KCODER_BIN'])
    assert.ok(suiteEnvironmentNames(suite).includes(name));
});

test('only the opted-in Knowledge Hub scenario inherits deployed server credentials', async () => {
  const selected = '../integration/model/real-model-knowledge-hub.integration.mjs';
  const enabled = { KCODER_E2E_REAL_MODEL: '1', KCODER_E2E_LIVE_KNOWLEDGE: '1' };
  const { registeredSuites } = await import('../suite-registry.mjs');
  assert.deepEqual(selectSuites(registeredSuites, ['--real-model', '--suite', 'real-model-knowledge-hub'], enabled), [selected]);
  for (const name of ['KH_LIVE_USER', 'KH_LIVE_PASSWORD']) {
    assert.ok(suiteEnvironmentNames(selected, enabled).includes(name));
    assert.ok(!suiteEnvironmentNames(selected, { KCODER_E2E_REAL_MODEL: '1' }).includes(name));
    assert.ok(!suiteEnvironmentNames('../integration/model/real-model-peer-reply.integration.mjs', enabled).includes(name));
  }
});

test('Windows peer authorization runs only an explicit native artifact and bypasses unrelated builds', async () => {
  const suite = '../integration/gateway/windows-peer-authorization.integration.mjs';
  const { registeredSuites, manualLiveSuites, modelIndependentSuites, smokeSuites } = await import('../suite-registry.mjs');
  assert.deepEqual(selectSuites(registeredSuites, ['--suite', 'windows-peer-authorization']), [suite]);
  assert.ok(manualLiveSuites.includes(suite));
  assert.equal(modelIndependentSuites.includes(suite), false);
  assert.equal(smokeSuites.includes(suite), false);
  for (const name of ['KCODER_E2E_WINDOWS_PEER_AUTH_CASE', 'KCODER_E2E_WINDOWS_NATIVE_TEST_BIN',
    'KCODER_E2E_WINDOWS_NATIVE_TEST_SHA256', 'KCODER_E2E_WINDOWS_NATIVE_SOURCE_SHA256',
    'KCODER_E2E_WINDOWS_NATIVE_EXPECTED_COMMIT', 'KCODER_E2E_WINDOWS_NATIVE_EXPECTED_DIRTY']) {
    assert.ok(suiteEnvironmentNames(suite).includes(name));
    assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(name), false);
  }
  const { prepareSuiteArtifacts } = await import('../run-all.mjs');
  await prepareSuiteArtifacts([suite], { run: async () => assert.fail('Exact Windows libtest must not rebuild unrelated products') });
});

test('packaged renderer boot uses only pinned artifact inputs and bypasses unrelated preparation', async () => {
  const suite = 'suites/browser/packaged-renderer-boot.e2e.mjs';
  const { registeredSuites, manualLiveSuites, modelIndependentSuites, smokeSuites } = await import('../suite-registry.mjs');
  assert.deepEqual(selectSuites(registeredSuites, ['--suite', 'packaged-renderer-boot']), [suite]);
  assert.ok(manualLiveSuites.includes(suite));
  assert.equal(modelIndependentSuites.includes(suite), false); assert.equal(smokeSuites.includes(suite), false);
  for (const name of ['KCODER_E2E_PACKAGED_RESOURCES', 'KCODER_E2E_RENDERER_INDEX_SHA256',
    'KCODER_E2E_RENDERER_ROOT', 'KCODER_E2E_CANDIDATE_RENDERER_ROOT']) {
    assert.ok(suiteEnvironmentNames(suite).includes(name));
    assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(name), false);
  }
  const { prepareSuiteArtifacts } = await import('../run-all.mjs');
  await prepareSuiteArtifacts([suite], { run: async () => assert.fail('Frozen artifact boot must not run Cargo, TSC, Vite or export') });
});

test('owned native search suites forward only their explicit frozen fixture identity', () => {
  for (const suite of ['suites/browser/web-search-positive-native.e2e.mjs',
    '../integration/gateway/web-search-native-faults.integration.mjs', '../integration/gateway/web-search-native-policy-revoke.integration.mjs']) {
    const names = suiteEnvironmentNames(suite);
    for (const name of ['KCODER_E2E_SEARCH_NATIVE_BIN','KCODER_E2E_SEARCH_NATIVE_SHA256','KCODER_E2E_SEARCH_NATIVE_CHECKPOINT'])
      assert.ok(names.includes(name));
  }
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes('KCODER_E2E_SEARCH_NATIVE_BIN'),false);
});

test('KWorker conversation lifecycle receives its pinned CLI, renderer and owned scratch base only', () => {
  const suite = 'suites/browser/kworker-conversation-lifecycle.e2e.mjs';
  for (const name of ['KCODER_E2E_KCODER_BIN_SHA256', 'KCODER_E2E_RENDERER_ROOT', 'KCODER_E2E_NATIVE_SERVICE_SCRATCH_BASE', 'KCODER_E2E_HOME_COMPOSER_ONLY']) {
    assert.ok(suiteEnvironmentNames(suite).includes(name));
    assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(name), false);
  }
});

test('original parent interactions accept an isolated automation renderer and result directory', async () => {
  const suite = 'suites/browser/task-parent-interactions-native.e2e.mjs';
  const names = suiteEnvironmentNames(suite);
  assert.ok(names.includes('KCODER_E2E_RENDERER_ROOT'));
  assert.ok(names.includes('KCODER_E2E_OUTPUT_ROOT'));
  assert.ok(!names.includes('KCODER_E2E_NATIVE_SERVICE_SCRATCH_BASE'));
  const { prepareSuiteArtifacts } = await import('../run-all.mjs');
  await prepareSuiteArtifacts([suite], {
    environment: { KCODER_E2E_KCODER_BIN: '/owned/native', KCODER_E2E_RENDERER_ROOT: '/owned/automation-renderer' },
    run: async () => assert.fail('Pinned parent interaction inputs must not trigger the production renderer build'),
  });
});
import { manualLiveSuites, modelIndependentSuites } from "../suite-registry.mjs";

test('independent channels use ordinary tasks and retired Native SDK suites stay unregistered', () => {
  assert.ok(modelIndependentSuites.includes('../integration/gateway/independent-channel-task.integration.mjs'));
  for (const retired of ['native-channel-task-protocol', 'native-channel-ui-peer-protocol', 'native-channel-windows-scope',
    'native-channel-directory', 'native-channel-gateway-owner', 'native-channel-weixin-context-recovery']) {
    const suite = `suites/gateway/${retired}.e2e.mjs`;
    assert.equal(modelIndependentSuites.includes(suite), false);
    assert.equal(manualLiveSuites.includes(suite), false);
  }
  assert.equal(modelIndependentSuites.includes('suites/browser/feishu-bound-task-live-process.e2e.mjs'), false);
  for (const name of ['KCODER_E2E_CHANNEL_TASK_TEST_BIN', 'KCODER_E2E_NATIVE_CHANNEL_PROTOCOL_CASE'])
    assert.equal(suiteEnvironmentNames('../integration/gateway/independent-channel-task.integration.mjs').includes(name), false);
});

test('pinned startup comparisons require explicit selection and preserve their input identity', () => {
  const suites = [
    '../integration/browser/web-startup-baseline-zero-business.integration.mjs',
    '../integration/browser/web-startup-current-zero-business.integration.mjs',
  ];
  for (const suite of suites) {
    assert.ok(manualLiveSuites.includes(suite));
    assert.equal(modelIndependentSuites.includes(suite), false);
    const names = suiteEnvironmentNames(suite);
    for (const name of ['KCODER_E2E_STARTUP_BIN', 'KCODER_E2E_STARTUP_SHA256', 'KCODER_E2E_RENDERER_ROOT'])
      assert.ok(names.includes(name));
  }
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes('KCODER_E2E_STARTUP_BIN'), false);
});

test('draft model discovery stays in the existing provider settings suite', () => {
  const flag = 'KCODER_E2E_PROVIDER_DISCOVERY_ONLY';
  assert.ok(suiteEnvironmentNames('suites/browser/provider-settings-persistence.e2e.mjs').includes(flag));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
});

test('reviewed Agent adaptation stays in registered Web migration suites with pinned Native and Mobile sources', () => {
  const flag = 'KCODER_E2E_MIGRATION_AGENT_ADAPTATION_ONLY';
  for (const suite of ['suites/browser/migration.e2e.mjs', 'suites/mobile/migration.e2e.mjs']) {
    const names = suiteEnvironmentNames(suite);
    assert.ok(names.includes(flag));
    assert.ok(names.includes('KCODER_E2E_KCODER_BIN_SHA256'));
  }
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
  assert.ok(suiteEnvironmentNames('suites/mobile/migration.e2e.mjs').includes('KCODER_E2E_MOBILE_SOURCE_ROOT'));
});

test('terminal private acceptance remains in the registered terminal suite with pinned Native identity', () => {
  const flag = 'KCODER_E2E_MIGRATION_TERMINAL_PRIVATE_ONLY';
  const names = suiteEnvironmentNames('../integration/gateway/migration-terminal-transfer.integration.mjs');
  assert.ok(names.includes(flag)); assert.ok(names.includes('KCODER_E2E_KCODER_BIN_SHA256'));
  for (const suite of ['suites/browser/migration.e2e.mjs', 'suites/mobile/migration.e2e.mjs', 'suites/gateway/auth.e2e.mjs'])
    assert.equal(suiteEnvironmentNames(suite).includes(flag), false);
});

test('project MCP acceptance stays scoped to the registered two Web migration clients', () => {
  const flag = 'KCODER_E2E_MIGRATION_PROJECT_MCP_ONLY';
  for (const suite of ['suites/browser/migration.e2e.mjs', 'suites/mobile/migration.e2e.mjs']) assert.ok(suiteEnvironmentNames(suite).includes(flag));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
});

test('scoped-instruction acceptance stays in registered migration clients and terminal and pins Native identity', () => {
  const flag = 'KCODER_E2E_MIGRATION_INSTRUCTIONS_ONLY';
  for (const suite of ['suites/mobile/migration.e2e.mjs', 'suites/browser/migration.e2e.mjs', '../integration/gateway/migration-terminal-transfer.integration.mjs']) {
    assert.ok(suiteEnvironmentNames(suite).includes(flag));
    assert.ok(suiteEnvironmentNames(suite).includes('KCODER_E2E_KCODER_BIN_SHA256'));
  }
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
});

test('family-index acceptance is scoped to the two existing migration suites only', () => {
  const flag = 'KCODER_E2E_MIGRATION_HISTORY_FAMILIES_ONLY';
  assert.ok(suiteEnvironmentNames('suites/mobile/migration.e2e.mjs').includes(flag));
  assert.ok(suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes(flag));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
});

const suites = [
  "suites/gateway/auth.e2e.mjs",
  "suites/browser/ssh.e2e.mjs",
  "../integration/model/real-model-task.integration.mjs",
  "suites/model/real-model-image-attachment.e2e.mjs",
];

test('uploaded-plugin acceptance uses only the registered two Web migration suites and pins Native', () => {
  const flag = 'KCODER_E2E_MIGRATION_UPLOADED_PLUGINS_ONLY';
  for (const suite of ['suites/mobile/migration.e2e.mjs', 'suites/browser/migration.e2e.mjs']) {
    assert.ok(suiteEnvironmentNames(suite).includes(flag));
    assert.ok(suiteEnvironmentNames(suite).includes('KCODER_E2E_KCODER_BIN_SHA256'));
  }
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
  assert.ok(suiteEnvironmentNames('suites/mobile/migration.e2e.mjs').includes('KCODER_E2E_MIGRATION_MOBILE_ARCHIVE'));
  assert.ok(!suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes('KCODER_E2E_MIGRATION_MOBILE_ARCHIVE'));
  assert.ok(suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes('KCODER_E2E_RENDERER_ROOT'));
});

test("the explicit history-source boundary reaches only the registered browser migration suite", () => {
  const flag = "KCODER_E2E_MIGRATION_HISTORY_SOURCE_ONLY";
  assert.ok(suiteEnvironmentNames("suites/browser/migration.e2e.mjs").includes(flag));
  assert.equal(suiteEnvironmentNames("suites/mobile/migration.e2e.mjs").includes(flag), false);
  assert.equal(suiteEnvironmentNames("suites/browser/ssh.e2e.mjs").includes(flag), false);
});

test("the Mobile directory-consumer boundary does not affect unrelated registered suites", () => {
  const flag = "KCODER_E2E_MIGRATION_SOURCE_DIRECTORY_ONLY";
  assert.ok(suiteEnvironmentNames("suites/mobile/migration.e2e.mjs").includes(flag));
  assert.equal(suiteEnvironmentNames("suites/browser/migration.e2e.mjs").includes(flag), false);
  assert.equal(suiteEnvironmentNames("suites/browser/ssh.e2e.mjs").includes(flag), false);
});

test('the private-credential boundary is confined to the two registered migration Web suites', () => {
  const flag = 'KCODER_E2E_MIGRATION_PRIVATE_CREDENTIALS_ONLY';
  assert.ok(suiteEnvironmentNames('suites/mobile/migration.e2e.mjs').includes(flag));
  assert.ok(suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes(flag));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
  assert.ok(suiteEnvironmentNames('suites/mobile/migration.e2e.mjs').includes('KCODER_E2E_MOBILE_SOURCE_ROOT'));
  assert.equal(suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes('KCODER_E2E_MOBILE_SOURCE_ROOT'), false);
});

test("Windows archive retention forwards its explicit frozen native scope only to that suite", () => {
  const suite = "../integration/gateway/windows-archive-retention.integration.mjs";
  const names = suiteEnvironmentNames(suite);
  for (const key of ["KCODER_E2E_WINDOWS_NATIVE_LIBTEST", "KCODER_E2E_WINDOWS_NATIVE_TEST_BIN", "KCODER_E2E_WINDOWS_NATIVE_TEST_SHA256", "KCODER_E2E_WINDOWS_NATIVE_SOURCE_SHA256", "KCODER_E2E_WINDOWS_NATIVE_EXPECTED_COMMIT", "KCODER_E2E_WINDOWS_RETENTION_SCOPE"]) assert.ok(names.includes(key));
  assert.equal(suiteEnvironmentNames("../integration/gateway/windows-plugin-migration.integration.mjs").includes("KCODER_E2E_WINDOWS_RETENTION_SCOPE"), false);
  assert.equal(names.includes("KCODER_E2E_WINDOWS_NATIVE_RUST_MIN_STACK"), false);
});

test('Windows read path modes are forwarded only for the two explicit registered read subscopes', () => {
  const suite = '../integration/gateway/windows-archive-retention.integration.mjs', flag = 'KCODER_E2E_WINDOWS_READ_PATH_MODE';
  for (const scope of ['read-tools', 'read-engine']) assert.ok(suiteEnvironmentNames(suite, { KCODER_E2E_WINDOWS_RETENTION_SCOPE: scope }).includes(flag));
  for (const scope of [undefined, 'config', 'private-credentials', 'uploaded-product']) assert.equal(suiteEnvironmentNames(suite, { KCODER_E2E_WINDOWS_RETENTION_SCOPE: scope }).includes(flag), false);
  assert.equal(suiteEnvironmentNames('../integration/gateway/windows-cross-host-source.integration.mjs', { KCODER_E2E_WINDOWS_RETENTION_SCOPE: 'read-tools' }).includes(flag), false);
});

test("bare runner stays model-independent even when the environment remains authorized", () => {
  assert.deepEqual(
    selectSuites(suites, [], { KCODER_E2E_REAL_MODEL: "1" }),
    suites.slice(0, 2),
  );
});

test("managed browser staging is an explicit option only for the workspace browser suite", () => {
  const flag = "KCODER_E2E_MANAGED_CHROMIUM";
  assert.ok(
    suiteEnvironmentNames(
      "suites/browser/right-workspace-multitool.e2e.mjs",
    ).includes(flag),
  );
  assert.equal(
    suiteEnvironmentNames("suites/browser/ssh-browser.e2e.mjs").includes(flag),
    false,
  );
});

test("Canva live registration consent is forwarded only to its explicit suite", () => {
  const flag = "KCODER_E2E_CANVA_LIVE";
  assert.ok(
    suiteEnvironmentNames(
      "../integration/gateway/canva-oauth-discovery.integration.mjs",
    ).includes(flag),
  );
  assert.equal(
    suiteEnvironmentNames("../integration/gateway/mcp-oauth.integration.mjs").includes(flag),
    false,
  );
});

test("Provider retry Mac Electron opt-in is forwarded only to its browser suite", () => {
  const flag = "KCODER_E2E_PROVIDER_RETRY_MAC_ELECTRON";
  const suite = "suites/browser/provider-retry-feedback.e2e.mjs";
  const forwarded = suiteEnvironmentNames(suite);
  assert.ok(forwarded.includes(flag));
  for (const name of ["HOME", "SSH_AUTH_SOCK", "SSH_AGENT_PID"]) {
    assert.ok(forwarded.includes(name), `${name} is required for the explicit Mac SSH target`);
    assert.equal(
      suiteEnvironmentNames("suites/browser/ssh-browser.e2e.mjs").includes(name),
      false,
      `${name} must not be forwarded to unrelated suites`,
    );
  }
  assert.equal(suiteEnvironmentNames("suites/browser/ssh-browser.e2e.mjs").includes(flag), false);
});

test("repeated-text recovery receives only its pinned Mobile export inputs", () => {
  const suite = "../integration/mobile/mobile-qa-repeated-text-attachment-recovery.integration.mjs";
  const pins = [
    "KCODER_E2E_REPEATED_TEXT_MOBILE_MANIFEST",
    "KCODER_E2E_REPEATED_TEXT_SOURCE_TREE_SHA256",
    "KCODER_E2E_REPEATED_TEXT_MANIFEST_SHA256",
    "KCODER_E2E_REPEATED_TEXT_BUNDLE_SHA256",
  ];
  const names = suiteEnvironmentNames(suite);
  for (const pin of pins) assert.ok(names.includes(pin), `${pin} must reach its suite`);
  assert.ok(
    pins.every((pin) => !suiteEnvironmentNames("../integration/mobile/mobile-qa-empty-thread-lifecycle.integration.mjs").includes(pin)),
    "frozen export pins must not be forwarded to unrelated mobile suites",
  );
});

test("caller-pinned Mobile cache gates receive only their required archive and Rust pins", () => {
  const suites = [
    "suites/mobile/mobile-session-cache-event-continuity.e2e.mjs",
    "suites/mobile/mobile-session-cache-multirealm.e2e.mjs",
    "suites/mobile/mobile-session-cache-unknown-offline-v1.e2e.mjs",
    "suites/mobile/mobile-session-cache-workspace-absence.e2e.mjs",
    "suites/mobile/mobile-session-cache-permission-revocation.e2e.mjs",
  ];
  const pins = [
    "KCODER_E2E_KCODER_BIN_SHA256",
    "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE",
    "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256",
    "KCODER_E2E_MOBILE_SOURCE_ROOT",
    "KCODER_E2E_MOBILE_SOURCE_MANIFEST",
    "KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256",
  ];
  for (const suite of suites) {
    const names = suiteEnvironmentNames(suite);
    for (const pin of pins) assert.ok(names.includes(pin), `${pin} must reach ${suite}`);
  }
  const unrelated = "suites/mobile/mobile-session-cache-recovery.e2e.mjs";
  assert.ok(pins.every(pin => !suiteEnvironmentNames(unrelated).includes(pin)),
    "the new gate's archive and source pins must not be forwarded to other Mobile suites");
  const permissionSuite = "suites/mobile/mobile-session-cache-permission-revocation.e2e.mjs";
  const permissionNames = suiteEnvironmentNames(permissionSuite);
  assert.ok(permissionNames.includes("KCODER_E2E_KCODER_BIN"),
    "the permission gate needs the caller-selected Rust executable path");
  assert.equal(permissionNames.includes("KCODER_E2E_REAL_MODEL"), false,
    "the permission gate must not receive real-model consent by default");
  assert.equal(permissionNames.includes("KCODER_E2E_MODEL_CREDENTIAL_VALUE"), false,
    "the permission gate must not receive model credentials");
});

test("real-model execution requires CLI and environment consent together", () => {
  assert.throws(
    () => selectSuites(suites, ["--real-model"], {}),
    /also requires KCODER_E2E_REAL_MODEL=1/,
  );
  assert.throws(
    () =>
      selectSuites(suites, ["--suite", "real-model-task"], {
        KCODER_E2E_REAL_MODEL: "1",
      }),
    /requires the --real-model CLI consent flag/,
  );
  assert.deepEqual(
    selectSuites(suites, ["--real-model"], { KCODER_E2E_REAL_MODEL: "1" }),
    suites,
  );
});

test("conflicting suite policies fail before any child starts", () => {
  assert.throws(
    () =>
      selectSuites(suites, ["--model-independent", "--real-model"], {
        KCODER_E2E_REAL_MODEL: "1",
      }),
    /mutually exclusive/,
  );
});

test("real-model suite ID receives only its explicit provider environment", () => {
  const realNames = suiteEnvironmentNames(
    "../integration/model/real-model-task.integration.mjs",
    {
      KCODER_E2E_MODEL_CREDENTIAL_ENV: "CUSTOM_API_KEY",
    },
  );
  assert.ok(realNames.includes("KCODER_E2E_REAL_MODEL"));
  assert.ok(realNames.includes("KCODER_E2E_MODEL_ENDPOINT"));
  assert.ok(realNames.includes("KCODER_E2E_ALLOW_INSECURE_REMOTE"));
  assert.ok(realNames.includes("CUSTOM_API_KEY"));
  assert.equal(realNames.includes("UNRELATED_API_KEY"), false);
  assert.equal(
    suiteEnvironmentNames("suites/browser/ssh.e2e.mjs", {
      KCODER_E2E_MODEL_CREDENTIAL_ENV: "CUSTOM_API_KEY",
    }).includes("CUSTOM_API_KEY"),
    false,
  );
});

test("only the tool usability suite receives the validated scenario selector", async () => {
  const { registeredSuites } = await import("../suite-registry.mjs");
  const suite = "../integration/model/real-model-tool-usability.integration.mjs";
  const flag = "KCODER_E2E_TOOL_USABILITY_CASE";
  const args = ["--real-model", "--suite", "real-model-tool-usability"];
  const env = { KCODER_E2E_REAL_MODEL: "1", [flag]: "draft" };
  for (const name of [flag, "KCODER_E2E_TOOL_SURFACE", "KCODER_E2E_TOOL_MODEL", "KCODER_E2E_TOOL_MODEL_LIMITS"]) {
    assert.deepEqual(registeredSuites.filter(id => suiteEnvironmentNames(id, env).includes(name)), [suite]);
    assert.throws(() => suiteEnvironmentNames("../integration/model/real-model-task.integration.mjs",
      { KCODER_E2E_MODEL_CREDENTIAL_ENV: name }), /selectors/);
  }
  assert.deepEqual(selectSuites(registeredSuites, args, env), [suite]);
  assert.throws(() => selectSuites(registeredSuites, args, { [flag]: "draft" }), /KCODER_E2E_REAL_MODEL/);
  assert.throws(() => selectSuites(registeredSuites, args.slice(1), env), /--real-model/);
  for (const invalid of ["", "Draft", "tasks ", "constructor", "__proto__", "unknown-case"]) {
    const options = { ...env, [flag]: invalid };
    assert.throws(() => selectSuites(registeredSuites, args, options), /KCODER_E2E_TOOL_USABILITY_CASE/);
    assert.throws(() => selectSuites([suite], ["--real-model"], options), /KCODER_E2E_TOOL_USABILITY_CASE/);
    assert.deepEqual(selectSuites([suite], ["--model-independent"], options), []);
    assert.deepEqual(selectSuites(registeredSuites, ["--real-model", "--suite", "real-model-task"], options),
      ["../integration/model/real-model-task.integration.mjs"]);
  }
});

test("the tool usability receipt distinguishes default selection from each explicit case", () => {
  const cases = { files: "glob", script: "Workflow", draft: "WorkflowDraft", tasks: "TodoWrite",
    memory: "remember", deferred: "tool_search", cron: "cron_create", compose: "glob", patch: "apply_patch",
    checklist: "TodoWrite", context: "CtxInspect", preferences: "Config", board: "ListSessions",
    skills: "DiscoverSkills", skill_status: "skill_manage", guard: "skill_guard", wiki: "Wiki", specs: "SpecStatus",
    calculation: "REPL", widget: "show_widget", pause: "Sleep", exploration: "explore_agent", question: "AskUserQuestion",
    handoff: "spawn_agent", goal: "create_goal", plan_inspection: "EnterPlanMode", widget_update: "show_widget" };
  const defaults = { requestedSurface: null, surface: "focused", requestedModel: null };
  assert.deepEqual(selectToolUsabilityCase({}).selection,
    { ...defaults, requestedVariant: null, actualVariant: "files", variantId: "files" });
  for (const [variant, firstTool] of Object.entries(cases)) {
    const { selection, scenario } = selectToolUsabilityCase({ KCODER_E2E_TOOL_USABILITY_CASE: variant });
    assert.deepEqual(selection, { ...defaults, requestedVariant: variant, actualVariant: variant, variantId: variant });
    assert.equal(scenario.tools[0], firstTool);
  }
});

test("a failed probe counts against a one-patch requirement even if the final files match", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "kcoder-patch-receipt-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const entry = matrixCases.find(item => item.id === "files-patch-line-endings");
  await writeFile(join(workspace, "east.cfg"), "active=yes\r\nzone=test\r\n");
  await writeFile(join(workspace, "west.cfg"), "active=yes\nzone=west\n");
  const patch = ["*** Begin Patch", ...["east.cfg", "west.cfg"].flatMap(path =>
    ["*** Update File: " + path, "@@", "-active=no", "+active=yes"]), "*** End Patch"].join("\n");
  const success = { name: "apply_patch", input: { patch }, status: "completed" };
  const verify = allCalls => entry.verify({
    calls: [success], allCalls, answer: "", workspace, marker: "test", assert,
  });
  await verify([success]);
  await assert.rejects(verify([{ ...success, status: "failed" }, success]), /one patch attempt/);
});

test("the extended tool matrix has distinct, bounded cases that require actual receipts", async () => {
  const ids = new Set();
  const prompts = new Set();
  for (const entry of matrixCases) {
    const { selection, scenario } = selectToolUsabilityCase({ KCODER_E2E_TOOL_USABILITY_CASE: entry.id });
    assert.equal(selection.actualVariant, entry.id);
    assert.equal(scenario, entry);
    assert.ok(!ids.has(entry.id) && !prompts.has(entry.prompt));
    ids.add(entry.id);
    prompts.add(entry.prompt);
    assert.ok(entry.tools.length > 0 && entry.tools.length <= 12);
    assert.ok(entry.tools.every(tool => typeof tool === "string" && tool.length > 0));
    for (const path of Object.keys(entry.files ?? {})) {
      assert.doesNotMatch(path, /(^[\/\\]|^[A-Za-z]:|(^|[\/\\])\.\.([\/\\]|$))/);
    }
    await assert.rejects(async () => entry.verify({
      calls: [], allCalls: [], answer: "", workspace: "", marker: "synthetic", assert,
    }), entry.id);
  }
  for (const [prefix, expected] of [["files-", 30], ["calc-", 24], ["tasks-", 20]])
    assert.equal([...ids].filter(id => id.startsWith(prefix)).length, expected);
  const report = selectToolUsabilityCase({ KCODER_E2E_TOOL_USABILITY_CASE: "team_report" });
  assert.deepEqual(report.scenario.tools, []);
});

test("one focused routing probe covers each shipped non-Lark skill", () => {
  const shipped = ["../../../../skills/", "../../../../crates/kcoder_skills/src/assets/builtin/"].flatMap(path => {
    const root = new URL(path, import.meta.url);
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith("lark-") &&
        existsSync(new URL(entry.name + "/SKILL.md", root)))
      .map(entry => entry.name);
  });
  assert.equal(shipped.length, 16);
  assert.deepEqual(skillCases.map(entry => entry.skillName).sort(), shipped.sort());
  assert.equal(new Set(skillCases.map(entry => entry.prompt)).size, shipped.length);
  for (const entry of skillCases) {
    const variant = "builtin-" + entry.skillName;
    const { selection, scenario } = selectToolUsabilityCase({ KCODER_E2E_TOOL_USABILITY_CASE: variant });
    assert.equal(selection.actualVariant, variant);
    assert.equal(selection.surface, "focused");
    assert.equal(scenario, entry);
    const dependencies = entry.skillName === "inline-visualization" ? ["show_widget"] :
      entry.skillName === "session-coordination" ? ["SendSessionMessage"] : [];
    assert.deepEqual(scenario.tools, ["DiscoverSkills", "skill", ...dependencies]);
  }
});

test("skill routing requires one correct activation and rejects extra tool use", async () => {
  const discovery = { name: "DiscoverSkills", status: "completed", input: {}, output: "catalog" };
  const activation = skill => ({
    name: "skill", status: "completed", input: { skill }, output: "Activated skill: " + skill,
  });
  for (const entry of skillCases) {
    const correct = activation(entry.skillName);
    const other = activation(entry.skillName === "xlsx" ? "docx" : "xlsx");
    const verify = async allCalls => entry.verify({
      calls: allCalls.filter(call => call.status === "completed"), allCalls,
      answer: "Synthetic guidance for checking the routing receipt.", assert,
    });
    await verify([correct]);
    await verify([discovery, correct]);
    await assert.rejects(verify([discovery]), /one activation/);
    await assert.rejects(verify([other]), /skill routing/);
    await assert.rejects(verify([correct, correct]), /one activation/);
    await assert.rejects(verify([{ ...other, status: "failed" }, correct]), /one activation/);
    await assert.rejects(verify([{ ...correct, status: "failed" }]), assert.AssertionError);
    await assert.rejects(verify([{ ...correct, output: other.output }]), assert.AssertionError);
    for (const name of ["read", ...entry.tools.slice(2)])
      await assert.rejects(verify([correct, { name, status: "completed" }]), assert.AssertionError);
  }
});

test("tool usability requires an explicit model for optional test-only fallback limits", () => {
  const name = "KCODER_E2E_TOOL_MODEL_LIMITS";
  const model = { KCODER_E2E_TOOL_MODEL: "isolated-model" };
  assert.throws(() => selectToolUsabilityCase({ [name]: "64000/4096" }), /TOOL_MODEL_LIMITS/);
  for (const bad of ["", "0/4", "4/4", "1/10", "64000/-1", "64000/0", "10k/2", "100/1/1", "1.2/1"])
    assert.throws(() => selectToolUsabilityCase({ ...model, [name]: bad }), /TOOL_MODEL_LIMITS/);
  const { selection } = selectToolUsabilityCase({ ...model, [name]: "64000/4096" });
  assert.deepEqual(selection.fallbackLimits, {
    context_window_tokens: 64000, max_output_tokens: 4096, output_headroom_tokens: 4096,
  });
  assert.notEqual(selection.variantId, selectToolUsabilityCase(model).selection.variantId);
});

test("tool usability validates Full cases and model IDs before preparing the selected suite", () => {
  const suite = "../integration/model/real-model-tool-usability.integration.mjs";
  const other = "../integration/model/real-model-task.integration.mjs";
  const bad = [
    ...["", "Direct", "focused ", "unknown"].map(KCODER_E2E_TOOL_SURFACE => ({ KCODER_E2E_TOOL_SURFACE })),
    ...["", " bad", "bad\nname", "../bad", "model/../id", "http://example.test", "x".repeat(129)]
      .map(KCODER_E2E_TOOL_MODEL => ({ KCODER_E2E_TOOL_MODEL })),
    ...["draft", "script", "deferred", "cron"].map(KCODER_E2E_TOOL_USABILITY_CASE =>
      ({ KCODER_E2E_TOOL_USABILITY_CASE, KCODER_E2E_TOOL_SURFACE: "direct" })),
  ];
  for (const options of bad) {
    const environment = { ...options, KCODER_E2E_REAL_MODEL: "1" };
    assert.throws(() => selectSuites([suite], ["--real-model"], environment), /KCODER_E2E_TOOL_(SURFACE|MODEL)/);
    assert.throws(() => selectSuites([suite, other], ["--real-model", "--suite", "real-model-tool-usability"],
      environment), /KCODER_E2E_TOOL_(SURFACE|MODEL)/);
    assert.deepEqual(selectSuites([suite, other], ["--real-model", "--suite", "real-model-task"], environment), [other]);
    assert.deepEqual(selectSuites([suite], ["--model-independent"], environment), []);
  }
});

test("tool usability evidence keeps the chosen case, surface and exact model ID separate from its label", () => {
  const labels = new Set();
  for (const variant of ["files", "tasks", "memory"]) {
    for (const surface of ["focused", "direct", "discovery"]) {
      const environment = { KCODER_E2E_TOOL_USABILITY_CASE: variant, KCODER_E2E_TOOL_SURFACE: surface };
      const base = surface === "focused" ? variant : `${variant}-${surface}`;
      assert.equal(selectToolUsabilityCase(environment).selection.variantId, base);
      for (const requestedModel of ["Org/Model:v1", "org/model:v1"]) {
        const options = { ...environment, KCODER_E2E_TOOL_MODEL: requestedModel };
        const { selection } = selectToolUsabilityCase(options);
        const { variantId } = selection;
        assert.match(variantId, new RegExp(`^${base}-model-[a-f0-9]{16}$`));
        assert.ok(!labels.has(variantId));
        labels.add(variantId);
        assert.deepEqual(selection, { requestedVariant: variant, actualVariant: variant, requestedSurface: surface,
          surface, requestedModel, variantId });
        assert.deepEqual(selectToolUsabilityCase({ ...options, KCODER_E2E_VARIANT_ID: "sample-2" }).selection,
          { ...selection, variantId: "sample-2" });
      }
    }
  }
});

test("Wine packaged smoke only receives its explicit package path", () => {
  assert.ok(
    suiteEnvironmentNames(
      "../integration/gateway/windows-wine-resources.integration.mjs",
    ).includes("KCODER_E2E_PACKAGED_DIR"),
  );
  assert.equal(
    suiteEnvironmentNames(
      "../integration/gateway/runtime-target-local.integration.mjs",
    ).includes("KCODER_E2E_PACKAGED_DIR"),
    false,
  );
});
test("owned native suites receive explicit binary and current renderer paths", () => {
  const names = suiteEnvironmentNames(
    "suites/browser/electron-file-navigation.e2e.mjs",
  );
  assert.ok(names.includes("KCODER_E2E_ELECTRON_BIN"));
  assert.ok(names.includes("KCODER_E2E_RENDERER_ROOT"));
  assert.equal(
    suiteEnvironmentNames("suites/mobile/mobile-send-receipt.e2e.mjs").includes(
      "KCODER_E2E_ELECTRON_BIN",
    ),
    false,
  );
});

test("widget native suites receive only their explicitly owned Electron and supervisor binaries", () => {
  const names = ["KCODER_E2E_ELECTRON_BIN", "KCODER_E2E_PROCESS_SUPERVISOR_BIN"];
  for (const suite of ["electron-widget-isolation", "electron-widget-resources", "electron-widget-controller"]) {
    for (const name of names) assert.ok(suiteEnvironmentNames(`suites/browser/${suite}.e2e.mjs`).includes(name));
  }
  for (const name of names) assert.equal(suiteEnvironmentNames("suites/gateway/auth.e2e.mjs").includes(name), false);
});

test('resource budget acceptance option is confined to the two registered migration Web suites', () => {
  const key = 'KCODER_E2E_MIGRATION_RESOURCE_BUDGET_ONLY';
  for (const suite of ['suites/browser/migration.e2e.mjs', 'suites/mobile/migration.e2e.mjs']) assert.ok(suiteEnvironmentNames(suite).includes(key));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(key), false);
});

test("async question retirement receives only its explicit Mobile export inputs", () => {
  const suite = "../integration/mobile/async-question-retirement.integration.mjs";
  const inputs = [
    "KCODER_E2E_MOBILE_SOURCE_ROOT",
    "KCODER_E2E_MOBILE_DEPENDENCY_ROOT",
    "KCODER_E2E_MOBILE_SOURCE_MANIFEST",
    "KCODER_E2E_MOBILE_SOURCE_MANIFEST_SHA256",
    "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE",
    "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256",
    "KCODER_E2E_MOBILE_WEB_SCRATCH_BASE",
  ];
  const names = suiteEnvironmentNames(suite);
  for (const input of inputs) assert.ok(names.includes(input), `${input} must reach the selected Mobile suite`);
  const unrelated = suiteEnvironmentNames("suites/mobile/mobile-session-cache-recovery.e2e.mjs");
  assert.ok(inputs.every(input => !unrelated.includes(input)), "Mobile export inputs stay scoped to the selected suite");
});

test("ordinary HTTP profile verification accepts only its explicit frozen Mobile inputs", () => {
  const suite = "suites/mobile/mobile-profile-workbench-http.e2e.mjs";
  for (const name of ["KCODER_E2E_MOBILE_SOURCE_ROOT", "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE", "KCODER_E2E_MOBILE_WEB_EXPORT_ARCHIVE_SHA256"]) {
    assert.ok(suiteEnvironmentNames(suite).includes(name));
    assert.equal(suiteEnvironmentNames("suites/mobile/mobile-profile-account-http.e2e.mjs").includes(name), false);
  }
});

test('the registered Studio private credential UI accepts only its explicit renderer input', () => {
  const env = { KCODER_E2E_RENDERER_ROOT: '/owned/renderer' };
  assert.ok(suiteEnvironmentNames('suites/browser/migration-private-credentials.e2e.mjs', env).includes('KCODER_E2E_RENDERER_ROOT'));
  assert.equal(suiteEnvironmentNames('../integration/gateway/migration-private-credentials.integration.mjs', env).includes('KCODER_E2E_RENDERER_ROOT'), false);
});


test('project inventory acceptance is scoped to the registered Web and terminal clients with a pinned Native', () => {
  for (const suite of ['suites/browser/migration.e2e.mjs','suites/mobile/migration.e2e.mjs','../integration/gateway/migration-terminal-transfer.integration.mjs']) {
    assert.ok(suiteEnvironmentNames(suite).includes('KCODER_E2E_MIGRATION_PROJECTS_ONLY'));
    assert.ok(suiteEnvironmentNames(suite).includes('KCODER_E2E_KCODER_BIN_SHA256'));
  }
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes('KCODER_E2E_MIGRATION_PROJECTS_ONLY'),false);
  assert.ok(suiteEnvironmentNames('../integration/gateway/migration-terminal-transfer.integration.mjs').includes('KCODER_E2E_MIGRATION_PROJECTS_CASES'));
  assert.equal(suiteEnvironmentNames('suites/browser/migration.e2e.mjs').includes('KCODER_E2E_MIGRATION_PROJECTS_CASES'),false);
});


test('unified scheduled Code actual remains scoped to the existing registered automation suite', () => {
  const flag = 'KCODER_E2E_AUTOMATION_UNIFIED_CODE_ONLY';
  const names = suiteEnvironmentNames('suites/browser/automation-period-budget.e2e.mjs');
  assert.ok(names.includes(flag));
  assert.ok(names.includes('KCODER_E2E_KCODER_BIN_SHA256'));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
  assert.equal(suiteEnvironmentNames('suites/browser/automation-native-human-wait.e2e.mjs').includes(flag), false);
});


test('actual model-tool source-attempt acceptance receives its explicit Native image pin', () => {
  assert.ok(suiteEnvironmentNames('../integration/gateway/peer-model-tool-source-attempt.integration.mjs').includes('KCODER_E2E_KCODER_BIN_SHA256'));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes('KCODER_E2E_KCODER_BIN_SHA256'), false);
});

test('Ollama acceptance receives its pinned client and explicit probe mode without exposing them to ordinary suites', () => {
  const names = suiteEnvironmentNames('../integration/model/ollama-context-window.integration.mjs');
  for (const name of ['KCODER_E2E_KCODER_BIN_SHA256', 'KCODER_E2E_OLLAMA_PROBE_MODE']) {
    assert.ok(names.includes(name));
    assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(name), false);
  }
});

test('provider doctor consistency is scoped to the registered provider routing acceptance', () => {
  const flag = 'KCODER_E2E_PROVIDER_DOCTOR_CONSISTENCY';
  assert.ok(suiteEnvironmentNames('../integration/gateway/provider-routing-profile-priority.integration.mjs').includes(flag));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag), false);
});

test('Mac exit diagnostic keeps its opt-in and artifact pin scoped to that registered suite', () => {
  for (const key of ['KCODER_E2E_MAC_EXIT_DIAGNOSTIC', 'KCODER_E2E_MAC_DMG', 'KCODER_E2E_MAC_DMG_SHA256']) {
    assert.ok(suiteEnvironmentNames('suites/browser/macos-packaged-exit-diagnostic.e2e.mjs').includes(key));
    assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(key), false);
    assert.equal(suiteEnvironmentNames('suites/browser/packaged-desktop-smoke.e2e.mjs').includes(key), false);
  }
});

test("the explicit model CA is scoped to the real model probe", () => {
  const file = "KCODER_E2E_MODEL_CA_FILE";
  assert.ok(suiteEnvironmentNames("../integration/model/real-model-task.integration.mjs").includes(file));
  assert.ok(!suiteEnvironmentNames("suites/browser/desktop-session-renewal.e2e.mjs").includes(file));
});

test("team model integration receives only explicit model credentials and trust", async () => {
  const { registeredSuites } = await import("../suite-registry.mjs");
  const source = "../integration/model/real-model-team-work.integration.mjs";
  assert.ok(registeredSuites.includes(source));
  const allowed = suiteEnvironmentNames(source);
  for (const key of ["KCODER_E2E_REAL_MODEL", "KCODER_E2E_MODEL_CA_FILE"]) assert.ok(allowed.includes(key));
  assert.ok(!allowed.includes("KCODER_TEAM_EXECUTOR_KEY_FILE"));
  assert.throws(() => selectSuites(registeredSuites, ["--suite", "real-model-team-work"], {}), /real-model/);
});
