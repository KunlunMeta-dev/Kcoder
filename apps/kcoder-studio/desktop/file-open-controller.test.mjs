import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createFileOpenController,
  parseFileOpenRequests,
} from './file-open-controller.mjs';
import {
  WORKSPACE_EXTERNAL_FILE_EXTENSIONS,
  workspaceExternalFileFormat,
} from '../shared/workspaceFileFormats.mjs';

const windowsRoot = 'D:\\My documents';
const firstPath = `${windowsRoot}\\手册.Markdown`;
const secondPath = `${windowsRoot}\\report.pdf`;

function fixture(options = {}) {
  const handlers = new Map();
  const messages = [];
  const origin = 'http://127.0.0.1:9899';
  const target = { id: 'local', runtime: 'kcoder', transport: 'local', profile: 'original' };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: origin + '/' },
    getURL: () => origin + '/',
    send: name => messages.push(name),
  });
  const window = { webContents, isDestroyed: () => false };
  let owner = 'owner-1';
  let getServers = async () => [target, {
    id: 'remote', runtime: 'kcoder', transport: 'ssh',
  }];
  const open = createFileOpenController({
    ipcMain: {
      handle: (name, handler) => handlers.set(name, handler),
      removeHandler: name => handlers.delete(name),
    },
    getWindow: () => window,
    getGatewayOrigin: () => origin,
    getOwnerKey: () => owner,
    getServers: () => getServers(),
    platform: 'win32',
    ...options,
  });
  open.attachWindow(window);
  webContents.emit('dom-ready');
  const event = () => ({ sender: webContents, senderFrame: webContents.mainFrame });
  const pending = (from = event()) => handlers.get('kcoder:file-open:pending')(from);
  const bind = (request, from = event()) => handlers.get('kcoder:file-open:bind')(from, request);
  const ack = (request, from = event()) => handlers.get('kcoder:file-open:ack')(from, request);
  const readLocal = (request, from = event()) => handlers.get('kcoder:file-open:read-local')(from, request);
  const saveLocal = (request, from = event()) => handlers.get('kcoder:file-open:save-local')(from, request);
  const releaseLocal = (request, from = event()) => handlers.get('kcoder:file-open:release-local')(from, request);
  return {
    open, event, pending, bind, ack, readLocal, saveLocal, releaseLocal, target, messages, handlers,
    setOwner: value => { owner = value; },
    setGetServers: value => { getServers = value; },
    beginNavigation: options => webContents.emit('did-start-navigation', options),
    documentReady: () => webContents.emit('dom-ready'),
    reload: () => {
      webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      webContents.mainFrame = { url: origin + '/' };
      webContents.emit('dom-ready');
    },
  };
}

const requestKey = ({ id, deliveryId }) => ({ id, deliveryId });
const rootBinding = delivery => ({
  ...requestKey(delivery), serverId: 'local', workspaceRoot: windowsRoot, rootIdentity: 'volume-directory-1',
});

test('Windows file arguments preserve valid paths and isolate unsafe or unsupported items', () => {
  assert.deepEqual(parseFileOpenRequests([
    'KCoder Studio.exe', '--open-file', firstPath,
    '--open-file', '\\\\server\\share\\remote.md',
    '--open-file', 'C:\\documents\\deal.md:secret',
    '--open-file', 'file:///C:/documents/manual.md',
    '--open-file', 'C:\\documents\\..\\private.txt',
    '--open-file', '\\\\?\\C:\\manual.md',
    '--open-file', 'C:\\documents\\NUL.md',
    '--open-file', 'C:\\documents\\manual.exe',
    '--open-file', '--open-file', secondPath,
    '--', '--open-file', 'C:\\ignored.md',
  ], 'win32'), [
    { path: firstPath },
    ...Array.from({ length: 6 }, () => ({ path: '', error: 'invalid_path' })),
    { path: '', error: 'unsupported_type' },
    { path: '', error: 'invalid_path' },
    { path: secondPath },
  ]);
  const longPath = 'E:\\' + Array.from({ length: 6 }, () => 'folder'.repeat(10)).join('\\') + '\\a.md';
  assert.deepEqual(parseFileOpenRequests(['app', '--open-file', longPath], 'win32'), [{ path: longPath }]);
});

test('a packaged Windows executable can accept one bare Shell file path', () => {
  const bare = { allowBare: true };
  assert.deepEqual(parseFileOpenRequests(['app.exe', firstPath], 'win32', bare), [{ path: firstPath }]);
  assert.deepEqual(parseFileOpenRequests(['app.exe', firstPath], 'win32'), []);
  assert.deepEqual(parseFileOpenRequests(['electron.exe', 'main.mjs', firstPath], 'win32', bare), []);
  assert.deepEqual(parseFileOpenRequests(['app.exe', '--open-workspace', firstPath], 'win32', bare), []);
  assert.deepEqual(parseFileOpenRequests(['app.exe', '\\\\server\\share\\remote.md'], 'win32', bare),
    [{ path: '', error: 'invalid_path' }]);
});

test('renderer-supported external formats distinguish active text and passive documents', () => {
  for (const file of ['index.html', 'diagram.svg', 'playlist.m3u8']) {
    assert.equal(workspaceExternalFileFormat(file).preview, 'source');
    assert.equal(workspaceExternalFileFormat(file).kind, 'text');
  }
  assert.equal(workspaceExternalFileFormat('手册.MARKDOWN').preview, 'markdown');
  assert.deepEqual(workspaceExternalFileFormat('picture.JPEG'), {
    extension: 'jpeg', kind: 'binary', preview: 'document', mimeType: 'image/jpeg',
  });
  for (const extension of ['pdf', 'ods', 'wmv', 'drawio', 'dwg', 'glb', 'zip', 'xmind']) {
    assert.equal(WORKSPACE_EXTERNAL_FILE_EXTENSIONS.includes(extension), extension !== 'wmv');
  }
  assert.equal(workspaceExternalFileFormat('program.exe'), null);
});

test('full package includes file-open while Remote omits the bridge controller', async () => {
  const full = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const remote = JSON.parse(await readFile(new URL('../electron-builder.remote.json', import.meta.url), 'utf8'));
  assert.ok(full.build.files.includes('desktop/file-open-controller.mjs'));
  assert.ok(full.build.files.includes('shared/workspaceFileFormats.mjs'));
  assert.equal(remote.files.includes('desktop/file-open-controller.mjs'), false);
});

test('serial delivery waits for a current bound preview result and ACK is idempotent', async () => {
  const f = fixture();
  f.open.enqueue([{ path: firstPath }, { path: '', error: 'invalid_path' }, { path: secondPath }]);
  const [first] = await f.pending();
  assert.equal(first.path, firstPath);
  assert.deepEqual(first.localTargetIds, ['local']);
  assert.deepEqual(await f.pending(), [first]);
  const opened = { ...rootBinding(first), status: 'opened' };
  await assert.rejects(f.ack(opened), /workspace binding/);
  await assert.rejects(f.bind({ ...rootBinding(first), serverId: 'remote' }), /target changed/);
  await assert.rejects(f.bind({ ...rootBinding(first), workspaceRoot: windowsRoot + '2' }), /binding/);
  assert.equal(await f.bind(rootBinding(first)), true);
  assert.deepEqual(await f.ack(opened), { status: 'opened' });
  assert.deepEqual(await f.ack(opened), { status: 'opened' });
  await assert.rejects(f.ack({ ...opened, status: 'cancelled' }), /Conflicting/);
  const [bad] = await f.pending();
  assert.equal(bad.error, 'invalid_path');
  await f.ack({ ...requestKey(bad), status: 'rejected' });
  const [second] = await f.pending();
  assert.equal(second.path, secondPath);
  await f.ack({ ...requestKey(second), status: 'cancelled' });
  assert.deepEqual(await f.pending(), []);
  assert.equal(f.open.pendingCount, 0);
  assert.equal(f.messages.length, 3);
});

test('a Windows file intent reads only the Shell-selected file without target registration', async () => {
  const reads = [];
  const bytes = new TextEncoder().encode('# File content');
  const f = fixture({
    getServers: () => assert.fail('Local preview must not enumerate workspace targets'),
    ownsLocalSession: () => true,
    readLocalFile: async (path, kind) => { reads.push([path, kind]); return { bytes, revision: 'read-rev' }; },
  });
  f.open.enqueue([{ path: firstPath }, { path: secondPath }]);
  const [first] = await f.pending();
  assert.equal(first.localPreview, true);
  assert.deepEqual(first.localTargetIds, []);
  const opened = { ...requestKey(first), status: 'opened' };
  await assert.rejects(f.ack(opened), /local read/);
  await assert.rejects(f.bind(rootBinding(first)), /workspace binding/);
  await assert.rejects(f.readLocal({ ...requestKey(first), path: secondPath }), /delivery identity/);
  await assert.rejects(f.readLocal(requestKey(first), { ...f.event(), senderFrame: { url: 'https://outside.invalid/' } }),
    /primary local desktop/);
  assert.deepEqual(reads, []);
  assert.deepEqual(await f.readLocal(requestKey(first)), { bytes, editable: false });
  await assert.rejects(f.readLocal(requestKey(first)), /cannot be read/);
  assert.deepEqual(await f.ack(opened), { status: 'opened' });
  assert.deepEqual(await f.ack(opened), { status: 'opened' });
  const [second] = await f.pending();
  assert.equal(second.path, secondPath);
  await assert.rejects(f.readLocal(requestKey(first)), /delivery changed/);
  assert.deepEqual(reads, [[firstPath, 'text']]);
  f.open.dispose();
  for (const method of ['read-local', 'save-local', 'release-local'])
    assert.equal(f.handlers.has(`kcoder:file-open:${method}`), false);
});

test('an in-flight local read cannot deliver bytes after the frame or desktop session changes', async () => {
  let session = true;
  let resolveRead;
  let readStarted;
  const started = new Promise(resolve => { readStarted = resolve; });
  const f = fixture({
    ownsLocalSession: () => session,
    readLocalFile: () => new Promise(resolve => { resolveRead = resolve; readStarted(); }),
  });
  f.open.enqueue([{ path: secondPath }]);
  session = false;
  assert.deepEqual(await f.pending(), []);
  session = true;
  const [first] = await f.pending();
  const firstFrame = f.event();
  const read = f.readLocal(requestKey(first));
  await started;
  f.reload();
  const [replacement] = await f.pending();
  assert.equal(replacement.id, first.id);
  assert.notEqual(replacement.deliveryId, first.deliveryId);
  resolveRead({ bytes: Uint8Array.of(1), revision: null });
  await assert.rejects(read, /primary local desktop|owner changed/);
  await assert.rejects(f.readLocal(requestKey(first), firstFrame), /primary local desktop/);
  assert.equal(f.open.pendingCount, 1);
  f.setOwner('owner-2');
  const [retired] = await f.pending();
  assert.equal(retired.error, 'owner_changed');
  assert.equal(retired.path, '');
  await assert.rejects(f.readLocal(requestKey(retired)), /cannot be read/);
});

test('sequential local saves use the host-owned path and advancing revision', async () => {
  const writes = [];
  let finishSave;
  let saveStarted;
  const started = new Promise(resolve => { saveStarted = resolve; });
  const f = fixture({
    getServers: () => assert.fail('Editing must not enumerate workspace targets'),
    ownsLocalSession: () => true,
    readLocalFile: async () => ({ bytes: Uint8Array.of(65), revision: 'before' }),
    saveLocalFile: (path, revision, content) => {
      writes.push({ path, revision, content });
      return writes.length === 1
        ? new Promise(resolve => { finishSave = resolve; saveStarted(); })
        : Promise.resolve('after-second');
    },
  });
  f.open.enqueue([{ path: firstPath }, { path: secondPath }]);
  const [first] = await f.pending();
  const identity = requestKey(first);
  const save = { ...identity, content: 'first edit' };
  assert.deepEqual(await f.readLocal(identity), { bytes: Uint8Array.of(65), editable: true });
  await assert.rejects(f.saveLocal(save), /external_file_edit_unavailable/);
  await f.ack({ ...identity, status: 'opened' });
  await assert.rejects(f.saveLocal({ ...save, path: secondPath }), /external_file_edit_unavailable/);
  await assert.rejects(f.saveLocal({ ...save, revision: 'forged' }), /external_file_edit_unavailable/);
  await assert.rejects(f.saveLocal({ ...save, content: '字'.repeat(175_000) }), /external_file_too_large/);
  await assert.rejects(f.saveLocal({ ...save, content: '\ud800' }), /external_file_invalid_utf8/);
  await assert.rejects(f.saveLocal(save, { ...f.event(), senderFrame: { url: 'https://outside.invalid/' } }),
    /primary local desktop/);
  assert.deepEqual(writes, []);

  const saving = f.saveLocal(save);
  await started;
  await assert.rejects(f.saveLocal({ ...save, content: 'concurrent' }), /external_file_save_busy/);
  finishSave('after-first');
  await saving;
  await f.saveLocal({ ...save, content: 'second edit' });
  assert.deepEqual(writes, [
    { path: firstPath, revision: 'before', content: 'first edit' },
    { path: firstPath, revision: 'after-first', content: 'second edit' },
  ]);

  await f.releaseLocal(identity);
  await f.releaseLocal(identity);
  await assert.rejects(f.saveLocal(save), /external_file_edit_unavailable/);
  const [binary] = await f.pending();
  const binaryIdentity = requestKey(binary);
  assert.deepEqual(await f.readLocal(binaryIdentity), { bytes: Uint8Array.of(65), editable: false });
  await f.ack({ ...binaryIdentity, status: 'opened' });
  await assert.rejects(f.saveLocal({ ...binaryIdentity, content: 'unsupported' }), /external_file_edit_unavailable/);
  assert.equal(writes.length, 2);
});

test('a close before acknowledgement or renderer reload revokes the exact local editor', async () => {
  const f = fixture({
    ownsLocalSession: () => true,
    readLocalFile: async () => ({ bytes: Uint8Array.of(65), revision: 'before' }),
    saveLocalFile: () => assert.fail('A retired editor must not write'),
  });
  f.open.enqueue([{ path: firstPath }, { path: firstPath }]);
  const [first] = await f.pending();
  const identity = requestKey(first);
  await f.readLocal(identity);
  await f.releaseLocal(identity);
  assert.deepEqual(await f.ack({ ...identity, status: 'opened' }), { status: 'opened' });
  await assert.rejects(f.saveLocal({ ...identity, content: 'late edit' }), /external_file_edit_unavailable/);

  const [second] = await f.pending();
  const nextIdentity = requestKey(second);
  await f.readLocal(nextIdentity);
  await f.ack({ ...nextIdentity, status: 'opened' });
  f.reload();
  await assert.rejects(f.saveLocal({ ...nextIdentity, content: 'late edit' }), /external_file_edit_unavailable/);
});

test('a save completing after the view closed does not authorize a retry', async () => {
  let finishSave;
  let saveStarted;
  const started = new Promise(resolve => { saveStarted = resolve; });
  const f = fixture({
    ownsLocalSession: () => true,
    readLocalFile: async () => ({ bytes: Uint8Array.of(65), revision: 'before' }),
    saveLocalFile: () => new Promise(resolve => { finishSave = resolve; saveStarted(); }),
  });
  f.open.enqueue([{ path: firstPath }]);
  const [first] = await f.pending();
  const identity = requestKey(first);
  const input = { ...identity, content: 'edit' };
  await f.readLocal(identity);
  await f.ack({ ...identity, status: 'opened' });

  const saving = f.saveLocal(input);
  await started;
  await f.releaseLocal(identity);
  finishSave('after');
  await assert.rejects(saving, /external_file_save_unknown/);
  await assert.rejects(f.saveLocal(input), /external_file_edit_unavailable/);
});

test('renderer reload keeps request identity and retires the old delivery and frame', async () => {
  const f = fixture();
  f.open.enqueue([{ path: firstPath }]);
  const oldFrame = f.event();
  const [first] = await f.pending();
  await f.bind(rootBinding(first));
  f.reload();
  const [renewed] = await f.pending();
  assert.equal(renewed.id, first.id);
  assert.notEqual(renewed.deliveryId, first.deliveryId);
  await assert.rejects(f.ack({ ...rootBinding(first), status: 'opened' }, oldFrame), /primary local desktop/);
  await assert.rejects(f.ack({ ...rootBinding(first), status: 'opened' }), /delivery changed/);
  await assert.rejects(f.bind({ ...rootBinding(renewed), rootIdentity: 'different' }), /binding/);
  await f.bind(rootBinding(renewed));
  await f.ack({ ...rootBinding(renewed), status: 'opened' });
  assert.deepEqual(await f.pending(), []);
});

test('a new document in a reused frame cannot claim or finish the old delivery', async () => {
  const f = fixture();
  const frame = f.event().senderFrame;
  f.open.enqueue([{ path: firstPath }]);
  const [first] = await f.pending();
  await f.bind(rootBinding(first));
  f.beginNavigation({ isMainFrame: true, isSameDocument: true });
  assert.deepEqual(await f.pending(), [first]);
  f.beginNavigation({ isMainFrame: true, isSameDocument: false });
  await assert.rejects(f.pending(), /primary local desktop/);
  await assert.rejects(f.ack({ ...rootBinding(first), status: 'opened' }), /primary local desktop/);
  f.documentReady();
  assert.equal(f.event().senderFrame, frame);
  const [renewed] = await f.pending();
  assert.equal(renewed.id, first.id);
  assert.notEqual(renewed.deliveryId, first.deliveryId);
  await assert.rejects(f.ack({ ...rootBinding(first), status: 'opened' }), /delivery changed/);
});

test('a different owner or replaced target receives no old request path', async () => {
  const f = fixture();
  f.open.enqueue([{ path: firstPath }]);
  const [first] = await f.pending();
  await f.bind(rootBinding(first));
  f.target.profile = 'replacement';
  await assert.rejects(f.ack({ ...rootBinding(first), status: 'opened' }), /target changed/);
  const [retired] = await f.pending();
  assert.equal(retired.error, 'owner_changed');
  assert.equal(retired.path, '');
  await f.ack({ ...requestKey(retired), status: 'rejected' });

  f.open.enqueue([{ path: secondPath }]);
  f.setOwner('owner-2');
  const [oldOwner] = await f.pending();
  assert.equal(oldOwner.error, 'owner_changed');
  assert.equal(oldOwner.path, '');
  assert.deepEqual(oldOwner.localTargetIds, []);
});

test('a frame or account change during roster lookup discards the old lookup', async () => {
  const f = fixture();
  f.open.enqueue([{ path: firstPath }]);
  let resolve;
  f.setGetServers(() => new Promise(done => { resolve = done; }));
  const pending = f.pending();
  f.setOwner('owner-2');
  resolve([f.target]);
  await assert.rejects(pending, /owner changed/);
  f.setGetServers(async () => [f.target]);
  const [retired] = await f.pending();
  assert.equal(retired.path, '');
});

test('settled ACK replay cannot move across account or target changes', async () => {
  const f = fixture();
  f.open.enqueue([{ path: firstPath }, { path: secondPath }]);
  const [first] = await f.pending();
  const opened = { ...rootBinding(first), status: 'opened' };
  await f.bind(rootBinding(first));
  assert.deepEqual(await f.ack(opened), { status: 'opened' });
  f.target.profile = 'replacement';
  await assert.rejects(f.ack(opened), /target changed/);
  f.setOwner('owner-2');
  await assert.rejects(f.ack(opened), /Conflicting/);
  const [second] = await f.pending();
  assert.equal(second.path, '');
  assert.equal(second.error, 'owner_changed');
  assert.notEqual(second.id, first.id);
});

test('queue capacity retains earlier work and disposes only file-open handlers', () => {
  const f = fixture();
  f.handlers.set('kcoder:workspace-open:pending', async () => []);
  assert.equal(f.open.enqueue(Array.from({ length: 65 }, () => ({ path: firstPath }))), 1);
  assert.equal(f.open.pendingCount, 64);
  f.open.dispose();
  assert.equal(f.open.pendingCount, 0);
  assert.deepEqual([...f.handlers.keys()], ['kcoder:workspace-open:pending']);
});

test('oversize HTML can use the read-only document path without extending editable text limits', async () => {
  const reads = [];
  const bytes = new Uint8Array(1488564);
  const f = fixture({
    ownsLocalSession: () => true,
    readLocalFile: async (path, kind) => {
      reads.push(kind);
      if (kind === 'text') throw new Error('external_file_too_large');
      return { bytes };
    },
    saveLocalFile: () => assert.fail('large HTML is not editable'),
  });
  f.open.enqueue([{ path: windowsRoot + '\\report.HTML' }, { path: firstPath }]);
  const [first] = await f.pending();
  const result = await f.readLocal(requestKey(first));
  assert.equal(result.bytes.byteLength, bytes.length);
  assert.equal(result.editable, false);
  await f.ack({ ...requestKey(first), status: 'opened' });
  const [second] = await f.pending();
  await assert.rejects(f.readLocal(requestKey(second)), /external_file_too_large/);
  assert.deepEqual(reads, ['text', 'binary', 'text']);
});

test('Windows HTML image reads require declared resources in the opened folder', async () => {
  const html = windowsRoot + '\\report.html';
  const source = '<style>body{background-image:url(bg.png)}</style><div style="background:url(cover.avif)"></div>' +
    '<picture><source srcset="a.webp 1x, b.jpg 2x"><img src="图/hello%201.PNG"></picture><video poster="poster.svg"></video>' +
    '<img src="../secret.png"><script>const x = \'<img src="script.png">\'</script><!-- <img src="hidden.png"> -->' +
    '<div data-src="other.png" title=" src=title.png"></div>';
  const f = fixture({
    ownsLocalSession: () => true,
    readLocalFile: async path => ({ bytes: Buffer.from(path === html ? source : path) }),
  });
  f.open.enqueue([{ path: html }]);
  const [first] = await f.pending();
  const key = requestKey(first);
  const load = source => f.handlers.get('kcoder:file-open:read-media')(f.event(), { ...key, source });
  await f.readLocal(key);
  for (const name of ['bg.png', 'cover.avif', 'a.webp', 'b.jpg', '图/hello 1.PNG', 'poster.svg']) {
    assert.equal((await load(name)).toString(), windowsRoot + '\\' + name.replaceAll('/', '\\'));
  }
  for (const name of ['other.png', 'title.png', 'script.png', 'hidden.png', '../secret.png', 'secret.png']) {
    await assert.rejects(load(name));
  }
  await f.releaseLocal(key);
  await assert.rejects(load('bg.png'));
  f.open.dispose();
});

test('HTML media reads stay with the opened file, including during acknowledgement and after close', async () => {
  const html = windowsRoot + '\\direct_mix.html';
  const reads = [];
  let finish;
  const f = fixture({
    ownsLocalSession: () => true,
    readLocalFile: async (path, kind) => {
      reads.push([path, kind]);
      if (path === html) return { bytes: Buffer.from('<video controls src="mix/a.mp4"></video><audio><source src="track%201.wav"></audio>') };
      return new Promise(resolve => { finish = () => resolve({ bytes: Buffer.from('media') }); });
    },
  });
  f.open.enqueue([{ path: html }]);
  const [first] = await f.pending();
  const key = requestKey(first);
  const load = source => f.handlers.get('kcoder:file-open:read-media')(f.event(), { ...key, source });
  await assert.rejects(load('mix/a.mp4'));
  await f.readLocal(key);
  for (const name of ['other.mp4','../a.mp4','%2e%2e/track.wav','C:/movies/a.mp4','\\\\server\\a.mp4','mix/a.mp4:stream','file:///a.mp4','notes.txt']) {
    await assert.rejects(load(name));
  }
  const opening = load('mix/a.mp4');
  await new Promise(resolve => setImmediate(resolve));
  await f.ack({ ...key, status: 'opened' });
  finish();
  assert.equal((await opening).toString(), 'media');
  const late = load('track%201.wav');
  await new Promise(resolve => setImmediate(resolve));
  await f.releaseLocal(key);
  finish();
  await assert.rejects(late);
  await assert.rejects(load('mix/a.mp4'));
  assert.deepEqual(reads, [[html, 'text'], [windowsRoot + '\\mix\\a.mp4', 'binary'], [windowsRoot + '\\track 1.wav', 'binary']]);
  f.open.dispose();
  assert.equal(f.handlers.has('kcoder:file-open:read-media'), false);
});
