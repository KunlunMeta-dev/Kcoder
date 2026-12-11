import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, powerMonitor } from 'electron';
import { createWindowResponsiveness } from '../../../desktop/window-responsiveness.mjs';
import { createWorkspaceOpenController, parseWorkspaceOpenRequest } from '../../../desktop/workspace-open-controller.mjs';
import { createFileOpenController, parseFileOpenRequests } from '../../../desktop/file-open-controller.mjs';
import { encodeOpenArguments, readOpenArguments } from '../../../desktop/open-arguments.mjs';

console.log('OWNED_MIGRATION_MODULE_LOADED');
const configPath = process.argv.find(value => value.startsWith('--owned-config='))?.slice('--owned-config='.length);
assert.ok(configPath);
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const directFiles = config.directFiles;
const filePlatform = directFiles ? 'win32' : process.platform;
app.setPath('userData', config.profile); app.setPath('sessionData', join(config.profile, 'session'));
let window, recovery, queue, fileQueue, finishing = false, phase = 'startup', decision = 0;
let directReads = 0;
let directSaves = 0;
const prompts = [];
const deadline = setTimeout(() => void finish(new Error('Owned desktop migration deadline exceeded')), 30_000);
async function finish(error, result) {
  if (finishing) return;
  console.log('OWNED_MIGRATION_FINISH', phase, error?.message ?? 'passed');
  finishing = true; clearTimeout(deadline); recovery?.dispose(); queue?.dispose(); fileQueue?.dispose();
  await writeFile(config.reportPath, JSON.stringify({ phase, error: error?.message ?? null, result }));
  window?.destroy(); app.exit(error ? 1 : 0);
}
async function until(read, label) {
  const end = Date.now() + 8_000;
  while (Date.now() < end) { if (await read()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error('Owned wait failed: ' + label);
}
if (!app.requestSingleInstanceLock(encodeOpenArguments(process.argv, process.cwd()))) { clearTimeout(deadline); app.quit(); }
else {
  const pending = [];
  fileQueue = createFileOpenController({ ipcMain,
    getWindow: () => window, getGatewayOrigin: () => config.origin, getOwnerKey: () => 'owned-local-account',
    getServers: async () => {
      assert.equal(directFiles, undefined, 'Direct preview must not locate a workspace');
      return [{ id: 'verified-native', transport: 'local', runtime: 'kcoder' }];
    },
    platform: filePlatform, ownsLocalSession: () => true,
    ...(directFiles ? {
      readLocalFile: async (path, kind) => {
        const owned = directFiles.find(file => file.path === path);
        assert.ok(owned, 'Read is bound to a file selected in the owned command line');
        assert.equal(kind, owned.kind);
        directReads++;
        return { bytes: new Uint8Array(await readFile(owned.source)), revision: kind === 'text' ? 'owned-revision' : null };
      },
      saveLocalFile: async (path, revision, content) => {
        const owned = directFiles[0];
        assert.equal(path, owned.path);
        assert.equal(revision, 'owned-revision');
        assert.equal(content, owned.edited);
        directSaves++;
        await writeFile(owned.source, content);
        return 'saved-revision';
      },
    } : {}),
  });
  const takeFile = () => window.webContents.executeJavaScript('window.kcoderDesktopHost.takeFileOpenRequests()');
  const bindFile = (delivery, workspaceRoot) => ({ id: delivery.id, deliveryId: delivery.deliveryId,
    serverId: 'verified-native', workspaceRoot, rootIdentity: 'owned-test-root' });
  const callFile = (method, value) =>
    window.webContents.executeJavaScript(`window.kcoderDesktopHost.${method}(${JSON.stringify(value)})`);
  fileQueue.enqueue(parseFileOpenRequests(process.argv, filePlatform));
  process.on('uncaughtException', error => void finish(error));
  process.on('unhandledRejection', error => void finish(error));
  app.on('second-instance', (_event, argv, cwd, original) => {
    console.log('OWNED_MIGRATION_SECOND_EVENT');
    try {
      const command = readOpenArguments(argv, cwd, original);
      const request = parseWorkspaceOpenRequest(command.argv, command.cwd);
      console.log('OWNED_MIGRATION_SECOND_PARSED');
      if (queue) queue.enqueue(request); else pending.push(request);
      fileQueue.enqueue(parseFileOpenRequests(command.argv, filePlatform));
      console.log('OWNED_MIGRATION_SECOND_QUEUED');
    } catch (error) { void finish(error); }
  });
  void app.whenReady().then(async () => {
    console.log('OWNED_MIGRATION_APP_READY');
    try {
      window = new BrowserWindow({ width: 640, height: 480, show: true, webPreferences: {
        sandbox: true, nodeIntegration: false, contextIsolation: true,
        preload: fileURLToPath(new URL('../../../desktop/menu-preload.cjs', import.meta.url)),
        additionalArguments: ['--kcoder-local-workspace-open', '--kcoder-local-file-open',
          ...(directFiles ? ['--kcoder-local-file-preview'] : [])],
      } });
      fileQueue.attachWindow(window);
      queue = createWorkspaceOpenController({ ipcMain, getWindow: () => window, getGatewayOrigin: () => config.origin,
        getServers: async () => [{ id: 'selected-ssh', transport: 'ssh' }, { id: 'verified-native', transport: 'local' }] });
      queue.enqueue(parseWorkspaceOpenRequest(process.argv, process.cwd()));
      pending.splice(0).forEach(request => queue.enqueue(request));
      recovery = createWindowResponsiveness({ powerMonitor, getGatewayOrigin: () => config.origin, timeoutMs: 150,
        locale: 'en', dialog: { showMessageBox: async (_window, options) => { prompts.push(options); return { response: decision }; } } });
      recovery.attach(window);
      window.webContents.on('console-message', event => console.log('OWNED_RENDERER', event.message));
      console.log('OWNED_MIGRATION_WINDOW_CREATED');
      await window.loadURL(config.origin); window.focus();
      await until(() => window.isFocused(), 'owned window focus');
      if (directFiles) {
        phase = 'direct-cold-open';
        const preview = async (delivery, fixture) => {
          assert.equal(delivery.path, fixture.path);
          assert.equal(delivery.localPreview, true);
          assert.deepEqual(delivery.localTargetIds, []);
          const identity = { id: delivery.id, deliveryId: delivery.deliveryId };
          await assert.rejects(callFile('acknowledgeFileOpen', { ...identity, status: 'opened' }));
          await assert.rejects(callFile('readLocalFileOpen', { ...identity, deliveryId: 'wrong-delivery' }));
          const { bytes, editable } = await callFile('readLocalFileOpen', identity);
          assert.ok(bytes instanceof Uint8Array);
          assert.deepEqual(Buffer.from(bytes), await readFile(fixture.source));
          assert.equal(editable, fixture.kind === 'text');
          await assert.rejects(callFile('saveLocalFileOpen', { ...identity, content: 'Before acknowledgement' }));
          assert.deepEqual(await callFile('acknowledgeFileOpen', { ...identity, status: 'opened' }), { status: 'opened' });
          if (fixture.edited) {
            await callFile('saveLocalFileOpen', { ...identity, content: fixture.edited });
            assert.equal(await readFile(fixture.source, 'utf8'), fixture.edited);
            await callFile('releaseLocalFileOpen', identity);
          }
          await assert.rejects(callFile('saveLocalFileOpen', { ...identity, content: 'No current edit authority' }));
        };
        const [cold] = await takeFile();
        await preview(cold, directFiles[0]);
        assert.deepEqual(await takeFile(), []);
        phase = 'direct-second-instance'; await writeFile(config.readyPath, '{}');
        await until(async () => (await takeFile()).length === 1, 'direct second-instance request');
        const [hot] = await takeFile();
        await preview(hot, directFiles[1]);
        const [unsupported] = await takeFile();
        assert.equal(unsupported.error, 'unsupported_type');
        assert.equal(unsupported.path, '');
        assert.deepEqual(await callFile('acknowledgeFileOpen', {
          id: unsupported.id, deliveryId: unsupported.deliveryId, status: 'rejected',
        }), { status: 'rejected' });
        assert.deepEqual(await takeFile(), []);
        assert.deepEqual(await window.webContents.executeJavaScript('window.hostMigration.opened'), []);
        assert.equal(directReads, 2);
        assert.equal(directSaves, 1);
        await finish(null, { realSecondInstance: true, directFileOpenIpc: {
          cold: true, secondInstance: true, exactBytes: true, workspaceOpened: false,
          noWorkspaceLookup: true, textSavedToSelectedFile: true, binaryReadOnly: true,
          nativeFileFixture: true, argumentPlatform: filePlatform,
        } });
        return;
      }
      await until(async () => (await window.webContents.executeJavaScript('window.hostMigration?.opened.length')) === 1, 'cold-start request');
      const [coldFile] = await takeFile();
      assert.equal(coldFile.path, join(config.firstWorkspace, 'cold start.md'));
      assert.deepEqual(coldFile.localTargetIds, ['verified-native']);
      const coldBinding = bindFile(coldFile, config.firstWorkspace);
      await assert.rejects(callFile('acknowledgeFileOpen', { ...coldBinding, status: 'opened' }), /workspace binding/);
      assert.equal(await callFile('bindFileOpenRequest', coldBinding), true);
      assert.deepEqual(await callFile('acknowledgeFileOpen', { ...coldBinding, status: 'opened' }), { status: 'opened' });
      console.log('OWNED_MIGRATION_FIRST_REQUEST_OPENED');
      phase = 'second-instance'; await writeFile(config.readyPath, '{}');
      await until(async () => (await window.webContents.executeJavaScript('window.hostMigration.opened.length')) === 2, 'real second-instance request');
      console.log('OWNED_MIGRATION_SECOND_OPENED');
      const opened = await window.webContents.executeJavaScript('window.hostMigration.opened');
      assert.equal(opened[0].serverId, 'verified-native'); assert.equal(opened[0].path, config.firstWorkspace);
      assert.equal(opened[1].serverId, 'verified-native'); assert.equal(opened[1].path, config.secondWorkspace);
      assert.deepEqual(await window.webContents.executeJavaScript('window.hostMigration.errors'), []);
      await until(async () => (await window.webContents.executeJavaScript('window.kcoderDesktopHost.takeWorkspaceOpenRequests()')).length === 0, 'request acknowledgements');
      const [hotFile] = await takeFile();
      assert.equal(hotFile.path, join(config.secondWorkspace, 'second instance.drawio'));
      const hotBinding = bindFile(hotFile, config.secondWorkspace);
      assert.equal(await callFile('bindFileOpenRequest', hotBinding), true);
      console.log('OWNED_MIGRATION_PAINT_PHASE');
      phase = 'paint'; assert.equal(await recovery.probe(window), 'responsive');
      await window.webContents.executeJavaScript("document.querySelector('textarea').value = 'owned unsent draft'; window.requestAnimationFrame = () => 1; true");
      assert.equal(await recovery.probe(window), 'waiting');
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('textarea').value"), 'owned unsent draft');
      assert.equal(prompts[0].defaultId, 0); assert.match(prompts[0].detail, /unsent drafts/);
      console.log('OWNED_MIGRATION_RELOAD_PHASE');
      phase = 'reload'; decision = 1;
      const loaded = once(window.webContents, 'did-finish-load');
      assert.equal(await recovery.probe(window), 'reload-requested'); await loaded;
      assert.equal(await recovery.probe(window), 'responsive');
      const [reloadedFile] = await takeFile();
      assert.equal(reloadedFile.id, hotFile.id);
      assert.notEqual(reloadedFile.deliveryId, hotFile.deliveryId);
      await assert.rejects(callFile('acknowledgeFileOpen', { ...hotBinding, status: 'opened' }), /delivery changed/);
      assert.deepEqual(await callFile('acknowledgeFileOpen', {
        id: reloadedFile.id, deliveryId: reloadedFile.deliveryId, status: 'cancelled',
      }), { status: 'cancelled' });
      const [unsupported] = await takeFile();
      assert.equal(unsupported.error, 'unsupported_type');
      assert.equal(unsupported.path, '');
      assert.deepEqual(await callFile('acknowledgeFileOpen', {
        id: unsupported.id, deliveryId: unsupported.deliveryId, status: 'rejected',
      }), { status: 'rejected' });
      assert.deepEqual(await takeFile(), []);
      console.log('OWNED_MIGRATION_CRASH_PHASE');
      phase = 'crash';
      const recovered = once(window.webContents, 'did-finish-load');
      const rendererPid = window.webContents.getOSProcessId();
      assert.ok(rendererPid > 0 && rendererPid !== process.pid);
      process.kill(rendererPid, 'SIGKILL'); await recovered;
      assert.equal(await recovery.probe(window), 'responsive');
      await finish(null, { opened, realSecondInstance: true, waitPreservedDraft: true, reloadRecovered: true,
        rendererCrashRecovered: true, prompts: prompts.length, backendTurns: 0,
        fileOpenIpc: { cold: true, secondInstance: true, reloadRetiredDelivery: true, fifoSettled: true } });
    } catch (error) { await finish(error); }
  });
}
