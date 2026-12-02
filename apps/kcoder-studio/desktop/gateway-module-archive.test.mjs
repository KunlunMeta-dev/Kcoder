import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { stageGatewayModuleArchive, verifyPackagedGatewayModuleArchive } from './stage-gateway-module-archive.mjs';
import { readGatewayModuleArchive } from '../src/gateway-module-archive.mjs';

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
