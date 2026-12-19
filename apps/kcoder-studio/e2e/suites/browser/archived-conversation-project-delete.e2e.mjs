import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { login } from '../../harness/http.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';

const removedProject = 'Owned selected project';
const keptProject = 'Owned unrelated project';
const archivedRoute = '/settings/archived-conversations';
const ownedReply = 'Owned synthetic archive response';
const recover = process.env.KCODER_E2E_VARIANT_ID === 'archive-cross-project-partial-recovery';
const deleteAll = recover || process.env.KCODER_E2E_VARIANT_ID === 'archive-global-delete-all';

async function makeOwnedLeaseReadOnly(context, threadId) {
  assert.equal(process.platform, 'linux');
  assert.ok(process.getuid() > 0, 'The real file permission fault requires a non-root fixture');
  const root = context.pathInState('');
  const leases = (await readdir(root, { recursive: true })).filter(name => basename(name) === `${threadId}.lease`);
  assert.equal(leases.length, 1, 'Find the original Native lease in this run’s synthetic state');
  const path = resolve(root, leases[0]);
  const historyPath = `${path.slice(0, -'.lease'.length)}.jsonl`;
  const historyDigest = async () => {
    const file = await open(historyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid() && info.size < 1024 * 1024);
      return createHash('sha256').update(await file.readFile()).digest('hex');
    } finally { await file.close(); }
  };
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const original = await handle.stat();
  let changed = false;
  let closed = false;
  const restore = async () => {
    if (closed) return;
    closed = true;
    try { if (changed) await handle.chmod(original.mode & 0o777); }
    finally { await handle.close(); }
  };
  context.addCleanup('restore owned archive lease mode', restore);
  assert.ok(original.isFile() && original.nlink === 1 && original.uid === process.getuid() && (original.mode & 0o200));
  const named = await lstat(path);
  assert.equal(named.ino, original.ino);
  assert.equal(named.dev, original.dev);
  await handle.chmod(original.mode & 0o777 & ~0o222);
  changed = true;
  return { restore, historyDigest, originalDigest: await historyDigest() };
}

function archivedTranscript(read) {
  const { thread, ...history } = read;
  return { ...history, thread: {
    id: thread.id, cwd: thread.cwd, title: thread.metadata?.title, archivedAt: thread.metadata?.archivedAt,
    revision: thread.metadata?.revision, modelSelectionMode: thread.modelSelectionMode, selectedModel: thread.selectedModel,
  } };
}

await runE2E(import.meta.url, {
  testId: 'archived-conversation-project-delete-scope', tier: 'full-integration',
  modelPolicy: 'Single local Gateway and Native, system Chromium and owned loopback response fixture with no inference or external services.',
}, async context => {
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, 'target/debug/kcoder'), 'owned Native CLI');
  const { path: alpha } = await materializeWorkspace(context, 'minimal', { instanceId: 'archive-target-project' });
  const { path: beta } = await materializeWorkspace(context, 'minimal', { instanceId: 'archive-retained-project' });
  const model = await startApprovalModelFixture(context, { textOnly: true, textOnlyResponse: () => ownedReply });
  const profile = context.pathInState('profile');
  const settingsFile = await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', model: 'archive-fixture', max_retries: 0, max_tokens: 128,
    tools: { profile: 'none' }, session_memory: { enabled: false },
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: model.baseUrl,
      default_model: 'archive-fixture', context_window_tokens: 32768, output_headroom_tokens: 1024, max_output_tokens: 128, no_proxy: true } },
  });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Owned archive scope', transport: 'local',
    command: binary, workspace: alpha, settingsFile }]);
  const gateway = await startGateway(context, { label: 'archive-project-gateway', auth: true, workspace: alpha, serversFile,
    kcoderBin: binary, env: { KCODER_CONFIG_DIR: profile } });
  const cookie = await login(gateway.baseUrl, gateway.authToken);
  context.registerSecret(cookie);
  async function connect(workspace, label) {
    const address = new URL(gatewayRpcUrl(gateway, 'local', 'cookie-auth'));
    address.searchParams.set('workspace', workspace);
    const rpc = await openRpc(address.href, { headers: { Cookie: cookie, Origin: gateway.baseUrl } });
    context.addCleanup(`close ${label}`, () => closeRpcAndWait(rpc));
    await initializeRpc(rpc, label);
    return rpc;
  }
  async function seed(rpc, title) {
    const { thread } = await rpc.request('thread/start', {});
    const { turn } = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: title }] });
    const terminal = await rpc.waitFor(frame => frame.method === 'turn/completed' && frame.params?.threadId === thread.id &&
      frame.params?.turnId === turn.id, 30000, 'owned synthetic turn');
    assert.equal(terminal.params.turn.status, 'completed');
    await rpc.request('thread/metadata/update', { threadId: thread.id, title });
    return { id: thread.id, taskId: `kcoder:local:${thread.id}`, title };
  }
  const alphaRpc = await connect(alpha, 'archive-target-seed');
  assert.deepEqual((await alphaRpc.request('thread/list', { limit: 1 })).threads, []);
  const browser = await startChromium(context, { label: 'archive-project-chromium' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  context.addCleanup('close archive project page', () => page.close());
  let completed = false;
  const failureShot = context.pathInArtifacts('archive-project-failure.png');
  context.addCleanup('capture archive project failure', async () => {
    if (!completed) await page.screenshot({ path: failureShot }).catch(() => {});
  });
  await page.goto(gateway.baseUrl);
  await page.locator('input[name="token"]').fill(gateway.authToken);
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')), page.locator('button[type="submit"]').click()]);
  await page.getByTestId('desktop-sidebar').waitFor({ timeout: 30000 });
  const projectRow = name => page.getByTestId('project-item').filter({ hasText: name }).first();
  async function createProject(path, name) {
    await page.getByTestId('projects-create-button').click();
    await page.getByTestId('project-create-local-option').click();
    const picker = page.getByTestId('standalone-folder-project-dialog');
    const field = picker.getByTestId('device-folder-path-input');
    await field.fill(path);
    await field.press('Enter');
    await waitFor(async () => await field.inputValue() === path && await picker.getByTestId('confirm-device-folder-picker-button').isEnabled(),
      10000, 'settled owned project path', 50, context.abortSignal);
    await picker.getByTestId('confirm-device-folder-picker-button').click();
    const dialog = page.getByTestId('local-project-create-dialog');
    await dialog.getByTestId('local-project-create-name-input').fill(name);
    await dialog.getByTestId('confirm-local-project-create-button').click();
    await dialog.waitFor({ state: 'detached', timeout: 30000 });
    await projectRow(name).waitFor({ timeout: 30000 });
  }
  await createProject(alpha, removedProject);
  await createProject(beta, keptProject);

  const betaRpc = await connect(beta, 'archive-other-seed');
  const visibleMatch = await seed(alphaRpc, 'Owned archive exact match');
  const hiddenMatch = await seed(alphaRpc, 'Owned archive hidden by search');
  const keptArchive = await seed(betaRpc, 'Owned archive in other project');
  const alphaActive = deleteAll ? await seed(alphaRpc, 'Owned active conversation in first project') : null;
  const keptActive = await seed(betaRpc, 'Owned active conversation');
  await closeRpcAndWait(alphaRpc);
  await closeRpcAndWait(betaRpc);

  await page.reload({ waitUntil: 'domcontentloaded' });
  async function archive(name, item) {
    const project = projectRow(name).getByTestId('project-item-button');
    if (await project.getAttribute('aria-expanded') !== 'true') await project.click();
    const row = page.getByTestId(`runtime-local-task-row-${item.taskId}`);
    await row.hover({ timeout: 30000 });
    await page.getByTestId(`runtime-local-task-archive-${item.taskId}`).click();
    await row.waitFor({ state: 'detached', timeout: 30000 });
  }
  await archive(removedProject, visibleMatch);
  await archive(removedProject, hiddenMatch);
  await archive(keptProject, keptArchive);

  const alphaRead = await connect(alpha, 'archive-target-readback');
  const betaRead = await connect(beta, 'archive-other-readback');
  const list = async (rpc, archived) => (await rpc.request('thread/list', { archived, limit: 30 })).threads;
  const ids = rows => rows.map(row => row.id).sort();
  const ownedAlpha = [visibleMatch.id, hiddenMatch.id].sort();
  const alphaActiveIds = alphaActive ? [alphaActive.id] : [];
  assert.deepEqual(ids(await list(alphaRead, true)), ownedAlpha);
  assert.deepEqual(ids(await list(alphaRead, false)), alphaActiveIds);
  assert.deepEqual(ids(await list(betaRead, true)), [keptArchive.id]);
  assert.deepEqual(ids(await list(betaRead, false)), [keptActive.id]);
  const keptArchivedBefore = await betaRead.request('thread/read', { threadId: keptArchive.id });
  const keptActiveBefore = await betaRead.request('thread/read', { threadId: keptActive.id });
  const alphaActiveBefore = alphaActive ? await alphaRead.request('thread/read', { threadId: alphaActive.id }) : null;

  await page.goto(`${gateway.baseUrl}${archivedRoute}`);
  const archivedPage = page.getByTestId('archived-conversations-settings-page');
  const rows = archivedPage.locator('[data-testid^="archived-item-"]');
  const rowNamed = title => rows.filter({ hasText: title });
  await rowNamed(keptArchive.title).waitFor({ timeout: 30000 });
  assert.equal(await rows.count(), 3);
  assert.equal(await archivedPage.getByRole('checkbox').count(), 0, 'Archived rows expose item actions and project groups');
  const search = archivedPage.getByTestId('archived-search-input');
  await search.fill(visibleMatch.title);
  await rowNamed(visibleMatch.title).waitFor();
  await rowNamed(hiddenMatch.title).waitFor({ state: 'detached' });
  await rowNamed(keptArchive.title).waitFor({ state: 'detached' });
  const group = archivedPage.locator('section[data-testid^="archived-group-"]').filter({ hasText: visibleMatch.title });
  const projectAction = group.locator('[data-testid^="archived-project-actions-"]');
  const deleteProject = page.locator('[data-testid^="archived-delete-project-"]');
  const scopedDialog = page.getByTestId('archived-project-delete-confirm-dialog');
  async function openProjectDelete() {
    await projectAction.click();
    await deleteProject.click();
    await scopedDialog.waitFor();
    const copy = await scopedDialog.innerText();
    assert.ok(copy.includes(removedProject) && /(?:2\s*个已归档任务|2 archived tasks)/i.test(copy), copy);
  }
  await openProjectDelete();
  await scopedDialog.getByTestId('archived-project-delete-confirm-dialog-cancel-button').click();
  await scopedDialog.waitFor({ state: 'detached' });
  await rowNamed(visibleMatch.title).waitFor();
  assert.deepEqual(ids(await list(alphaRead, true)), ownedAlpha, 'Cancelling keeps both matching and hidden archives');

  const allDialog = page.getByTestId('archived-bulk-delete-confirm-dialog');
  async function openAllDelete() {
    await archivedPage.getByTestId('archived-bulk-delete-button').click();
    await allDialog.waitFor();
    assert.match(await allDialog.innerText(), /(?:永久删除全部已归档任务|permanently delete all archived tasks)/i);
  }
  await openAllDelete();
  await allDialog.getByTestId('archived-bulk-delete-confirm-dialog-cancel-button').click();
  await allDialog.waitFor({ state: 'detached' });
  assert.deepEqual(ids(await list(betaRead, true)), [keptArchive.id]);

  await search.fill('');
  await archivedPage.getByTestId('archived-project-filter').click();
  await archivedPage.getByTestId('archived-project-filter-menu').getByRole('menuitemradio').filter({ hasText: keptProject }).click();
  await rowNamed(keptArchive.title).waitFor();
  await rowNamed(visibleMatch.title).waitFor({ state: 'detached' });
  let leaseFault;
  if (deleteAll) {
    await search.fill(keptArchive.title);
    assert.equal(await rows.count(), 1, 'Only the filtered project archive is visible');
    await openAllDelete();
    await allDialog.getByTestId('archived-bulk-delete-confirm-dialog-cancel-button').click();
    await allDialog.waitFor({ state: 'detached' });
    assert.deepEqual(ids(await list(alphaRead, true)), ownedAlpha);
    assert.deepEqual(ids(await list(betaRead, true)), [keptArchive.id]);
    if (recover) leaseFault = await makeOwnedLeaseReadOnly(context, keptArchive.id);
    await openAllDelete();
    await page.screenshot({ path: context.pathInArtifacts('archive-delete-all-with-project-filter.png') });
    await allDialog.getByTestId('archived-bulk-delete-confirm-dialog-confirm-button').click();
    if (!recover) await rowNamed(keptArchive.title).waitFor({ state: 'detached', timeout: 30000 });
  } else {
    await archivedPage.getByTestId('archived-project-filter').click();
    await archivedPage.getByTestId('archived-project-option-all').click();
    await search.fill(visibleMatch.title);
    await rowNamed(visibleMatch.title).waitFor();
    await rowNamed(keptArchive.title).waitFor({ state: 'detached' });
    await openProjectDelete();
    await scopedDialog.getByTestId('archived-project-delete-confirm-dialog-confirm-button').click();
    await rowNamed(visibleMatch.title).waitFor({ state: 'detached', timeout: 30000 });
  }

  const progress = page.getByTestId('archived-bulk-delete-background-progress');
  if (recover) {
    const operationError = archivedPage.getByTestId('archived-operation-error');
    await operationError.waitFor({ timeout: 30000 });
    assert.match(await operationError.innerText(), /session lease|permission denied/i);
    await progress.getByText(/2\s*\/\s*3/).waitFor({ timeout: 30000 });
    await rowNamed(keptArchive.title).waitFor();
    assert.equal(await rows.count(), 1, 'Only the original busy archive remains');
    assert.deepEqual(ids(await list(alphaRead, true)), []);
    assert.deepEqual(ids(await list(betaRead, true)), [keptArchive.id]);
    const after = await betaRead.request('thread/read', { threadId: keptArchive.id });
    assert.deepEqual(archivedTranscript(after), archivedTranscript(keptArchivedBefore));
    assert.equal(await leaseFault.historyDigest(), leaseFault.originalDigest);
    await page.screenshot({ path: context.pathInArtifacts('archive-partial-delete-owned-lease.png') });
    await context.writeArtifactJson('archive-partial-result.json', { busyArchiveId: keptArchive.id, deletedArchiveIds: ownedAlpha,
      nativeSessionAuthorityRejected: true, failedArchiveHistoryUnchanged: true, historySha256: leaseFault.originalDigest,
      modelProjection: { before: keptArchivedBefore.thread.model ?? null, after: after.thread.model ?? null },
      progress: { deleted: 2, total: 3 } });
    await leaseFault.restore();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await rowNamed(keptArchive.title).waitFor({ timeout: 30000 });
    assert.equal(await rows.count(), 1, 'The original busy archive survives reconnect');
    const reconnected = await connect(beta, 'archive-recovery-readback');
    assert.deepEqual(archivedTranscript(await reconnected.request('thread/read', { threadId: keptArchive.id })), archivedTranscript(keptArchivedBefore));
    assert.equal(await leaseFault.historyDigest(), leaseFault.originalDigest);
    await openAllDelete();
    await allDialog.getByTestId('archived-bulk-delete-confirm-dialog-cancel-button').click();
    await allDialog.waitFor({ state: 'detached' });
    assert.deepEqual(ids(await list(reconnected, true)), [keptArchive.id]);
    await openAllDelete();
    await allDialog.getByTestId('archived-bulk-delete-confirm-dialog-confirm-button').click();
    await archivedPage.getByTestId('archived-empty').waitFor({ timeout: 30000 });
    await progress.getByText(/1\s*\/\s*1/).waitFor({ timeout: 30000 });
    await assert.rejects(reconnected.request('thread/read', { threadId: keptArchive.id }), /not found|unknown thread/i);
  } else {
    await progress.getByText(deleteAll ? /3\s*\/\s*3/ : /2\s*\/\s*2/).waitFor({ timeout: 30000 });
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  if (deleteAll) await archivedPage.getByTestId('archived-empty').waitFor({ timeout: 30000 });
  else await rowNamed(keptArchive.title).waitFor({ timeout: 30000 });
  assert.equal(await rows.count(), deleteAll ? 0 : 1);
  assert.deepEqual(ids(await list(alphaRead, true)), []);
  assert.deepEqual(ids(await list(alphaRead, false)), alphaActiveIds, 'Deleting archives must leave the active list intact');
  for (const item of [visibleMatch, hiddenMatch]) {
    await assert.rejects(alphaRead.request('thread/read', { threadId: item.id }), /not found|unknown thread/i);
  }
  assert.deepEqual(ids(await list(betaRead, true)), deleteAll ? [] : [keptArchive.id]);
  assert.deepEqual(ids(await list(betaRead, false)), [keptActive.id]);
  if (deleteAll) await assert.rejects(betaRead.request('thread/read', { threadId: keptArchive.id }), /not found|unknown thread/i);
  else assert.deepEqual(await betaRead.request('thread/read', { threadId: keptArchive.id }), keptArchivedBefore);
  if (alphaActive) assert.deepEqual(await alphaRead.request('thread/read', { threadId: alphaActive.id }), alphaActiveBefore);
  assert.deepEqual(await betaRead.request('thread/read', { threadId: keptActive.id }), keptActiveBefore);
  assert.equal(model.requests.length, deleteAll ? 5 : 4, 'Only the explicit fixture turns can reach the loopback model');
  await page.screenshot({ path: context.pathInArtifacts(deleteAll ? 'archive-all-empty-after-reload.png' : 'archive-project-kept-after-reload.png') });
  const proof = deleteAll ? {
    deleteAllCancelledWhileProjectFiltered: true, archiveDeletionWasGlobalDespiteSearchAndProjectFilters: true,
    deletedIds: [...ownedAlpha, keptArchive.id].sort(), unchangedActiveIds: [...alphaActiveIds, keptActive.id].sort(),
    archivedListEmptyAfterReload: true, activeHistoriesUnchanged: true, replayedTurns: 0,
    ...(recover ? { partialFailureSurvivedReload: true, recoveredOriginalArchiveId: keptArchive.id, retriedOnlyRemainingArchive: true } : {}),
  } : { projectDeleteCancelledWithoutMutation: true, deleteAllCancelledWhileFiltered: true,
    deletedIds: ownedAlpha, retainedArchiveId: keptArchive.id, retainedActiveId: keptActive.id,
    hiddenSameProjectIncluded: true, unrelatedHistoriesUnchanged: true, replayedTurns: 0 };
  await context.writeArtifactJson('archive-project-delete-scope.json', proof);
  completed = true;
  return proof;
});
