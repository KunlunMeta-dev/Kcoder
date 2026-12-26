import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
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
let rejectedDirectories = 0;
const fileReceipts = [];
const navigations = [];
const prompts = [];
const deadline = setTimeout(() => void finish(new Error('Owned desktop migration deadline exceeded')), config.workbenchPreview ? 55_000 : 30_000);
async function finish(error, result) {
  if (finishing) return;
  const message = error ? (error.message ?? String(error)) : null;
  console.log('OWNED_MIGRATION_FINISH', phase, message ?? 'passed');
  finishing = true;
  clearTimeout(deadline);
  let previewFailure;
  if (error && config.renderedPreview && window && !window.isDestroyed()) {
    previewFailure = await window.webContents.executeJavaScript(`({
      fixtureLoaded: Boolean(window.ownedRenderedFilePreview),
      ordinaryPreviewVisible: Boolean(document.querySelector('[data-testid="external-file-preview"]')),
      browserDocumentVisible: Boolean(document.querySelector('[data-testid="workspace-browser-document"]')),
      rejectionVisible: Boolean(document.querySelector('[data-testid="external-file-open-error"]')),
    })`).catch(() => null);
    await window.webContents.capturePage()
      .then(image => writeFile(config.previewSnapshots['preview-failure'], image.toPNG(), { flag: 'wx' }))
      .catch(() => {});
  }
  recovery?.dispose(); queue?.dispose(); fileQueue?.dispose();
  await writeFile(config.reportPath, JSON.stringify({ phase, error: message, result, previewFailure }));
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
  const fileIpc = config.renderedPreview ? {
    handle(channel, handler) {
      ipcMain.handle(channel, async (event, input) => {
        const result = await handler(event, input);
        if (channel === 'kcoder:file-open:ack') fileReceipts.push({ id: input.id, status: result.status });
        return result;
      });
    },
    removeHandler: channel => ipcMain.removeHandler(channel),
  } : ipcMain;
  fileQueue = createFileOpenController({ ipcMain: fileIpc,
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
        if (owned.directory) {
          assert.ok((await lstat(owned.source)).isDirectory());
          rejectedDirectories++;
          throw new Error('external_file_unavailable');
        }
        directReads++;
        return { bytes: new Uint8Array(await readFile(owned.source)), revision: kind === 'text' ? 'owned-revision' : null };
      },
      ...(!config.renderedPreview ? {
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
      window = new BrowserWindow({ width: config.renderedPreview ? 1100 : 640, height: config.renderedPreview ? 780 : 480, show: true, webPreferences: {
        sandbox: true, nodeIntegration: false, contextIsolation: true,
        preload: fileURLToPath(new URL('../../../desktop/menu-preload.cjs', import.meta.url)),
        additionalArguments: ['--kcoder-local-workspace-open', '--kcoder-local-file-open',
          ...(directFiles ? ['--kcoder-local-file-preview'] : [])],
      } });
      fileQueue.attachWindow(window);
      if (config.renderedPreview) ipcMain.handle('kcoder:html-preview:capabilities', () => ({ isolatedHtml: false }));
      queue = createWorkspaceOpenController({ ipcMain, getWindow: () => window, getGatewayOrigin: () => config.origin,
        getServers: async () => [{ id: 'selected-ssh', transport: 'ssh' }, { id: 'verified-native', transport: 'local' }] });
      queue.enqueue(parseWorkspaceOpenRequest(process.argv, process.cwd()));
      pending.splice(0).forEach(request => queue.enqueue(request));
      recovery = createWindowResponsiveness({ powerMonitor, getGatewayOrigin: () => config.origin, timeoutMs: 150,
        locale: 'en', dialog: { showMessageBox: async (_window, options) => { prompts.push(options); return { response: decision }; } } });
      recovery.attach(window);
      window.webContents.on('console-message', event => console.log('OWNED_RENDERER', event.message));
      if (config.renderedPreview) window.webContents.on('did-start-navigation', (event, url) => navigations.push(event.url ?? url));
      console.log('OWNED_MIGRATION_WINDOW_CREATED');
      await window.loadURL(config.origin); window.focus();
      await until(() => window.isFocused(), 'owned window focus');
      if (config.renderedPreview) {
        await verifyRenderedFileOpen();
        return;
      }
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

async function verifyRenderedFileOpen() {
  const contents = window.webContents;
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
  const preferences = contents.getLastWebPreferences();
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  contents.debugger.attach('1.3');
  // Snapshot the isolated frame through DevTools without executing script inside it.
  const frameSessions = new Set();
  contents.debugger.on('message', (_event, method, params) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') frameSessions.add(params.sessionId);
    if (method === 'Target.detachedFromTarget') frameSessions.delete(params.sessionId);
  });
  await contents.debugger.sendCommand('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  });
  const script = expression => contents.executeJavaScript(expression);
  const selector = testId => `[data-testid="${testId}"]`;
  const available = testId => script(`Boolean(document.querySelector(${JSON.stringify(selector(testId))}))`);
  const press = css => script(`(() => {
    const button = document.querySelector(${JSON.stringify(css)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  const dock = selector('workspace-external-file');
  const persistedLayout = () => script(`Object.entries(localStorage)
    .filter(([key]) => /^(?:kcoder|wework)\.desktop\.pane-workspace\.v1:/.test(key))
    .sort(([first], [second]) => first.localeCompare(second))`);
  let originalLayout;
  const originalPanelRestored = async () => {
    await until(async () => !(await available('workspace-external-file')) && await available('workspace-file-tree-container'), 'ordinary file panel restored');
    assert.deepEqual(await persistedLayout(), originalLayout);
  };
  const snapshot = async name => {
    await writeFile(config.previewSnapshots[name], (await contents.capturePage()).toPNG(), { flag: 'wx' });
  };
  const close = async testId => {
    const closingDock = config.workbenchPreview && testId === 'external-file-preview';
    const visiblePath = () => script(`document.querySelector(${JSON.stringify(`${dock} > section > div p[title]`)})?.getAttribute('title') || ''`);
    const filePath = closingDock ? await visiblePath() : '';
    assert.equal(await press(closingDock ? `${dock} > section > div button[aria-label]` : selector(`${testId}-close`)), true);
    if (closingDock) {
      assert.ok(filePath);
      await until(async () => await visiblePath() !== filePath, 'current file removed before any queued successor');
      assert.deepEqual(await persistedLayout(), originalLayout);
    } else await until(async () => !(await available(testId)), `close ${testId}`);
  };
  const expectReceipt = async (count, status) => {
    await until(() => fileReceipts.length >= count, `renderer received ${status} receipt ${count}`);
    assert.equal(fileReceipts[count - 1].status, status);
  };
  const renderedText = async (marker, documentUrl) => {
    for (const session of [undefined, ...frameSessions]) {
      const snapshot = await contents.debugger.sendCommand('DOMSnapshot.captureSnapshot', { computedStyles: [] }, session).catch(() => null);
      if (!snapshot) continue;
      const { documents, strings } = snapshot;
      if (documents.some(document => (!documentUrl || strings[document.documentURL] === documentUrl) &&
        (document.layout.text.some(index => strings[index]?.includes(marker)) ||
          document.layout.nodeIndex.some(index => strings[document.nodes.nodeValue[index]]?.includes(marker))))) return true;
    }
    return false;
  };
  const inspectHtml = async (file, snapshotName, receiptCount) => {
    await until(() => available('workspace-browser-document'), `${snapshotName} in built-in browser document component`);
    if (config.workbenchPreview) {
      assert.equal(await script(`Boolean(document.querySelector(${JSON.stringify(`${dock} ${selector('workspace-browser-document')}`)}))`), true);
      assert.deepEqual(await persistedLayout(), originalLayout);
    }
    const frameSelector = selector('workspace-browser-document-frame');
    await until(() => renderedText(file.marker, 'about:srcdoc'), `${snapshotName} painted a document heading`);
    const boundary = await script(`(() => {
      const frame = document.querySelector(${JSON.stringify(frameSelector)});
      return { src: frame.getAttribute('src'), sandbox: frame.getAttribute('sandbox'),
        scriptTag: frame.srcdoc.includes('<script>'), marker: frame.srcdoc.includes(${JSON.stringify(file.marker)}) };
    })()`);
    assert.deepEqual(boundary, { src: null, sandbox: '', scriptTag: false, marker: true });
    await expectReceipt(receiptCount, 'opened');
    await snapshot(snapshotName);
    await close('external-file-preview');
  };

  if (config.workbenchPreview) {
    phase = 'prepare-real-workbench';
    await until(() => available('chat-message-input'), 'actual Studio composer');
    await until(() => press(selector('toggle-right-workspace-panel-button')), 'open the actual right panel');
    await until(() => press(selector('right-workspace-file-option')), 'select the existing files panel');
    await until(() => available('workspace-file-tree-container'), 'initial regular files panel');
    originalLayout = await persistedLayout();
  } else {
    phase = 'render-cold-html';
    await inspectHtml(directFiles[0], 'cold-html', 1);
  }
  const draft = 'OWNED_UNSENT_DRAFT_AFTER_COLD_OPEN';
  const draftSelector = selector(config.workbenchPreview ? 'chat-message-input' : 'owned-composer-draft');
  await script(`document.querySelector(${JSON.stringify(draftSelector)}).focus()`);
  await contents.insertText(draft);
  const readDraft = () => script(`(() => {
    const element = document.querySelector(${JSON.stringify(draftSelector)});
    return element.value ?? element.innerText.trim();
  })()`);
  await until(async () => await readDraft() === draft, 'owned draft was entered');
  phase = 'render-hot-html';
  await writeFile(config.readyPath, '{}');
  if (config.workbenchPreview) {
    await inspectHtml(directFiles[0], 'cold-html', 1);
    await originalPanelRestored();
    await writeFile(`${config.readyPath}.next`, '{}');
  }
  await inspectHtml(directFiles[1], 'hot-html', 2);

  phase = 'render-hot-markdown';
  await until(() => script(`document.querySelector(${JSON.stringify(selector('external-file-preview'))})?.textContent?.includes(${JSON.stringify(directFiles[2].marker)})`), 'non-HTML file rendered as existing preview');
  if (config.workbenchPreview) assert.equal(await script(`Boolean(document.querySelector(${JSON.stringify(`${dock} ${selector('external-file-preview')}`)}))`), true);
  assert.equal(await available('workspace-browser-document'), false);
  await expectReceipt(3, 'opened');
  await snapshot('hot-markdown');
  await close('external-file-preview');

  phase = 'render-hot-code';
  await until(async () => await available('workspace-file-preview-code-view') && await renderedText(directFiles[3].marker), 'source file rendered in WorkspaceFilePreview');
  assert.equal(await available('workspace-browser-document'), false);
  await expectReceipt(4, 'opened');
  await snapshot('hot-code');
  await close('external-file-preview');

  phase = 'reject-directory-and-url';
  for (const receiptCount of [5, 6]) {
    await until(() => available('external-file-open-error'), 'file-open rejection was shown');
    assert.equal(await available('workspace-browser-document'), false);
    assert.equal(await available('external-file-preview'), false);
    await expectReceipt(receiptCount, 'rejected');
    if (receiptCount === 5) await snapshot('rejected-directory');
    await close('external-file-open-error');
  }
  await until(() => fileQueue.pendingCount === 0, 'file deliveries settled');
  assert.equal(await readDraft(), draft);
  if (config.workbenchPreview) {
    await originalPanelRestored();
    assert.equal(await script(`document.querySelectorAll(${JSON.stringify(selector('message-user'))}).length`), 0);
    assert.deepEqual(await persistedLayout(), originalLayout);
  } else assert.equal(await script('window.ownedRenderedFilePreview.submitted'), 0);
  assert.equal(directReads, 4);
  assert.equal(directSaves, 0);
  assert.equal(rejectedDirectories, 1);
  assert.equal(new Set(fileReceipts.map(receipt => receipt.id)).size, 6);
  assert.ok(navigations.every(url => url === 'about:blank' || url === 'about:srcdoc' || new URL(url).origin === config.origin));
  contents.debugger.detach();
  await finish(null, { realSecondInstance: true, argumentPlatform: 'win32', coldHtml: !config.workbenchPreview, hotHtml: true,
    htmlPreview: 'static-sandboxed-srcdoc', ordinaryMarkdown: true, ordinaryCode: true, rejectedDirectories, executableUrlRejected: true,
    draftPreserved: true, submitted: 0, readOnly: true, sandboxedRenderer: true,
    ...(config.workbenchPreview ? { actualWorkbench: true, deliveryProcesses: 2, ordinaryPanelRestored: true, persistedLayoutUnchanged: true } : {}),
    receipts: fileReceipts.map(receipt => receipt.status) });
}
