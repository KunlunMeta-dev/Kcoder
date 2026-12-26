import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isTrustedGatewayUrl } from './security-policy.mjs';
import { checkForStudioUpdate, downloadStudioUpdate } from './studio-update-download.mjs';
import { scheduleWindowsUpdate } from './studio-update-windows.mjs';

const CHECK = 'kcoder:app-update:check';
const INSTALL = 'kcoder:app-update:install';
const PROGRESS = 'kcoder:app-update:progress';

export function registerStudioUpdate({
  ipcMain, getWindow, getGatewayOrigin, repository, currentVersion, currentExecutable, tempDirectory, http, language,
  check = checkForStudioUpdate, download = downloadStudioUpdate,
  confirm, quit, schedule = scheduleWindowsUpdate,
}) {
  const lifetime = new AbortController();
  const owners = new Map();
  let checking = null;
  let installing = null;
  let scheduled = false;

  function authorize(event, origin = getGatewayOrigin()) {
    const contents = event.sender;
    const window = getWindow(contents);
    const frame = event.senderFrame;
    if (lifetime.signal.aborted || !window || window.isDestroyed() || contents.isDestroyed() ||
        frame !== contents.mainFrame || origin !== getGatewayOrigin() ||
        !isTrustedGatewayUrl(frame?.url, origin)) {
      throw new Error('Studio updates require an owned desktop window.');
    }
  }

  function refresh() {
    if (!checking) {
      checking = check({ ...repository, currentVersion, http, signal: lifetime.signal })
        .finally(() => { checking = null; });
    }
    return checking;
  }

  // A reload can keep the same WebContents and frame. Retire the selection on
  // document changes, including changes while the shared feed read is pending.
  function trackDocument(event, origin) {
    const { sender, senderFrame } = event;
    const previous = owners.get(sender);
    if (previous && previous.frame === senderFrame && previous.origin === origin) return previous;
    previous?.release();
    const controller = new AbortController();
    const owner = { frame: senderFrame, origin, pending: null, signal: controller.signal, release };
    function release() {
      if (owners.get(sender) !== owner) return;
      owners.delete(sender);
      sender.removeListener('destroyed', release);
      sender.removeListener('render-process-gone', release);
      sender.removeListener('did-start-navigation', onNavigation);
      controller.abort();
    }
    function onNavigation(details, _url, isInPlace, isMainFrame) {
      if ((details?.isMainFrame ?? isMainFrame) !== false &&
          (details?.isSameDocument ?? isInPlace) !== true) release();
    }
    sender.once('destroyed', release);
    sender.once('render-process-gone', release);
    sender.on('did-start-navigation', onNavigation);
    owners.set(sender, owner);
    return owner;
  }

  async function install(event, owner) {
    const { origin, pending: selected, signal } = owner;
    function requireOwner() {
      signal.throwIfAborted();
      authorize(event, origin);
    }
    let directory;
    let transferred = false;
    const cleanup = () => directory && rm(directory, { recursive: true, force: true, maxRetries: 5 })
      .catch(() => console.warn('STUDIO_UPDATE_TEMP_CLEANUP_UNCONFIRMED'));
    try {
      let available;
      try {
        available = await refresh();
        if (!available || available.version !== selected.version ||
            available.artifact.sha256 !== selected.artifact.sha256 ||
            available.proof !== selected.proof || available.artifact.size !== selected.artifact.size) {
          throw new Error('The available update has changed. Check for updates again.');
        }
      } catch (error) {
        // Revalidation must never select new bytes on behalf of the renderer.
        if (owner.pending === selected) owner.pending = null;
        throw error;
      }
      requireOwner();
      directory = await mkdtemp(join(tempDirectory, 'kcoder-studio-update-'));
      const installer = await download({ ...repository, update: available, directory, http, signal,
        onProgress: progress => {
          requireOwner();
          event.sender.send(PROGRESS, progress);
        } });
      if (dirname(installer) !== directory || basename(installer) !== available.artifact.name) {
        throw new Error('The downloaded installer is outside its owned directory.');
      }
      const identity = await lstat(installer);
      if (!identity.isFile() || identity.nlink !== 1 || identity.size !== available.artifact.size) {
        throw new Error('The downloaded installer identity is invalid.');
      }
      requireOwner();
      if (!await confirm(getWindow(event.sender), signal)) return { status: 'cancelled' };
      requireOwner();
      await schedule(installer, { currentExecutable, signerSha256: repository.signerSha256, updateVersion: available.version, proof: available.proof, expectedSha256: available.artifact.sha256, signal, language: language(),
        authorize: requireOwner });
      transferred = true;
      scheduled = true;
      setImmediate(quit);
      return { status: 'scheduled' };
    } finally {
      if (!transferred) await cleanup();
    }
  }

  ipcMain.handle(CHECK, async event => {
    const origin = getGatewayOrigin();
    authorize(event, origin);
    const owner = trackDocument(event, origin);
    owner.pending = null;
    const update = await refresh();
    owner.signal.throwIfAborted();
    authorize(event, origin);
    owner.pending = update;
    if (!update) return null;
    const { version, body } = update;
    return { currentVersion, version, body };
  });
  ipcMain.handle(INSTALL, (event, version) => {
    const origin = getGatewayOrigin();
    authorize(event, origin);
    if (installing || scheduled) throw new Error('A Studio update is already being prepared or scheduled.');
    const owner = owners.get(event.sender);
    if (!owner?.pending || owner.frame !== event.senderFrame || owner.origin !== origin ||
        version !== owner.pending.version) throw new Error('Check for the update again before installing.');
    installing = install(event, owner).finally(() => { installing = null; });
    return installing;
  });
  return async () => {
    lifetime.abort();
    for (const owner of owners.values()) owner.release();
    ipcMain.removeHandler(CHECK);
    ipcMain.removeHandler(INSTALL);
    await Promise.allSettled([checking, installing]);
  };
}
