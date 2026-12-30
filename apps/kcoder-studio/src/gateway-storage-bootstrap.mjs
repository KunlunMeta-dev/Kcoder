import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareStorageBusinessStartup } from './migrations/storage-startup.mjs';
import { acquireStorageInstance } from './storage-lease.mjs';

export async function prepareGatewayStorage({ moduleUrl, sourceAppServerBinary, observation, env = process.env }) {
  const selection = await observation.run('storage_selection', () => prepareStorageBusinessStartup({
    loadOptions: { env, consumer: 'gateway' },
    createClient: async selected => {
      const [{ createStorageOperationClient }, { resolveStorageRuntimeResources }] = await Promise.all([
        import('./storage-operation-client.mjs'), import('./storage-runtime-resources.mjs'),
      ]);
      const applicationRoot = fileURLToPath(new URL('.', moduleUrl));
      const runtime = await resolveStorageRuntimeResources({ moduleUrl, applicationRoot, resourcesPath: process.resourcesPath });
      const filename = process.platform === 'win32' ? 'kcoder.exe' : 'kcoder';
      const program = env.KCODER_STUDIO_KCODER_BIN || (runtime.layout === 'source'
        ? sourceAppServerBinary(runtime.repositoryRoot)
        : resolve(runtime.resourcesRoot ?? runtime.applicationRoot, 'bin', filename));
      return createStorageOperationClient({ program, env, cwd: selected?.context.home ?? homedir(),
        ownerRuntime: { program: process.execPath, applicationRoot, runAsNode: true } });
    },
  }));
  const lease = await observation.run('storage_lease', () => acquireStorageInstance(selection, { consumer: 'gateway' }));
  return { selection, lease };
}
