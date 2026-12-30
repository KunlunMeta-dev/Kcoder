import { resolve } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { materializeShellIcon } from './desktop-icons.mjs';
import { macApplicationPath, writeMacReleaseManifest } from './mac-artifact-layout.mjs';
import { cliReleaseIdentity, stageBuiltCli } from '../../../scripts/release/cli-native-build.mjs';
import { inventory, repository, writeManifest } from '../../../scripts/release/artifact-manifest.mjs';
import { verifyDesktopEntryClosure, verifyGatewayEntryClosure } from '../../../scripts/release/desktop-entry-closure.mjs';
import { readStudioPackageMetadata, verifyStudioPublicAssets } from '../src/studio-public-assets.js';
import { verifyNativeConnectivityBundle } from '../src/integrations/connectivity/resource-host.mjs';
import { verifyPackagedGatewayModuleArchive } from './stage-gateway-module-archive.mjs';

export async function stageInstallerHelpers(context) {
  if (context.electronPlatformName !== 'win32') return;
  for (const target of context.targets ?? []) {
    if (!['nsis', 'nsis-web', 'portable'].includes(target.name)) continue;
    // electron-builder copies/signs elevate.exe immediately before NSIS archiving.
    // Use that target's cached helper now, so the final payload is inventoried
    // and the later archive step cannot append an unrecorded executable.
    const helper = target.packageHelper?.elevateHelper;
    if (typeof helper?.copy !== 'function') throw new Error('Unsupported NSIS helper staging contract');
    await helper.copy(context.appOutDir, target);
  }
}

export async function stageWindowsShellIcon(context) {
  if (context.electronPlatformName !== 'win32') return;
  const resources = resolve(context.appOutDir, 'resources');
  const shell = resolve(resources, 'shell');
  const source = resolve(shell, 'icon.ico');
  try {
    for (const path of [resources, shell]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe Windows shell resource directory');
    }
    const info = await lstat(source);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe Windows shell icon');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  // Shortcut repair uses this versioned name to invalidate Windows' icon cache.
  // Stage it before inventory so installation adds no unrecorded resource.
  materializeShellIcon(shell, source);
}

export async function verifyPackagedNativeBundles(resources, { requireChannelUpgrade = false } = {}) {
  const metadata = await readStudioPackageMetadata(resolve(resources, 'app.asar'));
  if (metadata.nativeStudioPublicAssets) await verifyStudioPublicAssets(resolve(resources, 'renderer-dist'), metadata.nativeStudioPublicAssets);
  const channel = metadata.nativeConnectivityResources &&
    await verifyNativeConnectivityBundle(resolve(resources, 'kcoder-channel-host'), metadata.nativeConnectivityResources.manifestSha256);
  if (requireChannelUpgrade && (!metadata.nativeGatewayModuleArchive ||
    !channel?.manifest.files.some(file => file.path === 'src/channels/store-installation.mjs'))) {
    throw new Error('Windows installation ChannelHost upgrade resources are missing');
  }
  if (metadata.nativeGatewayModuleArchive) await verifyPackagedGatewayModuleArchive(resolve(resources, 'gateway'), metadata.nativeGatewayModuleArchive);
}

export default async function releaseArtifactHook(context, options = {}) {
  const mac = context.electronPlatformName === 'darwin';
  if (!mac && !['linux', 'win32'].includes(context.electronPlatformName)) throw new Error('Release manifest hook requires an audited platform layout');
  await stageInstallerHelpers(context);
  await stageWindowsShellIcon(context);
  const resources = mac ? resolve(macApplicationPath(context), 'Contents/Resources') : resolve(context.appOutDir, 'resources');
  if (context.electronPlatformName === 'linux' && context.packager.appInfo.id !== 'dev.kcoder.studio.remote') {
    const executable = resolve(resources, 'bin/kcoder');
    // The raw Cargo file was copied by Electron Builder; stamp the owned copy.
    const source = resolve(repository, process.env.CARGO_TARGET_DIR || 'target', 'release/kcoder');
    const receipt = JSON.parse(await readFile(source + '.native-build.json', 'utf8'));
    await stageBuiltCli({ ...receipt, executable: source }, executable, await cliReleaseIdentity());
  }
  verifyDesktopEntryClosure(resolve(resources, 'app.asar'));
  if (context.packager.appInfo.id !== 'dev.kcoder.studio.remote') verifyGatewayEntryClosure(resources, { bootstrap: true });
  await verifyPackagedNativeBundles(resources, { requireChannelUpgrade: context.electronPlatformName === 'win32' &&
    context.packager.appInfo.id !== 'dev.kcoder.studio.remote' });
  if (mac) return writeMacReleaseManifest(context, options);
  // Audit the complete app, including ASAR entries. The resource inventory excludes
  // the host executable because Electron Builder may edit/sign it after this hook.
  await inventory(context.appOutDir);
  const manifest = await writeManifest(resources, {
    ...(options.identity ? { identity: options.identity } : {}),
    kind: context.packager.appInfo.id === 'dev.kcoder.studio.remote' ? 'studio-remote' : 'studio-desktop',
    platform: context.electronPlatformName,
    hostRuntime: { kind: "electron", version: context.packager.info.framework.version, inventoryBoundary: "resources; signed host executable is covered by final artifact checksum" },
  });
  return manifest;
}
