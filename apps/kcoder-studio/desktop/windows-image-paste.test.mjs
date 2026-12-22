import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { registerWindowsImagePaste } from './windows-image-paste.mjs';

const channel = 'kcoder:paste:windows-png';
const preload = await readFile(new URL('./menu-preload.cjs', import.meta.url), 'utf8');
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000040000000400802000000250be689', 'hex');

function host() {
  const origin = 'http://127.0.0.1:31000';
  const frame = { url: origin + '/runtime-tasks' };
  const sender = { mainFrame: frame, getURL: () => frame.url, isFocused: () => true, isDestroyed: () => false };
  const window = { webContents: sender, isFocused: () => true, isDestroyed: () => false };
  const fixture = { reads: [], window, sender, frame, data: png };
  const stop = registerWindowsImagePaste({
    getWindow: contents => contents === sender && fixture.window,
    getGatewayOrigin: () => origin,
    ipcMain: {
      handle(name, callback) { assert.equal(name, channel); fixture.read = callback; },
      removeHandler(name) { assert.equal(name, channel); fixture.removed = true; },
    },
    clipboard: { readBuffer(format) { fixture.reads.push(format); fixture.onRead?.(); return fixture.data; } },
  });
  return Object.assign(fixture, { stop, event: { sender, senderFrame: frame } });
}

test('the fixed PNG format is read only for the focused owned top frame and rechecked on delivery', () => {
  const f = host();
  assert.equal(f.read(f.event, 'other'), null);
  assert.equal(f.read({ ...f.event, senderFrame: { ...f.frame } }), null);
  f.window.isFocused = () => false;
  assert.equal(f.read(f.event), null);
  f.window.isFocused = () => true;
  f.sender.isFocused = () => false;
  assert.equal(f.read(f.event), null);
  f.sender.isFocused = () => true;
  const original = f.frame.url;
  f.frame.url = 'https://other.example/';
  assert.equal(f.read(f.event), null);
  assert.deepEqual(f.reads, []);
  f.frame.url = original;
  assert.deepEqual(f.read(f.event), png);
  f.onRead = () => { f.window = null; };
  assert.equal(f.read(f.event), null);
  f.stop();
  assert.equal(f.removed, true);
  assert.equal(f.read(f.event), null);
  assert.deepEqual(f.reads, ['PNG', 'PNG']);
});

test('native paste drops malformed headers, oversize dimensions and unavailable clipboard data', () => {
  const f = host();
  for (const data of [Buffer.alloc(10 * 1024 * 1024 + 1), Buffer.alloc(33), png.subarray(0, 32), null]) {
    f.data = data;
    assert.equal(f.read(f.event), null);
  }
  for (const [width, height] of [[0, 1], [1, 65536], [65536, 1], [8192, 8193]]) {
    f.data = Buffer.from(png);
    f.data.writeUInt32BE(width, 16);
    f.data.writeUInt32BE(height, 20);
    assert.deepEqual(f.read(f.event), width && height ? { tooLarge: true, bytes: png.length, width, height } : null);
  }
  f.data = Buffer.from(png);
  f.data.writeUInt32BE(12000, 16);
  assert.deepEqual(f.read(f.event), f.data);
  f.onRead = () => { throw new Error('clipboard unavailable'); };
  assert.equal(f.read(f.event), null);
  f.stop();
});

function isolated(options = {}) {
  const state = { reads: [], delivered: [], owner: 'draft-a', activation: { isActive: true } };
  const editor = {
    isContentEditable: true, contains: target => target === editor,
    getAttribute: name => name === 'data-kcoder-image-paste' && state.owner,
    addEventListener: (_, fn) => { state.blur = fn; },
    removeEventListener: () => { state.blur = undefined; },
    dispatchEvent: event => {
      if (event.type === 'kcoder:paste-image-start') state.reserved = true;
      else if (event.type === 'kcoder:paste-image-end') state.reserved = false;
      else state.delivered.push(event);
    },
  };
  const electron = {
    contextBridge: { exposeInMainWorld() {} },
    ipcRenderer: { invoke: async (...args) => { state.reads.push(args); return state.reply ?? png; } },
  };
  runInNewContext(preload, {
    process: { isMainFrame: true, platform: 'win32', argv: ['--kcoder-windows-png-paste'], ...options },
    navigator: { userActivation: state.activation },
    window: { addEventListener: (name, fn) => { state[name] = fn; } },
    document: { hasFocus: () => true, visibilityState: 'visible', activeElement: editor },
    require: () => electron, Uint8Array, File, Event, CustomEvent, performance: { now: () => state.now ?? 100 },
  });
  state.event = { isTrusted: true, target: editor, clipboardData: { types: [], items: [], files: [] },
    preventDefault() { state.prevented = true; } };
  return state;
}

test('only empty, activated, trusted Windows composer paste reaches the fallback', async () => {
  for (const options of [{ isMainFrame: false }, { platform: 'linux' }, { argv: [] }]) {
    assert.equal(isolated(options).paste, undefined);
  }
  const f = isolated();
  for (const fields of [{ isTrusted: false }, { target: {} }, { defaultPrevented: true },
    { clipboardData: null }, ...['types', 'items', 'files'].map(key => ({
      clipboardData: { ...f.event.clipboardData, [key]: ['text/plain'] },
    }))]) await f.paste({ ...f.event, ...fields });
  f.activation.isActive = false;
  await f.paste(f.event);
  f.activation.isActive = true;
  f.owner = null;
  await f.paste(f.event);
  assert.deepEqual(f.reads, []);
  assert.equal(f.prevented, undefined);
  f.owner = 'active';
  const handling = f.paste(f.event);
  assert.equal(f.prevented, true);
  assert.equal(f.reserved, true);
  await handling;
  assert.equal(f.reserved, false);
  assert.deepEqual(f.reads, [[channel]]);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0].type, 'kcoder:paste-image');
  assert.equal(f.delivered[0].detail.type, 'image/png');
  assert.equal(f.delivered[0].detail.size, png.length);
});

test('draft replacement and blur invalidate a pending clipboard read', async () => {
  const f = isolated();
  const first = f.paste(f.event);
  f.owner = 'draft-b';
  await first;
  const second = f.paste(f.event);
  f.blur();
  await second;
  assert.deepEqual(f.delivered, []);
  assert.equal(f.blur, undefined);
});

test('only a real menu paste click survives lost activation, once and briefly', async () => {
  const f = isolated();
  f.activation.isActive = false;
  const target = { closest: () => ({}) };
  f.click({ isTrusted: false, target });
  await f.paste(f.event);
  f.click({ isTrusted: true, target });
  f.now = 1200;
  await f.paste(f.event);
  assert.deepEqual(f.reads, []);
  f.click({ isTrusted: true, target });
  await f.paste(f.event);
  await f.paste(f.event);
  assert.deepEqual(f.reads, [[channel]]);
});

test('oversized Windows paste delivers only a size notice to the current editor', async () => {
  const f = isolated();
  f.reply = { tooLarge: true, width: 12500, height: 8000, bytes: 1000 };
  await f.paste(f.event);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0].type, 'kcoder:paste-image-too-large');
  assert.deepEqual({ ...f.delivered[0].detail }, { width: 12500, height: 8000, size: 1000 });
  assert.equal(f.reserved, false);
});
