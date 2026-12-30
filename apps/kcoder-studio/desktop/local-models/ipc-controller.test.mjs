import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { LOCAL_MODELS_EVENT_CHANNEL, LOCAL_MODELS_METHODS, ipcErrorMessage, registerLocalModels } from './ipc-controller.mjs';

const ORIGIN = 'http://127.0.0.1:3210';

function createWindow() {
  const sent = [];
  const contents = { mainFrame: { url: `${ORIGIN}/settings` }, isDestroyed: () => false, send: (...args) => sent.push(args) };
  const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
  return { window, contents, sent, event: { sender: contents, senderFrame: contents.mainFrame } };
}

function createManager() {
  const calls = [];
  const listeners = new Set();
  const pending = new Map();
  const manager = {
    snapshot: () => ({ version: 1, seq: 0 }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit: event => { for (const listener of listeners) listener(event); },
    listeners,
    calls,
    pending,
  };
  const names = ['refreshHardware', 'updateSettings', 'installRuntime', 'cancelRuntimeInstall', 'removeRuntime', 'selectRuntime',
    'previewDownload', 'download', 'pauseDownload', 'resumeDownload', 'cancelDownload', 'resolveCustom', 'addCustom',
    'pickImport', 'pickImportMmproj', 'confirmImport', 'relocate', 'verify', 'startModel', 'stop', 'updateModel', 'diagnostics',
    'previewDelete', 'delete', 'previewModelsDirectory', 'applyModelsDirectory', 'deleteModelsDirectoryResidue', 'openFolder',
    'recordRegistration'];
  for (const name of names) {
    manager[name] = async (request, context) => {
      calls.push({ name, request, context });
      const gate = pending.get(name);
      if (gate) await gate.promise;
      if (context?.showOpenDialog) return context.showOpenDialog({ properties: ['openFile'] });
      return { ok: name };
    };
  }
  return manager;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture({ channelScope = '', manager = createManager(), handlers = new Map() } = {}) {
  const owner = createWindow();
  let servers = [{ id: 'local', transport: 'local' }, { id: 'ssh', transport: 'ssh' }];
  let dialogResult = { canceled: false, filePaths: ['/models/a.gguf'] };
  const dialogs = [];
  const dispose = registerLocalModels({
    ipcMain: { handle: (name, fn) => { assert.ok(!handlers.has(name), name); handlers.set(name, fn); }, removeHandler: name => handlers.delete(name) },
    window: owner.window, manager, getGatewayOrigin: () => ORIGIN, getServers: async () => servers, channelScope,
    dialog: { showOpenDialog: async (window, options) => { dialogs.push({ window, options }); return typeof dialogResult === 'function' ? dialogResult() : dialogResult; } },
  });
  const suffix = channelScope ? `:${channelScope}` : '';
  const invoke = (name, ...args) => handlers.get(`kcoder:local-models:${name}${suffix}`)(owner.event, ...args);
  return {
    ...owner, manager, handlers, dialogs, dispose, invoke,
    setServers: value => { servers = value; },
    setDialog: value => { dialogResult = value; },
  };
}

test('every bridge method has a handler and requests reach the manager without serverId', async () => {
  const f = fixture();
  for (const name of [...LOCAL_MODELS_METHODS, 'subscribe', 'unsubscribe']) assert.ok(f.handlers.has(`kcoder:local-models:${name}`), name);
  assert.deepEqual(await f.invoke('snapshot'), { version: 1, seq: 0 });
  assert.deepEqual(await f.invoke('previewDownload', { serverId: 'local', modelId: 'demo-q4_k_m' }), { ok: 'previewDownload' });
  assert.deepEqual(f.manager.calls[0].request, { modelId: 'demo-q4_k_m' });
  // The bridge method `start` maps to the manager's model start, not its lifecycle start().
  await f.invoke('start', { serverId: 'local', modelId: 'demo-q4_k_m' });
  assert.equal(f.manager.calls.at(-1).name, 'startModel');
});

test('untrusted senders, frames and origins are rejected before any manager call', async () => {
  const f = fixture();
  const handler = f.handlers.get('kcoder:local-models:previewDownload');
  const request = { serverId: 'local', modelId: 'demo' };
  await assert.rejects(handler({ ...f.event, sender: {} }, request), /LOCAL_MODEL_INVALID_REQUEST: untrusted-sender/);
  await assert.rejects(handler({ ...f.event, senderFrame: { url: f.contents.mainFrame.url } }, request), /untrusted-sender/);
  f.contents.mainFrame.url = 'https://untrusted.example/';
  await assert.rejects(handler(f.event, request), /untrusted-sender/);
  await assert.rejects(f.handlers.get('kcoder:local-models:snapshot')(f.event), /untrusted-sender/);
  assert.equal(f.manager.calls.length, 0);
});

test('requests with unknown, missing or mistyped keys are rejected', async () => {
  const f = fixture();
  const bad = [
    ['previewDownload', { serverId: 'local', modelId: 'demo', extra: true }],
    ['previewDownload', { serverId: 'local' }],
    ['previewDownload', { serverId: 'local', modelId: '../escape' }],
    ['installRuntime', { serverId: 'local', backend: 'opencl' }],
    ['download', { serverId: 'local', token: 'abcdefgh-1234', acknowledgeRequirements: 'yes' }],
    ['updateSettings', { serverId: 'local', expectedRevision: -1 }],
    ['updateSettings', { serverId: 'local', expectedRevision: 1, idleUnloadMinutes: 7 }],
    ['addCustom', { serverId: 'local', token: 'abcdefgh-1234', file: 'a.gguf', mmproj: null, modelId: 'a', capabilities: { text: true }, contextTokens: 4096, maxOutputTokens: 1024 }],
    ['confirmImport', { serverId: 'local', token: 'abcdefgh-1234', modelId: 'a', capabilities: { text: true, tools: false, vision: false, reasoning: false, structured_output: false }, contextTokens: '4096', maxOutputTokens: 1024 }],
    ['openFolder', { serverId: 'local', kind: 'model' }],
    ['openFolder', { serverId: 'local', kind: 'models', modelId: 'demo' }],
    ['updateModel', { serverId: 'local', modelId: 'demo' }],
    ['recordRegistration', { serverId: 'local', modelId: 'demo', state: 'deleted', endpoint: 'http://127.0.0.1:1/v1' }],
    ['resolveCustom', { serverId: 'local', url: 'http://huggingface.co/x' }],
    ['pauseDownload', { serverId: 'local', downloadId: 'x' }],
  ];
  for (const [name, request] of bad) await assert.rejects(f.invoke(name, request), /LOCAL_MODEL_INVALID_REQUEST/, name);
  await assert.rejects(f.invoke('previewDownload'), /LOCAL_MODEL_INVALID_REQUEST/);
  await assert.rejects(f.invoke('previewDownload', { serverId: 'local', modelId: 'demo' }, {}), /LOCAL_MODEL_INVALID_REQUEST/);
  await assert.rejects(f.invoke('snapshot', {}), /LOCAL_MODEL_INVALID_REQUEST/);
  assert.equal(f.manager.calls.length, 0);
});

test('non-local and unknown targets are rejected', async () => {
  const f = fixture();
  await assert.rejects(f.invoke('previewDownload', { serverId: 'ssh', modelId: 'demo' }), /LOCAL_MODEL_LOCAL_TARGET_REQUIRED/);
  await assert.rejects(f.invoke('previewDownload', { serverId: 'missing', modelId: 'demo' }), /LOCAL_MODEL_LOCAL_TARGET_REQUIRED/);
  assert.equal(f.manager.calls.length, 0);
});

test('the local target is re-verified after the OS dialog returns', async () => {
  const f = fixture();
  const gate = deferred();
  f.setDialog(() => gate.promise);
  const pending = f.invoke('pickImport', { serverId: 'local' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.dialogs[0].window, f.window);
  f.setServers([{ id: 'local', transport: 'ssh' }]);
  gate.resolve({ canceled: false, filePaths: ['/private/model.gguf'] });
  await assert.rejects(pending, /LOCAL_MODEL_LOCAL_TARGET_REQUIRED/);
});

test('concurrent calls on the same method and resource are BUSY', async () => {
  const f = fixture();
  const gate = deferred();
  f.manager.pending.set('startModel', gate);
  const first = f.invoke('start', { serverId: 'local', modelId: 'demo' });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.invoke('start', { serverId: 'local', modelId: 'demo' }), /LOCAL_MODEL_BUSY/);
  const other = f.invoke('start', { serverId: 'local', modelId: 'other' });
  gate.resolve();
  await first;
  await other;
  await f.invoke('start', { serverId: 'local', modelId: 'demo' });
});

test('events reach only subscribed, trusted windows and closing removes handlers', async () => {
  const handlers = new Map();
  const manager = createManager();
  const main = fixture({ manager, handlers });
  const child = fixture({ manager, handlers, channelScope: 'child-1' });
  await main.invoke('subscribe');
  await main.invoke('subscribe');
  assert.equal(manager.listeners.size, 1);
  manager.emit({ seq: 1, kind: 'invalidate' });
  assert.deepEqual(main.sent, [[LOCAL_MODELS_EVENT_CHANNEL, { seq: 1, kind: 'invalidate' }]]);
  assert.deepEqual(child.sent, []);
  main.contents.mainFrame.url = 'https://untrusted.example/';
  manager.emit({ seq: 2, kind: 'invalidate' });
  assert.equal(main.sent.length, 1);
  main.contents.mainFrame.url = `${ORIGIN}/`;
  await main.invoke('unsubscribe');
  manager.emit({ seq: 3, kind: 'invalidate' });
  assert.equal(main.sent.length, 1);
  await child.invoke('subscribe');
  child.window.emit('closed');
  assert.equal(manager.listeners.size, 0);
  assert.equal([...handlers.keys()].some(name => name.endsWith(':child-1')), false);
  assert.ok(handlers.has('kcoder:local-models:snapshot'));
  main.window.emit('closed');
  assert.equal(handlers.size, 0);
});

test('errors are rethrown as bounded LOCAL_MODEL messages without stacks or absolute paths', async () => {
  assert.equal(ipcErrorMessage(Object.assign(new Error('x'), { code: 'LOCAL_MODEL_NOT_FOUND', detail: '/home/user/secret/model.gguf missing' })), 'LOCAL_MODEL_NOT_FOUND: <path> missing');
  assert.equal(ipcErrorMessage(Object.assign(new Error('x'), { code: 'LOCAL_MODEL_NOT_FOUND', detail: 'C:\\Users\\me\\model.gguf' })), 'LOCAL_MODEL_NOT_FOUND: <path>');
  assert.equal(ipcErrorMessage(new Error('EACCES /etc/shadow')), 'LOCAL_MODEL_BUSY: internal-error');
  assert.ok(ipcErrorMessage({ code: 'LOCAL_MODEL_BUSY', detail: 'x'.repeat(5_000) }).length <= 400);
  const manager = createManager();
  manager.verify = async () => { const error = new TypeError('boom at /src/secret.mjs:1'); throw error; };
  const f = fixture({ manager });
  const failure = await f.invoke('verify', { serverId: 'local', modelId: 'demo' }).catch(error => error);
  assert.equal(failure.message, 'LOCAL_MODEL_BUSY: internal-error');
});

test('the handler table matches the LocalModelsBridge contract', async () => {
  const { readFile } = await import('node:fs/promises');
  const contract = await readFile(new URL('./contract.d.ts', import.meta.url), 'utf8');
  const body = contract.slice(contract.indexOf('export interface LocalModelsBridge {'));
  const declared = [...body.matchAll(/^ {2}([A-Za-z]+)\??\(/gm)].map(match => match[1]).filter(name => name !== 'subscribe');
  assert.deepEqual([...LOCAL_MODELS_METHODS].sort(), [...declared].sort());
});
