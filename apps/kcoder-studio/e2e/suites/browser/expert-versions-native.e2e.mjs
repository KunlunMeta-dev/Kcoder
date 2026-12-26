import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { login } from '../../harness/http.mjs';
import { closeRpcAndWait, gatewayRpcUrl, openRpc } from '../../harness/rpc.mjs';
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

const expertId = 'personal.owned-versioned-expert';
const versionOneTitle = 'Owned Expert Version One';
const versionTwoTitle = 'Owned Expert Version Two';
const originalInput = 'Owned initial version one input';
const newInput = 'Owned initial version two input';
const modelResponse = 'Owned expert version response';
const capabilities = { experimental: { agentDefinitionsV1: true, agentDefinitionManagementV1: true,
  agentTurnConfigurationV1: true, threadCreationReceiptsV1: true } };

await runE2E(import.meta.url, {
  testId: 'expert-version-binding-browser-restart', tier: 'full-integration',
  modelPolicy: 'Local Gateway, Native and system Chromium with the deterministic loopback model protocol. No inference service or external provider is called.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder'), 'owned Native CLI');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'expert-version-home' });
  const { path: otherWorkspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'expert-version-other' });
  const model = await startApprovalModelFixture(context, { responseSteps: () => [
    { delta: { role: 'assistant', content: modelResponse } }, { finishReason: 'stop' },
  ] });
  const profile = context.pathInState('profile');
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', model: 'expert-fixture', max_retries: 0, max_tokens: 128,
    tools: { profile: 'none' }, credential_store: 'file', session_memory: { enabled: false },
    integrations: { office: { enabled: false }, connectivity: { enabled: false }, services: { enabled: false } },
    providers: { fixture: { api_format: 'openai_chat_completions', endpoint: model.baseUrl,
      default_model: 'expert-fixture', authentication: { mode: 'none' }, no_proxy: true,
      context_window_tokens: 32768, output_headroom_tokens: 1024, max_output_tokens: 128, request_timeout_secs: 15 } },
  });
  const serversFile = await context.writeStateJson('servers.json', [
    { id: 'local', label: 'Owned expert versions', transport: 'local', command: binary, workspace, settingsFile },
    { id: 'alternate', label: 'Owned alternate project', transport: 'local', command: binary, workspace: otherWorkspace, settingsFile },
  ]);
  const options = { auth: true, workspace, serversFile, kcoderBin: binary, env: {
    KCODER_CONFIG_DIR: profile, KCODER_NATIVE_CONNECTIVITY_BINDING_V1: Buffer.from('{}').toString('base64url'),
  } };
  const gateway = await startGateway(context, { ...options, label: 'expert-version-gateway' });
  async function connect(host, label, device = 'local', workdir) {
    const cookie = await login(host.baseUrl, host.authToken);
    context.registerSecret(cookie);
    const url = new URL(gatewayRpcUrl(host, device, 'cookie-auth'));
    if (workdir) url.searchParams.set('workspace', workdir);
    const rpc = await openRpc(url.href, { headers: { Cookie: cookie, Origin: host.baseUrl } });
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(rpc));
    await rpc.request('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: label, version: '1' }, capabilities });
    return rpc;
  }
  const first = await connect(gateway, 'expert-version-original', 'local', workspace);
  const scope = await first.request('agentDefinitions/scope/read');
  let sequence = 0;
  const office = async (rpc, method, payload, mutation = {}, resourceScope = scope) => {
    const reply = await rpc.request(`integrations/assistant/${method}`, { contractVersion: 'parallel-v1',
      requestId: `expert-versions-${++sequence}`, scope: resourceScope, timeoutMs: 30000, payload, ...mutation });
    assert.equal(reply.status, 'completed', JSON.stringify(reply.error));
    return reply.result;
  };
  const definition = { schemaVersion: 1, id: expertId, scope: 'personal', title: versionOneTitle,
    description: 'Owned first version for browser restoration', language: 'en', inputSchema: { type: 'object' },
    instructions: 'OWNED_SHARED_PERSONALIZATION', skills: [], modelSelection: { kind: 'inherit_current' },
    allowedTools: [], outputKinds: ['document'], acceptanceCriteria: ['Keep the original version'], externalSend: 'deny' };
  const { draft } = await office(first, 'saveDraft', { definition }, { operationId: 'expert-version-draft-one' });
  const { saved } = await office(first, 'saveVersion', { id: expertId, version: '1' }, {
    operationId: 'expert-save-version-one', expectedRevision: String(draft.revision),
  });
  const pinOne = { id: expertId, version: '1', definitionSha256: saved.definitionSha256 };

  const browser = await startChromium(context, { label: 'expert-version-chromium' });
  const page = await browser.newPage({ viewport: { width: 1650, height: 968 } });
  context.addCleanup('close expert version page', () => page.close());
  let completed = false;
  const failureScreenshot = context.pathInArtifacts('expert-version-failure.png');
  context.addCleanup('capture failed expert version page', async () => {
    if (!completed) await page.screenshot({ path: failureScreenshot }).catch(() => {});
  });
  async function openExperts(host) {
    await page.goto(host.baseUrl);
    await page.locator('input[name="token"]').fill(host.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')), page.locator('button[type="submit"]').click()]);
    await page.goto(`${host.baseUrl}/experts`);
    await page.getByTestId('expert-workspace').waitFor({ timeout: 30000 });
    await page.getByRole('combobox', { name: /^(运行目标|Execution target)$/ }).selectOption('local');
  }
  const catalogCard = () => page.locator(`[data-testid="expert-card"][data-expert-id="${expertId}"]:visible`);
  const chat = () => catalogCard().getByRole('button', { name: /^(对话|Chat)$/ });
  const message = text => page.getByTestId('message-user').filter({ hasText: text }).last();
  const taskId = async () => waitFor(() => {
    const id = new URL(page.url()).searchParams.get('taskId');
    return id?.startsWith('kcoder:local:') ? id.slice('kcoder:local:'.length) : null;
  }, 15000, 'the browser selected its Native conversation', 100, context.abortSignal);
  async function assertPin(rpc, id, expected) {
    const { threads } = await rpc.request('thread/list', { limit: 20 });
    const row = threads.find(thread => thread.id === id);
    assert.deepEqual(row?.agentDefinition?.definition, expected);
  }
  async function submit(text, expectedTitle, otherTitle) {
    const before = model.requests.length;
    const responses = page.getByTestId('message-assistant').filter({ hasText: modelResponse });
    const responseIndex = await responses.count();
    await page.getByTestId('chat-message-input').fill(text);
    await page.getByTestId('send-message-button').click();
    await message(text).waitFor({ timeout: 30000 });
    await responses.nth(responseIndex).waitFor({ timeout: 30000 });
    await waitFor(() => model.requests.length === before + 1, 30000, 'exact owned model request', 100, context.abortSignal);
    const request = JSON.stringify(model.requests[before]);
    assert.ok(request.includes(text) && request.includes(expectedTitle) && request.includes(definition.instructions));
    assert.equal(request.includes(otherTitle), false, 'The model must receive this conversation’s pinned title');
  }
  async function prepareVersion(version, verifyOptions = false) {
    await page.getByRole('button', { name: /^(新建会话|New conversation)$/ }).first().click();
    const dialog = page.getByTestId('expert-task-dialog');
    const selector = dialog.getByTestId('expert-task-version-select');
    await selector.selectOption(version);
    if (verifyOptions) assert.deepEqual((await selector.locator('option').evaluateAll(options =>
      options.map(option => option.value).filter(Boolean))).sort(), ['1', '2']);
    await dialog.getByRole('button', { name: /^(新建任务|Prepare task)$/ }).click();
    await dialog.waitFor({ state: 'hidden' });
  }

  await openExperts(gateway);
  await chat().click();
  await page.waitForURL(url => url.pathname === '/expert-conversations');
  await prepareVersion('1');
  await submit(originalInput, versionOneTitle, versionTwoTitle);
  const oldId = await taskId();
  const originalPath = new URL(page.url()).pathname + new URL(page.url()).search;
  await assertPin(first, oldId, pinOne);

  await page.goto(`${gateway.baseUrl}/experts`);
  await catalogCard().getByRole('button', { name: /^(编辑|Edit)$/ }).click();
  const editor = page.getByRole('dialog').filter({ has: page.getByRole('textbox', { name: /^(名称|Name)$/ }) });
  await editor.getByRole('textbox', { name: /^(名称|Name)$/ }).fill(versionTwoTitle);
  await editor.getByRole('button', { name: /^(保\s*存|Save)$/ }).click();
  await editor.getByTestId('expert-save-status').getByText(/^(已保存|Saved)$/).waitFor();
  await editor.getByRole('button', { name: /^(取\s*消|Cancel)$/ }).click();
  await editor.waitFor({ state: 'hidden' });
  await catalogCard().getByTestId(`expert-more-${expertId}`).click();
  await page.getByTestId(`expert-versions-${expertId}`).click();
  const versionField = editor.getByRole('textbox', { name: /^(版本名称|Version name)$/ });
  await versionField.fill('2');
  await editor.getByRole('button', { name: /^(保存版本|Save version)$/ }).click();
  const versions = await waitFor(async () => {
    const list = await office(first, 'versions', { id: expertId, limit: 10 });
    return list.items.length === 2 ? list.items : null;
  }, 15000, 'UI publication persisted both versions', 100, context.abortSignal);
  const second = versions.find(value => value.version === '2');
  const pinTwo = { id: expertId, version: '2', definitionSha256: second.definitionSha256 };
  assert.equal(second.definition.title, versionTwoTitle);
  assert.equal(versions.find(value => value.version === '1').definition.title, versionOneTitle);
  assert.notEqual(pinOne.definitionSha256, pinTwo.definitionSha256);
  assert.equal(model.requests.length, 1, 'Editing and publishing do not call the model');
  await page.screenshot({ path: context.pathInArtifacts('expert-both-published-versions.png') });

  await page.goto(new URL(originalPath, gateway.baseUrl).href);
  await message(originalInput).waitFor({ timeout: 30000 });
  await prepareVersion('2', true);
  await submit(newInput, versionTwoTitle, versionOneTitle);
  const newId = await taskId();
  const newPath = new URL(page.url()).pathname + new URL(page.url()).search;
  assert.notEqual(oldId, newId);
  await assertPin(first, newId, pinTwo);

  const other = await connect(gateway, 'expert-version-other-project', 'local', otherWorkspace);
  const otherScope = await other.request('agentDefinitions/scope/read');
  assert.equal(otherScope.accountId, scope.accountId);
  assert.equal(otherScope.targetId, scope.targetId);
  assert.notEqual(otherScope.workspaceId, scope.workspaceId);
  assert.deepEqual((await office(other, 'list', { personalOnly: true }, {}, otherScope)).items, []);
  await assert.rejects(other.request('thread/start', { clientRequestId: 'other-workspace-expert-version', agentDefinition: pinTwo }),
    /AGENT_DEFINITION_UNAVAILABLE/);
  await page.goto(`${gateway.baseUrl}/experts`);
  const target = page.getByRole('combobox', { name: /^(运行目标|Execution target)$/ });
  await target.selectOption('alternate');
  await page.getByTestId('experts-page').getByRole('status').filter({ hasText: otherWorkspace }).waitFor();
  await catalogCard().waitFor({ state: 'detached' });
  await target.selectOption('local');
  await catalogCard().waitFor();
  assert.equal(model.requests.length, 2, 'Switching project and viewing the catalog are read-only');
  await closeRpcAndWait(other);
  await closeRpcAndWait(first);
  await context.stopOwned('expert-version-gateway');

  const restored = await startGateway(context, { ...options, label: 'expert-version-restored-gateway' });
  const rpc = await connect(restored, 'expert-version-restored', 'local', workspace);
  await openExperts(restored);
  for (const row of [{ path: originalPath, text: originalInput, id: oldId, pin: pinOne },
    { path: newPath, text: newInput, id: newId, pin: pinTwo }]) {
    await page.goto(new URL(row.path, restored.baseUrl).href);
    await message(row.text).waitFor({ timeout: 30000 });
    await page.reload();
    await message(row.text).waitFor({ timeout: 30000 });
    await assertPin(rpc, row.id, row.pin);
  }
  assert.equal(model.requests.length, 2, 'Gateway restart and browser reload never replay the original turns');
  await page.goto(new URL(originalPath, restored.baseUrl).href);
  await message(originalInput).waitFor({ timeout: 30000 });
  await submit('Owned follow-up in original version', versionOneTitle, versionTwoTitle);

  await page.goto(`${restored.baseUrl}/experts`);
  const toggle = catalogCard().getByRole('switch');
  await toggle.click();
  await waitFor(async () => await toggle.getAttribute('aria-checked') === 'false' && await chat().isDisabled(),
    15000, 'the disabled expert cannot open a new conversation', 100, context.abortSignal);
  await assert.rejects(rpc.request('thread/start', { clientRequestId: 'disabled-version-new-thread', agentDefinition: pinTwo }),
    /AGENT_DEFINITION_DISABLED/);
  await page.goto(new URL(newPath, restored.baseUrl).href);
  await message(newInput).waitFor({ timeout: 30000 });
  await assertPin(rpc, newId, pinTwo);
  assert.equal(model.requests.length, 3, 'Disabling a template and reading an existing conversation never dispatch model traffic');
  await context.writeArtifactJson('expert-version-binding.json', {
    snapshots: [{ threadId: oldId, ...pinOne }, { threadId: newId, ...pinTwo }],
    projectCatalogScoped: true, persistedAfterGatewayRestart: true, oldVersionFollowUpPreserved: true,
    disabledNewBindingRejected: true, disabledHistoryPreserved: true, loopbackProtocolCalls: model.requests.length,
  });
  completed = true;
  return { versions: ['1', '2'], modelRequests: model.requests.length, disabledNewBindingRejected: true };
});
