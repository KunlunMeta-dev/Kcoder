import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { packagedStudioUpdateRepository, studioUpdateBuildMetadata } from './studio-update-config.mjs';
import { registerStudioUpdate } from './studio-update-controller.mjs';
import { checkForStudioUpdate, downloadStudioUpdate } from './studio-update-download.mjs';
import { scheduleWindowsUpdate } from './studio-update-windows.mjs';
import { createHttpClient, nodeTransport } from './local-models/http-client.mjs';

const origin = 'http://127.0.0.1:3210';
const update = {
  currentVersion: '2.0.66', version: '2.0.67', body: 'Release notes',
  artifact: { name: 'KCoder-Studio-Setup-2.0.67-win-x64.exe', sha256: 'a'.repeat(64), size: 4 },
};

async function fixture(t, overrides = {}) {
  const tempDirectory = await mkdtemp(join(tmpdir(), 'kcoder-studio-update-test-'));
  const calls = [];
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: { url: origin + '/' },
    send: (...args) => calls.push(args),
    isDestroyed: () => false,
  });
  const event = { sender, senderFrame: sender.mainFrame };
  const handlers = new Map();
  const ipcMain = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: channel => handlers.delete(channel),
  };
  const quit = Promise.withResolvers();
  const stop = registerStudioUpdate({
    ipcMain, getWindow: contents => contents === sender ? { isDestroyed: () => false } : null,
    getGatewayOrigin: () => origin, repository: { owner: 'owner', repo: 'repo' },
    currentVersion: update.currentVersion, currentExecutable: 'C:\\Program Files\\KCoder Studio\\kcoder-studio.exe',
    tempDirectory,
    check: async () => { calls.push(['check']); return update; },
    download: async ({ directory, onProgress }) => {
      const path = join(directory, update.artifact.name);
      await writeFile(path, 'ABCD');
      onProgress({ downloadedBytes: 4, totalBytes: 4 });
      calls.push(['download']);
      return path;
    },
    confirm: async () => { calls.push(['confirm']); return true; },
    language: () => 'en',
    schedule: async (_path, { expectedSha256, authorize }) => {
      assert.equal(expectedSha256, update.artifact.sha256);
      authorize();
      calls.push(['schedule']);
    },
    quit: () => { calls.push(['quit']); quit.resolve(); },
    ...overrides,
  });
  t.after(async () => {
    await stop();
    await rm(tempDirectory, { recursive: true, force: true });
  });
  return {
    sender, event, calls, tempDirectory, quit, stop,
    check: (source = event) => handlers.get('kcoder:app-update:check')(source),
    install: (version = update.version, source = event) => Promise.resolve().then(() => handlers.get('kcoder:app-update:install')(source, version)),
  };
}

test('checks without downloading and schedules only the checked installer after consent', async t => {
  const f = await fixture(t);
  await assert.rejects(f.install(), /Check for the update/);
  assert.deepEqual(await f.check(), { currentVersion: update.currentVersion, version: update.version, body: update.body });
  assert.deepEqual(f.calls, [['check']]);
  await assert.rejects(f.install('2.0.68'), /Check for the update/);
  const install = f.install();
  await assert.rejects(f.install(), /already being prepared or scheduled/);
  assert.deepEqual(await install, { status: 'scheduled' });
  assert.deepEqual(f.calls, [
    ['check'], ['check'], ['kcoder:app-update:progress', { downloadedBytes: 4, totalBytes: 4 }],
    ['download'], ['confirm'], ['schedule'],
  ]);
  await assert.rejects(f.install(), /already being prepared or scheduled/);
  await f.quit.promise;
  assert.equal(f.calls.at(-1)[0], 'quit');
  assert.equal((await readdir(f.tempDirectory)).length, 1, 'the Windows helper owns the staged installer');
});

test('rejects subframes, non-Gateway pages and unowned windows before any request', async t => {
  const f = await fixture(t);
  await assert.rejects(f.check({ ...f.event, senderFrame: { url: origin + '/' } }), /owned desktop window/);
  await assert.rejects(f.check({ sender: {}, senderFrame: f.event.senderFrame }), /owned desktop window/);
  f.sender.mainFrame.url = 'https://example.org/';
  await assert.rejects(f.check(), /owned desktop window/);
  assert.deepEqual(f.calls, []);
});

test('fails closed when the feed changes between check and install', async t => {
  let count = 0;
  const f = await fixture(t, {
    check: async () => ++count === 1 ? update : { ...update, artifact: { ...update.artifact, sha256: 'b'.repeat(64) } },
  });
  await f.check();
  await assert.rejects(f.install(), /available update has changed/);
  await assert.rejects(f.install(), /Check for the update/);
  assert.equal(count, 2);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await readdir(f.tempDirectory), []);
});

test('a second window cannot replace the checked bytes of the same version in the first window', async t => {
  const windows = new Set();
  const second = Object.assign(new EventEmitter(), {
    mainFrame: { url: origin + '/' }, send() {}, isDestroyed: () => false,
  });
  const secondEvent = { sender: second, senderFrame: second.mainFrame };
  const replacement = { ...update, artifact: { ...update.artifact, sha256: 'b'.repeat(64) } };
  let feed = update;
  let scheduled = 0;
  const f = await fixture(t, {
    getWindow: contents => windows.has(contents) ? { isDestroyed: () => false } : null,
    check: async () => feed,
    schedule: async (_path, { expectedSha256, authorize }) => {
      authorize();
      assert.equal(expectedSha256, replacement.artifact.sha256);
      scheduled++;
    },
  });
  windows.add(f.sender);
  windows.add(second);
  await f.check();
  feed = replacement;
  await f.check(secondEvent);
  await assert.rejects(f.install(), /available update has changed/);
  assert.equal(scheduled, 0);
  assert.deepEqual(await readdir(f.tempDirectory), []);
  assert.deepEqual(await f.install(update.version, secondEvent), { status: 'scheduled' });
  await f.quit.promise;
  assert.equal(scheduled, 1);
});

test('a checked update belongs to the original document and Gateway until that owner exits', async t => {
  for (const change of ['reload', 'close', 'crash', 'replacement', 'origin']) {
    await t.test(change, async t => {
      let activeOrigin = origin;
      const f = await fixture(t, { getGatewayOrigin: () => activeOrigin });
      await f.check();
      if (change === 'reload') f.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      if (change === 'close') f.sender.emit('destroyed');
      if (change === 'crash') f.sender.emit('render-process-gone');
      if (change === 'replacement') f.event.senderFrame = f.sender.mainFrame = { url: origin + '/' };
      if (change === 'origin') {
        activeOrigin = 'http://127.0.0.1:3211';
        f.sender.mainFrame.url = activeOrigin + '/';
      }
      await assert.rejects(f.install(), /Check for the update/);
      assert.deepEqual(f.calls, [['check']]);
      assert.deepEqual(await readdir(f.tempDirectory), []);
      await f.stop();
      assert.deepEqual(f.sender.eventNames(), []);
    });
  }
});

test('reloading while a check is in flight cannot publish the old result to the new document', async t => {
  const feed = Promise.withResolvers();
  const f = await fixture(t, { check: () => feed.promise });
  const pending = f.check();
  f.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  feed.resolve(update);
  await assert.rejects(pending);
  await assert.rejects(f.install(), /Check for the update/);
  assert.deepEqual(f.calls, []);
});

test('late download progress cannot reach a reloaded window sharing the same frame', async t => {
  const f = await fixture(t, {
    download: async ({ onProgress, signal }) => {
      f.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      onProgress({ downloadedBytes: 2, totalBytes: 4 });
      signal.throwIfAborted();
    },
  });
  await f.check();
  await assert.rejects(f.install(), { name: 'AbortError' });
  assert.deepEqual(f.calls, [['check'], ['check']]);
  assert.deepEqual(await readdir(f.tempDirectory), []);
});

test('a repeated check keeps one listener and same-document navigation preserves the selection', async t => {
  const f = await fixture(t);
  await f.check();
  await f.check();
  assert.equal(f.sender.listenerCount('did-start-navigation'), 1);
  f.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  f.sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  assert.deepEqual(await f.install(), { status: 'scheduled' });
  await f.quit.promise;
  await f.stop();
  assert.deepEqual(f.sender.eventNames(), []);
});

test('cancelled ownership, declined consent or a rejected handoff cannot shut down Studio', async t => {
  const downloading = Promise.withResolvers();
  const f = await fixture(t, {
    download: async ({ directory, signal }) => {
      await writeFile(join(directory, 'partial'), 'AB');
      downloading.resolve();
      await once(signal, 'abort');
      signal.throwIfAborted();
    },
  });
  await f.check();
  const install = f.install();
  await downloading.promise;
  f.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  await assert.rejects(install, { name: 'AbortError' });
  assert.deepEqual(await readdir(f.tempDirectory), []);
  assert.ok(!f.calls.some(([call]) => call === 'schedule' || call === 'quit'));
  const declined = await fixture(t, { confirm: async () => false });
  await declined.check();
  assert.deepEqual(await declined.install(), { status: 'cancelled' });
  assert.deepEqual(await readdir(declined.tempDirectory), []);
  assert.ok(!declined.calls.some(([call]) => call === 'schedule' || call === 'quit'));
  const invalid = await fixture(t, { schedule: async () => { throw new Error('invalid signer'); } });
  await invalid.check();
  await assert.rejects(invalid.install(), /invalid signer/);
  assert.deepEqual(await readdir(invalid.tempDirectory), []);
  assert.ok(!invalid.calls.some(([call]) => call === 'quit'));
});

test('real loopback interruptions and failed handoffs keep the running version available for another check', async t => {
  const bytes = Buffer.alloc(2 * 1024 * 1024, 7);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const assetUrl = `https://github.com/owner/repo/releases/download/v${update.version}/${update.artifact.name}`;
  const cdnUrl = 'https://release-assets.githubusercontent.com/owned-fixture';
  const requests = [];
  let downloads = 0;
  let interruptedSocket;
  const server = createServer((request, response) => {
    requests.push({ path: request.url, range: request.headers.range });
    if (request.url === '/releases') {
      response.end(JSON.stringify([{ tag_name: `v${update.version}`, draft: false, prerelease: false,
        assets: [{ name: update.artifact.name, state: 'uploaded', size: bytes.length,
          browser_download_url: assetUrl, digest: `sha256:${digest}` }] }]));
    } else if (request.url === '/installer') {
      response.writeHead(302, { Location: cdnUrl }).end();
    } else if (request.url === '/download') {
      response.writeHead(200, { 'Content-Length': bytes.length });
      downloads++;
      if (downloads === 1) {
        interruptedSocket = response.socket;
        response.write(bytes.subarray(0, 1536 * 1024));
      } else {
        response.end(downloads === 2 ? Buffer.alloc(bytes.length, 1) : bytes);
      }
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const transport = nodeTransport({ allowHttpLoopbackForTests: true });
  const fixtures = new Map([
    ['https://api.github.com/repos/owner/repo/releases?per_page=100', '/releases'],
    [assetUrl, '/installer'], [cdnUrl, '/download'],
  ]);
  const http = createHttpClient({ transport: { request(options) {
    const route = fixtures.get(options.url);
    assert.ok(route, 'the fixture permits only the three owned HTTP routes');
    return transport.request({ ...options, url: `http://127.0.0.1:${server.address().port}${route}` });
  } } });
  let handoffChecks = 0;
  const f = await fixture(t, { check: checkForStudioUpdate, download: downloadStudioUpdate, http,
    schedule: async (installer, { expectedSha256, authorize }) => {
      handoffChecks++;
      authorize();
      assert.equal(expectedSha256, digest);
      assert.deepEqual(await readFile(installer), bytes);
      throw new Error('Fixture rejects installer authorization');
    } });
  const send = f.sender.send;
  f.sender.send = (...args) => {
    send(...args);
    if (args[0] === 'kcoder:app-update:progress' && downloads === 1) interruptedSocket.destroy();
  };

  await f.check();
  await assert.rejects(f.install(), { code: 'network' });
  assert.deepEqual(await readdir(f.tempDirectory), []);
  assert.ok(f.calls.some(([kind, progress]) => kind === 'kcoder:app-update:progress' &&
    progress.downloadedBytes > 0 && progress.downloadedBytes < bytes.length));
  await assert.rejects(f.install(), { code: 'integrity' });
  assert.deepEqual(await readdir(f.tempDirectory), []);
  assert.equal(handoffChecks, 0);
  await assert.rejects(f.install(), /rejects installer authorization/);
  assert.deepEqual(await readdir(f.tempDirectory), []);
  assert.equal(handoffChecks, 1);
  assert.ok(!f.calls.some(([call]) => call === 'quit'));
  assert.equal(requests.filter(request => request.path === '/download').length, 3);
  assert.ok(requests.every(request => request.range === undefined));

  await f.stop();
  const reopened = await fixture(t, { check: checkForStudioUpdate, download: downloadStudioUpdate, http });
  await assert.rejects(reopened.install(), /Check for the update/);
  assert.deepEqual(await reopened.check(), { currentVersion: update.currentVersion, version: update.version, body: undefined });
  assert.equal(downloads, 3);
});

test('only a configured Windows x64 release enables the update bridge', () => {
  const metadata = studioUpdateBuildMetadata('Owner/Repo', true);
  assert.deepEqual(packagedStudioUpdateRepository(metadata, 'win32', 'x64'), { owner: 'Owner', repo: 'Repo' });
  assert.equal(packagedStudioUpdateRepository(metadata, 'win32', 'arm64'), null);
  assert.equal(packagedStudioUpdateRepository(metadata, 'darwin', 'x64'), null);
  assert.deepEqual(studioUpdateBuildMetadata('Owner/Repo', false), {});
  assert.deepEqual(studioUpdateBuildMetadata(undefined, true), {});
  assert.throws(() => studioUpdateBuildMetadata('Owner/Repo\n', true), /owner\/repo/);
});

test('the update preload exposes narrow operations and drops the IPC event', async () => {
  const source = await readFile(new URL('./menu-preload.cjs', import.meta.url), 'utf8');
  const listeners = new EventEmitter();
  const calls = [];
  const exposed = {};
  runInNewContext(source, {
    process: { isMainFrame: true, platform: 'win32', argv: ['--kcoder-app-update', '--kcoder-window-scope=child-1'] },
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
      ipcRenderer: {
        invoke: (...args) => { calls.push(args); },
        on: (channel, listener) => listeners.on(channel, listener),
        removeListener: (channel, listener) => listeners.removeListener(channel, listener),
      },
    }),
  });
  const updater = exposed.kcoderDesktopHost.appUpdate;
  updater.check();
  updater.install(update.version);
  assert.deepEqual(calls, [['kcoder:app-update:check'], ['kcoder:app-update:install', update.version]]);
  const progress = [];
  const off = updater.onProgress((...args) => progress.push(args));
  listeners.emit('kcoder:app-update:progress', { sender: 'private' }, { downloadedBytes: 4, totalBytes: 4 });
  off();
  assert.deepEqual(progress, [[{ downloadedBytes: 4, totalBytes: 4 }]]);
  assert.equal(listeners.listenerCount('kcoder:app-update:progress'), 0);
});

test('a broken or prematurely closed Windows helper output pipe rejects without authorizing', async t => {
  for (const fault of ['error', 'eof']) {
    await t.test(fault, async () => {
      let killed = 0;
      let authorized = 0;
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), kill() { killed++; }, unref() {},
      });
      const scheduled = scheduleWindowsUpdate('C:\\Temp\\Studio Setup.exe', {
        currentExecutable: 'C:\\Studio\\kcoder-studio.exe', expectedSha256: update.artifact.sha256,
        systemRoot: 'C:\\Windows', authorize() { authorized++; }, start: () => child,
      });
      const rejected = assert.rejects(scheduled, /verify and schedule/);
      try {
        if (fault === 'error') child.stdout.emit('error', new Error('fixture output lost'));
        else child.stdout.end();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(killed, 1, 'no verifier should be left waiting on its input pipe');
        assert.equal(authorized, 0);
        assert.equal(child.stdin.readableLength, 0);
      } finally {
        child.emit('close', 1);
        await rejected;
      }
    });
  }
});

test('the Windows helper verifies the bytes and both signatures, then waits for the owned Studio to exit', async () => {
  const app = 'C:\\Program Files\\KCoder Studio\\kcoder-studio.exe';
  const installer = 'C:\\Profile\\Temp\\Studio Setup.exe';
  const options = { currentExecutable: app, expectedSha256: update.artifact.sha256, signerSha256: 'ab'.repeat(32),
    systemRoot: 'C:\\Windows', authorize() {} };
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill() {}, unref() {},
  });
  const accepted = once(child.stdin, 'data');
  const scheduled = scheduleWindowsUpdate(installer, { ...options, start: (executable, args, { env, detached, windowsHide }) => {
    assert.equal(executable, 'C:\\Windows\\System32\\conhost.exe');
    assert.deepEqual(args.slice(0, 2), ['--headless', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
    assert.equal(detached, true);
    assert.equal(windowsHide, true);
    assert.deepEqual([env.KCODER_UPDATE_CURRENT_EXE, env.KCODER_UPDATE_INSTALLER_EXE], [app, installer]);
    const source = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.equal(env.KCODER_UPDATE_SIGNER_SHA256, options.signerSha256);
    assert.match(source, /\$signature\.Status -ne 'Valid'/);
    assert.match(source, /\$fingerprint -ine \$env:KCODER_UPDATE_SIGNER_SHA256/);
    assert.match(source, /Microsoft\.PowerShell\.Security\\Get-AuthenticodeSignature -LiteralPath/);
    assert.match(source, /\$signers\[0\] -cne \$signers\[1\]/);
    assert.match(source, /ComputeHash\(\$lock\)[\s\S]*WaitForExit\(120000\)[\s\S]*Start-Process -FilePath \$installer -Wait -PassThru/);
    assert.match(source, /\$installerExitCode = \$installerProcess\.ExitCode\s+if \(\$null -eq \$installerExitCode -or \$installerExitCode -ne 0\) \{ throw /);
    assert.match(source, /catch \{\s+if \(!\$committed\) \{ exit 1 \}\s+\$failed = \$true/);
    assert.match(source, /if \(\$installerProcess\) \{ \$installerProcess\.Dispose\(\) \}/);
    assert.match(source, /if \(\$failed\) \{[\s\S]*Installer exit code:[\s\S]*MessageBox\]::Show/);
    assert.match(source, /::FreeConsole\(\)[\s\S]*\$owner\.WaitForExit/);
    return child;
  } });
  child.stdout.write('\x1b[?9001h\x1b[?1004h\x1b[H\x1b]0;管理员: C:\\Windows\\System32\\conhost.exe\x07\x1b[?25hready\r\n');
  assert.equal((await accepted)[0].toString(), 'install\r');
  assert.equal(child.stdin.writableEnded, false);
  child.stdout.write('install\r\n\x1b[?25hscheduled\r\n');
  await scheduled;
  assert.equal(child.stdin.writableEnded, true);

  const invalid = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill() {}, unref() {},
  });
  const failed = scheduleWindowsUpdate(installer, { ...options, start: () => invalid });
  invalid.emit('close', 1);
  await assert.rejects(failed, /verify and schedule/);

  const refused = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill() { assert.fail('release the verifier gracefully'); }, unref() {},
  });
  const rejection = new Error('window closed');
  const declined = scheduleWindowsUpdate(installer, { ...options, authorize() { throw rejection; }, start: () => refused });
  const answer = once(refused.stdin, 'data');
  refused.stdout.write('ready\r\n');
  assert.equal((await answer)[0].toString(), '\r');
  refused.stdout.emit('error', new Error('reply pipe closed during refusal'));
  refused.emit('close', 1);
  await assert.rejects(declined, rejection);
});

test('pinned evaluation updates require an explicitly configured signed build', () => {
  const signerSha256 = 'ab'.repeat(32);
  const options = { signed: true, signerSha256 };
  const metadata = studioUpdateBuildMetadata('Owner/Repo', false, options);
  assert.deepEqual(packagedStudioUpdateRepository(metadata, 'win32', 'x64'),
    { owner: 'Owner', repo: 'Repo', signerSha256 });
  assert.throws(() => studioUpdateBuildMetadata('Owner/Repo', false, { signed: false, signerSha256 }));
  assert.throws(() => studioUpdateBuildMetadata(undefined, false, options));
  assert.equal(packagedStudioUpdateRepository({ ...metadata, studioUpdateSignerSha256: 'bad' }, 'win32', 'x64'), null);
  assert.deepEqual(studioUpdateBuildMetadata('Owner/Repo', false, { signed: true }), {});
});
