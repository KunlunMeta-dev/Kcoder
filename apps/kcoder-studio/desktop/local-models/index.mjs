// Assembly of the local models feature for the full desktop host. main.mjs passes
// the Electron objects in; this module turns them into the small injected
// functions the manager uses and registers the IPC controller per window.
// The remote-thin host never imports this module.

import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { createHttpClient, electronNetTransport } from './http-client.mjs';
import { registerLocalModels } from './ipc-controller.mjs';
import { createLocalModelManager } from './manager.mjs';
import { localModelPaths } from './paths.mjs';

/** Isolated, cache-less, cookie-less partition for catalog/runtime downloads. */
export const LOCAL_MODELS_NETWORK_PARTITION = 'kcoder-local-models';

/**
 * A failure to assemble the feature never blocks the desktop: the result is then an
 * inert owner whose IPC is not registered (the renderer reports the bridge failure).
 */
export function createDesktopLocalModels(options) {
  try {
    return assemble(options);
  } catch (error) {
    try { options?.log?.({ event: 'local-models-assembly-failed', code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) }); } catch { /* ignore */ }
    return { manager: null, started: Promise.resolve(), register: () => () => {}, dispose: async () => ({ confirmed: true }) };
  }
}

function assemble({
  app, net, session, dialog, shell, powerMonitor, ipcMain, desktopStorage, kcoderBin,
  supervisorBin = null, allowUnsupervisedForDevelopment = false, log = () => {},
  platform = process.platform, arch = process.arch, env = process.env,
}) {
  const paths = localModelPaths({ desktopRoot: desktopStorage.paths.desktopRoot, cacheRoot: desktopStorage.paths.cacheRoot, platform });
  const http = createHttpClient({
    transport: electronNetTransport({ net, session: session.fromPartition(LOCAL_MODELS_NETWORK_PARTITION, { cache: false }) }),
  });
  const manager = createLocalModelManager({
    paths, platform, arch, env, http, kcoderBin, supervisorBin, allowUnsupervisedForDevelopment,
    getGPUInfo: () => app.getGPUInfo('basic'),
    statfs,
    homeDir: app.getPath('home'),
    gatewayPortFile: join(app.getPath('userData'), 'gateway-port'),
    showOpenDialog: (window, options) => (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options)),
    openPath: target => shell.openPath(target),
    showItemInFolder: target => shell.showItemInFolder(target),
    log,
  });
  const onResume = () => { void manager.onResume(); };
  powerMonitor?.on?.('resume', onResume);
  const started = manager.start().catch(error => {
    log({ event: 'local-models-start-failed', code: error?.code ?? null });
  });
  let disposing = null;
  return {
    manager,
    started,
    /** Registers the IPC channels for one window; returns its dispose function. */
    register(window, { channelScope = '', getGatewayOrigin, getServers }) {
      return registerLocalModels({ ipcMain, window, manager, dialog, getGatewayOrigin, getServers, channelScope, log });
    },
    /** Quit path (design §5.4): proxy drain → llama-server stop → downloads paused. */
    dispose() {
      disposing ??= (async () => {
        powerMonitor?.removeListener?.('resume', onResume);
        return manager.dispose();
      })().catch(() => ({ confirmed: false }));
      return disposing;
    },
  };
}
