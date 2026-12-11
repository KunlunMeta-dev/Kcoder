import { gatewayModuleArchiveEnvironment, installGatewayModuleArchive } from './src/gateway-module-archive.mjs';

const expected = process.env[gatewayModuleArchiveEnvironment];
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase() === gatewayModuleArchiveEnvironment) delete process.env[name];
}
await installGatewayModuleArchive(import.meta.url, expected);
await import('./dev-server.mjs');
