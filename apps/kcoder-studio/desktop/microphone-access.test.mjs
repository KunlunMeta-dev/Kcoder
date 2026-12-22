import assert from 'node:assert/strict';
import { link, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerMicrophoneAccess } from './microphone-access.mjs';

async function profile(t) {
  const root = await mkdtemp(join(tmpdir(), 'studio-microphone-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function desktop(t, userDataDir, confirm, origin = 'http://127.0.0.1:41234') {
  const handlers = new Map();
  const ipcMain = {
    handle: (key, fn) => handlers.set(key, fn),
    removeHandler: key => handlers.delete(key),
  };
  const contents = { mainFrame: { url: origin + '/' }, isDestroyed: () => false, getURL: () => contents.mainFrame.url };
  const owner = { webContents: contents, isDestroyed: () => false, isFocused: () => true };
  const control = registerMicrophoneAccess({
    ipcMain, userDataDir, getWindow: source => source === contents ? owner : null, getOrigin: () => origin, confirm,
  });
  t.after(() => control.dispose());
  const invoke = (key, senderFrame = contents.mainFrame) =>
    handlers.get('kcoder:microphone:' + key)({ sender: contents, senderFrame });
  return {
    owner, contents, handlers, invoke, dispose: control.dispose,
    request: (extra, source = contents) =>
      control.request(source, { isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['audio'], ...extra }),
  };
}

test('one-time and denied choices do not persist, remembered consent survives a restart and can be revoked', async t => {
  const home = await profile(t);
  const choices = ['denied', 'once', 'remember'];
  const first = desktop(t, home, () => choices.shift());
  assert.equal(await first.request(), false);
  assert.equal(await first.request(), true);
  assert.deepEqual(await readdir(home), []);
  assert.equal(await first.request(), true);
  assert.equal(await first.request(), true);
  assert.equal(await first.invoke('status'), true);
  first.dispose();
  assert.equal(first.handlers.size, 0);
  const next = desktop(t, home, () => 'denied', 'http://127.0.0.1:42123');
  assert.equal(await next.request(), true);
  const other = desktop(t, await profile(t), () => 'denied');
  assert.equal(await other.request(), false);
  assert.equal(await next.invoke('forget'), true);
  assert.equal(await next.invoke('status'), false);
  assert.equal(await next.request(), false);
  assert.deepEqual(await readdir(home), []);
});

test('a saved grant remains restricted to audio from an owned, focused main frame', async t => {
  const d = desktop(t, await profile(t), () => 'remember');
  assert.equal(await d.request(), true);
  for (const change of [
    { mediaTypes: ['video'] }, { mediaTypes: ['audio', 'video'] }, { isMainFrame: false },
    { requestingUrl: 'https://example.invalid/' },
  ]) assert.equal(await d.request(change), false);
  assert.equal(await d.request({}, { ...d.contents }), false);
  d.owner.isFocused = () => false;
  assert.equal(await d.request(), false);
  assert.equal(await d.invoke('forget', { ...d.contents.mainFrame }), false);
  assert.equal(await d.invoke('status'), true);
  d.contents.mainFrame.url = 'https://example.invalid/';
  assert.equal(await d.invoke('status'), false);
  assert.equal(await d.invoke('forget'), false);
});

for (const action of ['replace frame', 'revoke', 'dispose']) {
  test('ignores pending approval after ' + action, async t => {
    const started = Promise.withResolvers();
    const choice = Promise.withResolvers();
    const home = await profile(t);
    const d = desktop(t, home, () => { started.resolve(); return choice.promise; });
    const pending = d.request();
    await started.promise;
    assert.equal(await d.request(), false);
    if (action === 'replace frame') d.contents.mainFrame = { ...d.contents.mainFrame };
    if (action === 'revoke') assert.equal(await d.invoke('forget'), true);
    if (action === 'dispose') d.dispose();
    choice.resolve('remember');
    assert.equal(await pending, false);
    assert.deepEqual(await readdir(home), []);
  });
}

test('corrupt records prompt again and can be replaced only by a new explicit choice', async t => {
  const home = await profile(t);
  const choices = ['remember', 'denied', 'remember'];
  const d = desktop(t, home, () => choices.shift());
  assert.equal(await d.request(), true);
  const path = join(home, (await readdir(home))[0]);
  await writeFile(path, '{}');
  assert.equal(await d.invoke('status'), false);
  assert.equal(await d.request(), false);
  assert.equal(await readFile(path, 'utf8'), '{}');
  assert.equal(await d.request(), true);
  assert.equal(await d.invoke('status'), true);
});

for (const kind of ['hard link', ...(process.platform === 'win32' ? [] : ['symbolic link'])]) {
  test('ignores a microphone preference replaced by a ' + kind, async t => {
    const home = await profile(t);
    const choices = ['remember', 'denied'];
    const d = desktop(t, home, () => choices.shift());
    assert.equal(await d.request(), true);
    const path = join(home, (await readdir(home))[0]);
    const original = join(home, 'original');
    await rename(path, original);
    if (kind === 'hard link') await link(original, path);
    else await symlink(original, path);
    assert.equal(await d.invoke('status'), false);
    assert.equal(await d.request(), false);
    assert.equal(await d.invoke('forget'), false);
    assert.equal((await readdir(home)).length, 2);
  });
}
