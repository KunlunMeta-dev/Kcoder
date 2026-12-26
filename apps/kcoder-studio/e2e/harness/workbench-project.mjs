import { lstat, rename } from 'node:fs/promises';
import { waitFor } from './run-context.mjs';

// Disconnect only the test page's own Gateway sockets. A Windows app-server
// holds its working directory open while the project view is connected.
export async function observeProjectConnections(page, gateway) {
  if (process.platform !== 'win32') return;
  await page.addInitScript(origin => {
    const connections = new Set();
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        const url = new URL(this.url);
        if (url.origin !== origin || url.pathname !== '/rpc') return;
        connections.add(this);
        this.addEventListener('close', () => connections.delete(this), { once: true });
      }
    };
    window.addEventListener('kcoder-fixture-disconnect', () => {
      for (const socket of connections) socket.close(4001, 'Test project disconnected');
    }, { once: true });
  }, gateway.wsUrl);
}

export async function holdProjectDirectory(page, path, signal) {
  const held = path + '.held';
  if (process.platform !== 'win32') return rename(path, held);
  const owner = await lstat(path, { bigint: true });
  if (!owner.isDirectory()) throw new Error('Expected a fixture directory');
  await page.context().setOffline(true);
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('kcoder-fixture-disconnect')));
    await waitFor(async () => {
      // Retry only a known busy refusal while the same directory is still present.
      const current = await lstat(path, { bigint: true });
      if (current.dev !== owner.dev || current.ino !== owner.ino || !current.isDirectory())
        throw new Error('The fixture directory changed');
      const existing = await lstat(held).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (existing) throw new Error('Fixture destination is occupied');
      try { await rename(path, held); return true; }
      catch (error) { if (error.code !== 'EBUSY') throw error; return false; }
    }, 12000, 'the fixture directory to become idle', 200, signal);
  } finally {
    await page.context().setOffline(false);
  }
}

// Add a run-owned directory through the normal project picker.
export async function addLocalProject(page, path, name) {
  await page.getByTestId('projects-create-button').click();
  await page.getByTestId('project-create-local-option').click();
  const picker = page.getByTestId('standalone-folder-project-dialog');
  const folderInput = picker.getByTestId('device-folder-path-input');
  if (process.platform === 'win32') {
    await page.waitForFunction(() => /^[a-z]:[\\/]/i.test(document.querySelector('[data-testid="device-folder-path-input"]')?.value || ''));
    await folderInput.press('End');
    await page.keyboard.insertText(path);
    if ((await folderInput.inputValue()).replaceAll('\\', '/') !== path.replaceAll('\\', '/'))
      throw new Error('The absolute folder input changed');
  } else {
    await folderInput.fill(path);
  }
  await picker.getByTestId('confirm-device-folder-picker-button').click();
  const dialog = page.getByTestId('local-project-create-dialog');
  await dialog.getByTestId('local-project-create-name-input').fill(name);
  await dialog.getByTestId('confirm-local-project-create-button').click();
  const row = page.getByTestId('project-item').filter({ hasText: name }).first();
  await row.waitFor({ timeout: 30000 });
  return row;
}

// In a narrow editor the project selector collapses to its icon. Read the
// visible control and its accessible name in the same layout snapshot.
export async function composerProjectLabel(page) {
  return page.locator('[data-testid="project-work-button"]:visible').first().evaluate(button =>
    button.innerText.trim() || button.getAttribute('aria-label')?.trim() || '');
}
