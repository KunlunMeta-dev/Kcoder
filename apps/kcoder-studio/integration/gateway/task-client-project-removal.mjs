import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { startChromium } from '../../e2e/harness/chromium.mjs';
import { waitFor } from '../../e2e/harness/run-context.mjs';

export async function prepareProjectRemoval(context, gateway, workspace) {
  const marker = resolve(workspace, 'owned-project-removal-marker.txt');
  const markerText = 'Owned workspace must survive project removal.\n';
  await writeFile(marker, markerText, { flag: 'wx' });
  const original = await lstat(workspace);
  assert.ok(original.isDirectory() && !original.isSymbolicLink());
  const browser = await startChromium(context, { label: 'project-removing-client' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  const receipts = [];
  const parseFrame = payload => {
    try { return JSON.parse(payload.toString()); } catch { return null; }
  };
  page.on('websocket', socket => {
    const requests = new Set();
    socket.on('framesent', ({ payload }) => {
      const frame = parseFrame(payload);
      if (frame?.method === 'runtime.workspaces.remove' && frame.params?.workspacePath === workspace && frame.id !== undefined) {
        requests.add(frame.id);
      }
    });
    socket.on('framereceived', ({ payload }) => {
      const frame = parseFrame(payload);
      if (requests.delete(frame?.id)) receipts.push({ accepted: Boolean(frame.result) && frame.result.accepted !== false && !frame.error });
    });
  });
  await page.goto(gateway.baseUrl);
  await page.locator('input[name="token"]').fill(gateway.authToken);
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login')),
    page.locator('button[type="submit"]').click()]);
  await page.getByTestId('desktop-sidebar').waitFor({ timeout: 30_000 });

  const projectName = 'Owned project removal with active viewer';
  await page.getByTestId('projects-create-button').click();
  await page.getByTestId('project-create-local-option').click();
  const picker = page.getByTestId('standalone-folder-project-dialog');
  const pathInput = picker.getByTestId('device-folder-path-input');
  await pathInput.fill(workspace);
  await pathInput.press('Enter');
  const confirmFolder = picker.getByTestId('confirm-device-folder-picker-button');
  await waitFor(async () => await pathInput.inputValue() === workspace && await confirmFolder.isEnabled(),
    10_000, 'selected owned workspace', 50, context.abortSignal);
  await confirmFolder.click();
  const create = page.getByTestId('local-project-create-dialog');
  await create.getByTestId('local-project-create-name-input').fill(projectName);
  await create.getByTestId('confirm-local-project-create-button').click();
  await create.waitFor({ state: 'detached', timeout: 30_000 });
  const project = page.getByTestId('project-item').filter({ hasText: projectName });
  await project.waitFor({ timeout: 30_000 });
  const row = project.locator('[data-testid^="project-row-"]');
  const projectId = (await row.getAttribute('data-testid'))?.replace('project-row-', '');
  assert.match(projectId ?? '', /^\d+$/);

  return async function removeFromSidebar() {
    await project.hover();
    await page.getByTestId(`project-menu-${projectId}`).click();
    await page.getByTestId(`remove-project-${projectId}`).click();
    await page.getByTestId(`remove-project-dialog-${projectId}-confirm-button`).click();
    await row.waitFor({ state: 'detached', timeout: 30_000 });
    assert.deepEqual(receipts, [{ accepted: true }], 'the sidebar uses the owned workspace removal RPC exactly once');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('desktop-sidebar').waitFor({ timeout: 30_000 });
    assert.equal(await project.count(), 0, 'sidebar removal persists after reconnect');
    const current = await lstat(workspace);
    assert.ok(current.isDirectory() && !current.isSymbolicLink());
    assert.equal(current.ino, original.ino);
    assert.equal(current.dev, original.dev);
    assert.equal(await readFile(marker, 'utf8'), markerText);
    await page.screenshot({ path: context.pathInArtifacts('project-removed-while-original-turn-held.png') });
  };
}

export async function readOriginalProjectHistory(fixture, threadId) {
  assert.match(threadId, /^[A-Za-z0-9-]+$/);
  const histories = [];
  for (const root of [fixture.profile, fixture.workspace]) {
    for (const name of await readdir(root, { recursive: true })) {
      if (basename(name) === `${threadId}.jsonl`) histories.push(resolve(root, name));
    }
  }
  assert.equal(histories.length, 1, 'exactly one owned Native transcript exists');
  const file = histories[0];
  const metadata = await lstat(file);
  assert.ok(metadata.isFile() && !metadata.isSymbolicLink() && metadata.size <= 1024 * 1024);
  const bytes = await readFile(file);
  return { file, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
