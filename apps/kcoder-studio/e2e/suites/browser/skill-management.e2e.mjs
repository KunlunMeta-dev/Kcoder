import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, runE2E } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

// QA: UI import includes Windows line endings and supporting files; verify new/old session
// snapshots, cancel deletion once, then archive through the UI without touching the source.
// Activation QA: on an owned target/profile, disable and refresh while retaining
// the installed row/files; existing threads retain their snapshot, new threads
// cannot invoke it. Re-enable restores new-thread discovery. Unknown names must
// be rejected. Archive remains a separate explicit action with owned cleanup.
await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'skill-directory-import-new-session-and-archive-ui',
  tier: 'full-integration',
  modelPolicy: 'model-independent real browser/Gateway/app-server; no model requests',
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'skill-ui' });
  const source = context.pathInState('source-skill');
  await mkdir(resolve(source, 'references'), { recursive: true });
  const content = '\uFEFF---\r\nname: ui-imported-skill\r\ndescription: Skill UI fixture\r\n---\r\nRead references/example.md.\r\n';
  await writeFile(resolve(source, 'SKILL.md'), content);
  await writeFile(resolve(source, 'references/example.md'), 'OWNED_REFERENCE');
  const profile = context.pathInState('profile');
  // thread/start requires a configured Provider. An owned loopback fixture
  // satisfies that without credentials; the suite asserts it is never called.
  const model = await startApprovalModelFixture(context, { textOnly: true });
  await context.writeStateJson('profile/settings.json', {
    active_provider: 'skill-fixture',
    providers: { 'skill-fixture': {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'skill-fixture-model', context_window_tokens: 128000,
      output_headroom_tokens: 8192, max_output_tokens: 8192, request_timeout_secs: 30, no_proxy: true,
    } },
  });
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const serversFile = await context.writeStateJson('servers.jsonc', [{ id: 'local', label: 'Skill fixture', transport: 'local', command: binary, workspace }]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: binary, auth: true, env: { KCODER_CONFIG_DIR: profile } });
  const chromium = await startChromium(context);
  const page = await chromium.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(gateway.baseUrl + '/plugins/manage', { waitUntil: 'domcontentloaded' });
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')), page.locator('button[type="submit"]').click()]);
    await page.getByTestId('kcoder-plugin-tab-skills').waitFor({ timeout: 60000 });
    await page.getByTestId('kcoder-plugin-tab-skills').click();
    const panel = page.locator('#kcoder-plugin-panel');
    await page.getByTestId('kcoder-skill-import').waitFor();
    assert.equal(await panel.getByTestId('kcoder-skill-remove').count(), 0);
    // Unified extension views: the renderer negotiates extensionsInventoryV1 with
    // the real app-server; only the explicit check probes command-line tools.
    await page.getByTestId('kcoder-plugin-tab-all').click();
    await page.waitForFunction(() => /\(\d+\)/.test(document.querySelector('[data-testid="kcoder-plugin-tab-all"]')?.textContent ?? ''), null, { timeout: 60000 });
    await panel.getByTestId('extensions-all').waitFor();
    assert.equal(await panel.locator('[data-testid="extensions-item"][data-kind="binary"]').count(), 0);
    await panel.getByTestId('extensions-check-binaries').click();
    await panel.locator('[data-testid="extensions-item"][data-kind="binary"]').first().waitFor({ timeout: 60000 });
    await page.screenshot({ path: context.pathInArtifacts('extensions-all.png'), fullPage: true });
    await page.getByTestId('kcoder-plugin-tab-conflicts').click();
    await panel.getByTestId('extensions-conflicts').waitFor();
    await page.screenshot({ path: context.pathInArtifacts('extensions-conflicts.png'), fullPage: true });
    await page.getByTestId('kcoder-plugin-tab-skills').click();
    await page.getByTestId('kcoder-skill-import').waitFor();
    const cookie = (await page.context().cookies(gateway.baseUrl)).map(item => item.name + '=' + item.value).join('; ');
    const token = await page.locator('meta[name="kcoder-rpc-token"]').getAttribute('content');
    context.registerSecret(cookie); context.registerSecret(token);
    const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', token), { headers: { Cookie: cookie, Origin: gateway.baseUrl } });
    context.addCleanup('close skill management RPC', () => rpc.close());
    await initializeRpc(rpc, 'skill-ui');
    const before = await rpc.request('thread/start');
    const inventory = async threadId => (await rpc.request('device/execute', { command_key: 'ls_skills', threadId })).stdout;
    await page.getByTestId('kcoder-skill-import').getByRole('textbox').fill(source);
    await page.getByRole('button', { name: /导入技能|Import skill/ }).click();
    const row = panel.locator('article').filter({ hasText: 'ui-imported-skill' });
    await row.waitFor();
    assert.equal(await readFile(resolve(profile, 'skills/ui-imported-skill/SKILL.md'), 'utf8'), content);
    assert.equal(await readFile(resolve(profile, 'skills/ui-imported-skill/references/example.md'), 'utf8'), 'OWNED_REFERENCE');
    assert.ok(!(await inventory(before.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    const imported = await rpc.request('thread/start');
    assert.ok((await inventory(imported.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    const toggle = row.getByTestId('kcoder-skill-toggle');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[data-skill-name="ui-imported-skill"] [data-testid="kcoder-skill-toggle"]')?.getAttribute('aria-checked') === 'false');
    assert.equal(await row.count(), 1);
    assert.equal(await readFile(resolve(profile, 'skills/ui-imported-skill/SKILL.md'), 'utf8'), content);
    assert.ok((await inventory(imported.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    const disabled = await rpc.request('thread/start');
    assert.ok(!(await inventory(disabled.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    const catalog = await rpc.request('skills/list', { includeDisabled: true });
    assert.equal(catalog.items.find(skill => skill.name === 'ui-imported-skill').enabled, false);
    await assert.rejects(rpc.request('skills/setEnabled', { name: 'unknown-owned-skill', enabled: false }));
    await page.getByTestId('kcoder-plugins-refresh').click();
    await page.waitForFunction(() => document.querySelector('[data-skill-name="ui-imported-skill"] [data-testid="kcoder-skill-toggle"]')?.getAttribute('aria-checked') === 'false');
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[data-skill-name="ui-imported-skill"] [data-testid="kcoder-skill-toggle"]')?.getAttribute('aria-checked') === 'true');
    const enabled = await rpc.request('thread/start');
    assert.ok((await inventory(enabled.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    assert.ok(!(await inventory(disabled.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    await page.screenshot({ path: context.pathInArtifacts('skill-imported.png') });
    await row.getByTestId('kcoder-skill-remove').click();
    await row.getByRole('alertdialog').getByRole('button', { name: /^取消$|^Cancel$/ }).click();
    await row.getByTestId('kcoder-skill-remove').click();
    await row.getByRole('alertdialog').getByRole('button', { name: /^删除$|^Remove$/ }).click();
    await row.waitFor({ state: 'detached' });
    assert.equal(await stat(resolve(profile, 'skills/ui-imported-skill')).then(() => true, () => false), false);
    assert.ok((await readdir(resolve(profile, 'skills/.archive'))).some(name => name.startsWith('studio-')));
    assert.equal(await readFile(resolve(source, 'SKILL.md'), 'utf8'), content);
    const removed = await rpc.request('thread/start');
    assert.ok(!(await inventory(removed.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    assert.ok((await inventory(imported.thread.id)).some(skill => skill.name === 'ui-imported-skill'));
    for (const item of [before, imported, disabled, enabled, removed]) await rpc.request('thread/delete', { threadId: item.thread.id });
    assert.equal(model.requests.length, 0, 'skill management must not send model requests');
    await context.writeArtifactJson('skill-results.json', { importedThroughUi: true, supportFilesPreserved: true,
      windowsBytesPreserved: true, existingSessionUnchanged: true, newSessionReloaded: true, archivedThroughUi: true, sourcePreserved: true,
      activationPersisted: true, disabledSkillStillInstalled: true, existingSkillSnapshotsPreserved: true, newConversationActivationReloaded: true, unknownNameRejected:true });
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts('failure.png') }).catch(() => {});
    await context.writeArtifactJson('failure-ui.json', { text: await page.locator('body').innerText().catch(() => '') });
    throw error;
  }
});
