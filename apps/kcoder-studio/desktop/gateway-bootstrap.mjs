import { gatewayModuleArchiveEnvironment, installGatewayModuleArchive } from './src/gateway-module-archive.mjs';

const expected = process.env[gatewayModuleArchiveEnvironment];
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase() === gatewayModuleArchiveEnvironment) delete process.env[name];
}
await installGatewayModuleArchive(import.meta.url, expected);
if (process.platform === 'win32' && process.env.KCODER_STUDIO_DESKTOP_HOST === '1') {
  // Use the same verified module instance as the login route. No storage is selected here.
  const { prepareWindowsStorageGuard } = await import('./src/mobile-device-private-storage.js');
  prepareWindowsStorageGuard((phase, elapsed) => {
    console.warn(JSON.stringify({ event: 'gateway-startup', phase, status: 'completed', elapsedMs: Math.round(elapsed) }));
  });
}
await import('./dev-server.mjs');
