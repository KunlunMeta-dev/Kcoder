import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readResource } from './integrations/office/resource-verifier.mjs';

export const gatewayModuleArchiveEnvironment = 'KCODER_STUDIO_GATEWAY_MODULE_ARCHIVE_SHA256';
export const gatewayModuleArchiveLimit = 16 * 1024 * 1024;
export const gatewayModulePath = path => typeof path === 'string' && (
  path === 'dev-server.mjs' || /^(?:src|shared)\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs)$/.test(path)
);
export const gatewayModuleDigest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function readGatewayModuleArchive(path, expected) {
  const bytes = await readResource(path, gatewayModuleArchiveLimit);
  if (!/^[a-f0-9]{64}$/.test(expected ?? '') || gatewayModuleDigest(bytes) !== expected) {
    throw new Error('GATEWAY_MODULE_ARCHIVE_MISMATCH');
  }
  const { version, modules } = JSON.parse(bytes.toString('utf8'));
  if (version !== 1 || !Array.isArray(modules) || modules.length > 4096) throw new Error('GATEWAY_MODULE_ARCHIVE_INVALID');
  const sources = new Map();
  for (const row of modules) {
    if (!Array.isArray(row) || row.length !== 2 || !gatewayModulePath(row[0]) ||
        typeof row[1] !== 'string' || sources.has(row[0])) throw new Error('GATEWAY_MODULE_ARCHIVE_INVALID');
    sources.set(row[0], row[1]);
  }
  if (!sources.has('dev-server.mjs')) throw new Error('GATEWAY_MODULE_ARCHIVE_INVALID');
  return sources;
}

/** Serve held package bytes under their original URLs. Dynamic and package resolution remain Node's. */
export async function installGatewayModuleArchive(bootstrapUrl, expected) {
  const sources = await readGatewayModuleArchive(fileURLToPath(new URL('./startup-modules.json', bootstrapUrl)), expected);
  const modules = new Map([...sources].map(([path, source]) => [new URL(path, bootstrapUrl).href, source]));
  return registerHooks({
    resolve(specifier, context, next) {
      if ((context.parentURL === bootstrapUrl || modules.has(context.parentURL)) &&
          !context.conditions?.includes?.('require') && /^\.\.?\//.test(specifier)) {
        const url = new URL(specifier, context.parentURL).href;
        if (modules.has(url)) return { url, format: 'module', shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (modules.has(url)) return { format: 'module', source: modules.get(url), shortCircuit: true };
      return next(url, context);
    },
  });
}
