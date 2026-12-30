import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { prepareWindowsInstallMobileLedger } from './windows-install-mobile-ledger.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kcoder-install-ledger-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('repair uses the selected legacy Gateway root and keeps its Native writer fence', async t => {
  const root = await fixture(t);
  const directory = join(root, 'Old Roaming');
  const selected = { paths: { layout: 'legacy', gatewayRoot: directory } };
  await mkdir(join(directory, 'mobile-device-auth'), { recursive: true });
  const events = [];
  const options = {
    load: async () => selected,
    assertReady: async value => { assert.equal(value, selected); events.push('ready'); },
    acquire: async (value, scope) => {
      assert.equal(value, selected);
      assert.deepEqual(scope, { consumer: 'gateway' });
      events.push('acquire');
      return { verify: () => events.push('verify'), close: () => events.push('close') };
    },
    repair: async input => { assert.equal(input.directory, directory); events.push('repair'); },
  };
  await prepareWindowsInstallMobileLedger(options);
  assert.deepEqual(events, ['ready', 'acquire', 'verify', 'repair', 'verify', 'close']);

  events.length = 0;
  const failure = new Error('owned test repair failure');
  await assert.rejects(prepareWindowsInstallMobileLedger({ ...options, repair: async () => { throw failure; } }), failure);
  assert.deepEqual(events, ['ready', 'acquire', 'verify', 'close']);
});

test('a fresh or admitted empty profile creates no ledger and starts no repair task', async t => {
  const root = await fixture(t);
  const unreachable = async () => assert.fail('An empty profile must not start ledger repair');
  for (const layout of ['legacy', 'unified']) {
    const selected = { paths: { layout, gatewayRoot: join(root, 'unused') } };
    await prepareWindowsInstallMobileLedger({ load: async () => selected,
      assertReady: async () => {}, acquire: unreachable, repair: unreachable });
  }
  assert.deepEqual(await readdir(root), []);

  await mkdir(join(root, 'profile', 'channels'), { recursive: true });
  const selected = { paths: { layout: 'unified', gatewayRoot: join(root, 'profile') } };
  await prepareWindowsInstallMobileLedger({ load: async () => selected,
    assertReady: async () => {}, acquire: unreachable, repair: unreachable });
  assert.deepEqual(await readdir(join(root, 'profile', 'channels')), []);
});

test('an active migration or changed migration result cannot authorize ledger repair', async () => {
  const unreachable = async () => assert.fail('A different root must not be admitted for repair');
  const selected = { paths: { operationId: 'different-migration' } };
  const options = { load: async () => selected, acquire: unreachable, repair: unreachable };
  await assert.rejects(prepareWindowsInstallMobileLedger({ ...options, operationId: 'completed-migration',
    assertReady: unreachable }), { code: 'STORAGE_SELECTION_CHANGED' });
  const failure = Object.assign(new Error('Storage is migrating'), { code: 'STORAGE_MIGRATION_PENDING' });
  await assert.rejects(prepareWindowsInstallMobileLedger({ ...options, assertReady: async () => { throw failure; } }),
    { code: 'STORAGE_MIGRATION_PENDING' });
});

test('the repair worker loads the installed Gateway module without starting the Gateway', async t => {
  const root = await fixture(t);
  const directory = join(root, 'profile');
  const resourcesPath = join(root, 'resources');
  const metadataPath = join(resourcesPath, 'metadata.json');
  const sources = join(resourcesPath, 'gateway', 'src');
  await mkdir(sources, { recursive: true });
  await mkdir(join(directory, 'mobile-device-auth'), { recursive: true });
  await writeFile(metadataPath, '{}');
  await writeFile(join(sources, 'mobile-device-auth.js'), `import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function prepareMobileDeviceAuthForUpgrade({ directory }) {
  await writeFile(join(directory, 'owned-fixture-receipt'), 'repair called');
}
`);
  const selected = { paths: { layout: 'unified', gatewayRoot: directory } };
  await prepareWindowsInstallMobileLedger({ load: async () => selected,
    assertReady: async () => {}, acquire: async () => ({ verify() {}, close() {} }), resourcesPath, metadataPath });
  assert.equal(await readFile(join(directory, 'owned-fixture-receipt'), 'utf8'), 'repair called');
});

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
async function writeResource(root, path, text) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, text);
  return { path, bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

async function installedChannelFixture(t, channelSource) {
  const root = await fixture(t);
  const resourcesPath = join(root, 'resources');
  const gateway = join(resourcesPath, 'gateway');
  const component = join(resourcesPath, 'kcoder-channel-host');
  const metadataPath = join(resourcesPath, 'metadata.json');
  const module = 'src/channels/store-installation.mjs';
  const files = await Promise.all(Object.entries({
    'package.json': JSON.stringify({ name: '@kunlunmeta/kcoder-channel-host', type: 'module' }),
    'package-lock.json': '{}',
    'src/applications/stdio.mjs': 'throw Error("worker must stay stopped");',
    [module]: channelSource,
    'licenses/LICENSE.txt': 'license',
  }).map(([path, text]) => writeResource(component, path, text)));
  const manifest = await writeResource(component, 'channel-resource-manifest.json', JSON.stringify({
    schemaVersion: 1, name: '@kunlunmeta/kcoder-channel-host', version: '0.1.0', nodeMinimumMajor: 22,
    entry: 'src/applications/stdio.mjs', lockSha256: sha256('{}'), files,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
  }));

  const sources = ['src/integrations/connectivity/resource-host.mjs', 'src/integrations/connectivity/source-resource-cache.mjs',
    'src/integrations/office/resource-verifier.mjs'];
  const pinned = await Promise.all(sources.map(async path => [path, await readFile(new URL(`../${path}`, import.meta.url), 'utf8')]));
  const mobileSource = `import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
export const prepareMobileDeviceAuthForUpgrade = ({ directory }) => appendFile(join(directory, 'upgrade-receipt'), 'mobile\\n');`;
  const archive = await writeResource(gateway, 'startup-modules.json', JSON.stringify({ version: 1, modules: [
    ['dev-server.mjs', 'throw Error("Gateway must stay stopped");'], ...pinned, ['src/mobile-device-auth.js', mobileSource],
  ] }));
  await Promise.all([
    writeResource(gateway, 'package.json', '{"type":"module"}'),
    writeResource(gateway, 'src/gateway-module-archive.mjs', await readFile(new URL('../src/gateway-module-archive.mjs', import.meta.url), 'utf8')),
    writeResource(gateway, 'src/integrations/office/resource-verifier.mjs', pinned[2][1]),
    writeResource(gateway, pinned[0][0], 'throw Error("Unpinned verifier was loaded");'),
    writeResource(gateway, 'src/mobile-device-auth.js', 'throw Error("Unpinned mobile repair was loaded");'),
    writeFile(metadataPath, JSON.stringify({
      nativeConnectivityResources: { schemaVersion: 1, resourceDirectory: 'kcoder-channel-host', manifestSha256: manifest.sha256, nodeMinimumMajor: 22 },
      nativeGatewayModuleArchive: { schemaVersion: 1, sha256: archive.sha256 },
    })),
  ]);
  return { root, resourcesPath, metadataPath, upgradeFile: join(component, module) };
}

const channelModule = `import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
export const prepareChannelStoreForUpgrade = ({ directory }) => appendFile(join(directory, 'upgrade-receipt'), 'channels\\n');`;

test('the pinned ChannelHost runs before mobile repair and independently of the mobile directory', async t => {
  const bundle = await installedChannelFixture(t, channelModule);
  for (const ledger of [false, true]) {
    const directory = join(bundle.root, `profile-${ledger}`);
    await writeResource(directory, 'channels/channels.sqlite3', 'owned fixture');
    if (ledger) await mkdir(join(directory, 'mobile-device-auth'));
    const selected = { paths: { gatewayRoot: directory } };
    const events = [];
    await prepareWindowsInstallMobileLedger({ ...bundle, load: async () => selected, assertReady: async () => {},
      acquire: async () => {
        events.push('acquire');
        return { verify: () => events.push('verify'), close: () => events.push('close') };
      } });
    assert.deepEqual(events, ['acquire', 'verify', 'verify', 'close']);
    assert.equal(await readFile(join(directory, 'upgrade-receipt'), 'utf8'), ledger ? 'channels\nmobile\n' : 'channels\n');
  }
});

test('modified ChannelHost bytes and an unknown channel failure both block mobile publication', async t => {
  const source = 'export function prepareChannelStoreForUpgrade() { throw Error("owned private diagnostic"); }';
  const bundle = await installedChannelFixture(t, source);
  const directory = join(bundle.root, 'profile');
  await writeResource(directory, 'channels/channels.sqlite3', 'owned fixture');
  await mkdir(join(directory, 'mobile-device-auth'));
  const options = { ...bundle, load: async () => ({ paths: { gatewayRoot: directory } }),
    assertReady: async () => {}, acquire: async () => ({ verify() {}, close() {} }) };
  await assert.rejects(prepareWindowsInstallMobileLedger(options), { code: 'CHANNEL_INSTALL_PREPARATION_FAILED',
    message: 'CHANNEL_INSTALL_PREPARATION_FAILED' });
  await writeFile(bundle.upgradeFile, source.replace('owned', 'other'));
  await assert.rejects(prepareWindowsInstallMobileLedger(options), { code: 'CHANNEL_RESOURCE_IDENTITY_CHANGED' });
  assert.deepEqual((await readdir(directory)).sort(), ['channels', 'mobile-device-auth']);
});
