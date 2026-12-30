import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireStorageInstance } from '../src/storage-lease.mjs';
import { loadStorageContext } from '../src/storage-paths.mjs';
import { resolveStorageRuntimeResources, storageChannelHostModuleUrl } from '../src/storage-runtime-resources.mjs';
import { assertStorageStartupReady } from '../src/storage-startup.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const channelUpgradeModule = 'channels/store-installation.mjs';
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

async function hasChannelStorage(directory) {
  const root = join(directory, 'channels');
  const entry = await statIfPresent(root);
  if (!entry) return false;
  if (!entry.isDirectory() || entry.isSymbolicLink()) fail('CHANNEL_STORAGE_DIRECTORY_INVALID');
  const files = await Promise.all(['', '-wal', '-shm', '-journal'].map(suffix =>
    statIfPresent(join(root, `channels.sqlite3${suffix}`))));
  return files.some(Boolean);
}

async function prepareInstalledChannelStore({ directory, gateway, installation, resourcesPath, connectivityPin }) {
  try {
    const { channelHostRoot, layout } = await resolveStorageRuntimeResources({ moduleUrl: installation.href,
      applicationRoot: gateway, resourcesPath });
    if (layout !== 'electron' || connectivityPin?.schemaVersion !== 1 || connectivityPin.resourceDirectory !== 'kcoder-channel-host'
      || connectivityPin.nodeMinimumMajor !== 22 || Object.keys(connectivityPin).some(key =>
        !['schemaVersion', 'resourceDirectory', 'nodeMinimumMajor', 'manifestSha256'].includes(key))) fail('CHANNEL_PACKAGED_PIN_INVALID');

    const { verifyNativeConnectivityBundle } = await import(pathToFileURL(join(gateway, 'src', 'integrations', 'connectivity', 'resource-host.mjs')).href);
    const { manifest } = await verifyNativeConnectivityBundle(dirname(channelHostRoot), connectivityPin.manifestSha256);
    if (!manifest.files.some(file => file.path === `src/${channelUpgradeModule}`)) fail('CHANNEL_INSTALL_RESOURCE_UNAVAILABLE');
    const { prepareChannelStoreForUpgrade } = await import(storageChannelHostModuleUrl(channelHostRoot, channelUpgradeModule));
    await prepareChannelStoreForUpgrade({ directory });
  } catch (error) {
    const safeCode = [error?.code, error?.message].find(value =>
      typeof value === 'string' && /^CHANNEL_[A-Z0-9_]{1,80}$/.test(value));
    fail(safeCode ?? 'CHANNEL_INSTALL_PREPARATION_FAILED');
  }
}

async function repairInstalledStorage({ resourcesPath, metadataPath, directory, channels, ledger }) {
  const gateway = join(resourcesPath, 'gateway');
  const installation = pathToFileURL(join(gateway, 'gateway-bootstrap.mjs'));
  const { nativeGatewayModuleArchive: pin, nativeConnectivityResources: connectivityPin } = JSON.parse(await readFile(metadataPath, 'utf8'));
  let hooks;
  if (channels && pin === undefined) fail('CHANNEL_INSTALL_GATEWAY_ARCHIVE_REQUIRED');
  if (pin !== undefined) {
    if (pin?.schemaVersion !== 1) fail('GATEWAY_MODULE_ARCHIVE_PIN_INVALID');
    const archive = await import(pathToFileURL(join(gateway, 'src', 'gateway-module-archive.mjs')).href);
    hooks = await archive.installGatewayModuleArchive(installation.href, pin.sha256);
  }
  try {
    if (channels) await prepareInstalledChannelStore({ directory, gateway, installation, resourcesPath, connectivityPin });
    if (ledger) {
      if (!ledger.isDirectory() || ledger.isSymbolicLink()) fail('STORAGE_INSTALL_MOBILE_LEDGER_UNSAFE');
      const { prepareMobileDeviceAuthForUpgrade } = await import(pathToFileURL(join(gateway, 'src', 'mobile-device-auth.js')).href);
      await prepareMobileDeviceAuthForUpgrade({ directory });
    }
  } finally {
    hooks?.deregister();
  }
}

/** Keep the selected Gateway root admitted until both offline checks settle. */
export async function prepareWindowsInstallMobileLedger({ loadOptions, resourcesPath, metadataPath, operationId,
  load = loadStorageContext,
  assertReady = assertStorageStartupReady, acquire = acquireStorageInstance, repair = repairInstalledStorage }) {
  const selected = await load(loadOptions);
  if (operationId !== undefined && selected.paths.operationId !== operationId) fail('STORAGE_SELECTION_CHANGED');
  await assertReady(selected);
  const directory = selected.paths.gatewayRoot;
  const channels = await hasChannelStorage(directory);
  const ledger = await statIfPresent(join(directory, 'mobile-device-auth'));
  if (!channels && !ledger) return;

  const lease = await acquire(selected, { consumer: 'gateway' });
  try {
    lease.verify();
    await repair({ resourcesPath, metadataPath, directory, channels, ledger });
    lease.verify();
  } finally {
    lease.close();
  }
}
