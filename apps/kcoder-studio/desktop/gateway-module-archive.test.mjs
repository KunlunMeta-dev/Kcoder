import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { stageGatewayModuleArchive, verifyPackagedGatewayModuleArchive } from './stage-gateway-module-archive.mjs';
import { gatewayModuleDigest, readGatewayModuleArchive } from '../src/gateway-module-archive.mjs';

test('Gateway archive retains original module URLs and shares the Node module instance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'owned-gateway-module-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src', '__tests__'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', build: { extraResources: [
    { from: 'dev-server.mjs', to: 'gateway/dev-server.mjs' }, { from: 'src', to: 'gateway/src' },
  ] } }));
  await writeFile(join(root, 'src', '__tests__', 'fixture.mjs'), 'throw Error("test fixture");');
  const helper = join(root, 'src', 'helper.mjs');
  await writeFile(helper, 'export const instance = {}; export const url = import.meta.url;');
  await writeFile(join(root, 'dev-server.mjs'), `
import { instance, url } from './src/helper.mjs';
const second = await import(url);
console.log(JSON.stringify({same: second.instance === instance, url}));
`);
  const destination = join(root, 'startup-modules.json');
  const pin = await stageGatewayModuleArchive({ studioRoot: root, destination });
  assert.deepEqual([...await readGatewayModuleArchive(destination, pin.sha256)].map(([name]) => name), ['dev-server.mjs', 'src/helper.mjs']);
  await verifyPackagedGatewayModuleArchive(root, pin);

  await writeFile(helper, 'throw Error("modified disk copy");');
  await assert.rejects(verifyPackagedGatewayModuleArchive(root, pin), /differs from its archive/);
  const program = new URL('../src/gateway-module-archive.mjs', import.meta.url).href;
  const entry = pathToFileURL(join(root, 'dev-server.mjs')).href;
  const launcher = pathToFileURL(join(root, 'gateway-bootstrap.mjs')).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
import { installGatewayModuleArchive } from ${JSON.stringify(program)};
await installGatewayModuleArchive(${JSON.stringify(launcher)}, ${JSON.stringify(pin.sha256)});
await import(${JSON.stringify(entry)});
`]);
  assert.deepEqual(JSON.parse(stdout), { same: true, url: pathToFileURL(helper).href });
  await writeFile(destination, '{}');
  await assert.rejects(readGatewayModuleArchive(destination, pin.sha256), /GATEWAY_MODULE_ARCHIVE_MISMATCH/);
});

test('only a verified Windows desktop startup prewarms one private guard without sending any store path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'owned-gateway-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  const entry = join(root, 'gateway-bootstrap.mjs');
  await copyFile(new URL('./gateway-bootstrap.mjs', import.meta.url), entry);
  const archiveModule = new URL('../src/gateway-module-archive.mjs', import.meta.url).href;
  await writeFile(join(root, 'src', 'gateway-module-archive.mjs'), `export * from ${JSON.stringify(archiveModule)};`);
  const modules = await Promise.all(['src/mobile-device-private-storage.js', 'src/mobile-device-storage-worker.js']
    .map(async name => [name, await readFile(new URL('../' + name, import.meta.url), 'utf8')]));
  modules.push(['dev-server.mjs', `
    import assert from 'node:assert/strict';
    import { win32 } from 'node:path';
    import { windowsPrivateDeviceStorage } from './src/mobile-device-private-storage.js';
    const { children, writes } = globalThis.fixture;
    assert.equal(children.length, Number(process.env.KCODER_STUDIO_DESKTOP_HOST === '1'));
    assert.equal(writes.length, 0);
    if (children.length) {
      const child = children[0];
      assert.deepEqual(child.options.execArgv, []);
      assert.equal(child.options.workerData.executable, win32.join('D:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
      assert.equal(child.options.workerData.args.includes('-EncodedCommand'), true);
      const env = child.options.env;
      assert.ok(Object.keys(env).every(key => /^(SystemRoot|WINDIR|SystemDrive|PATH|PSModulePath|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:[(]X86[)])?|PROGRAMW6432)$/i.test(key)));
      assert.equal(env.PATH, win32.join('D:/Windows', 'System32'));
      assert.equal(Object.values(env).some(value => value.includes('private-input')), false);
      const result = windowsPrivateDeviceStorage('fixture-path');
      assert.equal(children.length, 1);
      assert.equal(writes.length, 0);
      child.emit('message', { started: 0, spawned: 1 });
      child.reply({ ready: 1 });
      assert.deepEqual(writes, [{ id: 1, path: 'fixture-path' }]);
      child.reply({ id: 1, identity: 'AAAAAAAA:BBBBBBBBBBBBBBBB' });
      assert.equal(await result, 'windows-volume-file:AAAAAAAA:BBBBBBBBBBBBBBBB');
    }
  `]);
  const archive = JSON.stringify({ version: 1, modules });
  await writeFile(join(root, 'startup-modules.json'), archive);
  const run = (desktop, pin = gatewayModuleDigest(archive)) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import threads from 'node:worker_threads';
    import { syncBuiltinESMExports } from 'node:module';
    import { EventEmitter } from 'node:events';
    import { PassThrough, Writable } from 'node:stream';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.assign(process.env, {
      SystemRoot: 'D:/Windows', PATH: 'private-input', PSModulePath: 'private-input',
      KCODER_STUDIO_DESKTOP_HOST: '${desktop}', KCODER_STUDIO_AUTH_TOKEN: 'private-input',
      KCODER_NATIVE_COMPONENT_IMAGE_BINDING_V1: 'private-input', KCODER_STUDIO_GATEWAY_MODULE_ARCHIVE_SHA256: '${pin}',
    });
    const children = [], writes = [];
    globalThis.fixture = { children, writes };
    threads.Worker = function(entry, options) {
      if (entry.protocol !== 'data:') throw new Error('worker must use held archive bytes');
      const child = Object.assign(new EventEmitter(), {
        options, stdout: new PassThrough(), stderr: new PassThrough(),
        stdin: new Writable({ write(chunk, _encoding, done) { writes.push(JSON.parse(chunk.toString())); done(); } }),
        ref() {}, unref() {},
        postMessage(value) { if (value === 'close') queueMicrotask(() => this.emit('exit')); },
        reply(value) { this.emit('message', { name: 'stdout', bytes: Buffer.from(JSON.stringify(value) + '\\n') }); },
      });
      children.push(child);
      return child;
    };
    syncBuiltinESMExports();
    try { await import(${JSON.stringify(pathToFileURL(entry).href)}); }
    finally { console.log(children.length); }
  `], { timeout: 5_000 });
  const started = await run(1);
  assert.equal(started.stdout.trim(), '1');
  const timings = started.stderr.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(timings.map(item => item.phase), ['device_guard_spawn', 'device_guard_ready']);
  for (const item of timings) {
    assert.deepEqual(Object.keys(item).sort(), ['elapsedMs', 'event', 'phase', 'status']);
    assert.ok(Number.isSafeInteger(item.elapsedMs) && item.elapsedMs >= 0);
  }
  assert.equal((await run(0)).stdout.trim(), '0');
  await assert.rejects(run(1, '0'.repeat(64)), error =>
    error.stdout.trim() === '0' && /GATEWAY_MODULE_ARCHIVE_MISMATCH/.test(error.stderr));
});
