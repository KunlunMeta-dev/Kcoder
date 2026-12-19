import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { htmlMediaReference, mapHtmlMediaValue, MAX_HTML_PREVIEW_BYTES, WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES, workspaceExternalFileFormat } from '../shared/workspaceFileFormats.mjs';
import { isTrustedGatewayUrl } from './security-policy.mjs';

const MAX_PENDING = 64;
const MAX_ACKNOWLEDGEMENTS = 128;
const INTERRUPTED_OWNER = 'owner_changed';
const windowsDevice = /^(?:(?:con|prn|aux|nul|conin\$|conout\$)(?:\.|$)|(?:com|lpt)[0-9¹²³](?:\.|$))/iu;

function pathSyntax(value, platform, allowRoot = false) {
  if (typeof value !== 'string' || value.length > 32767 || /[\u0000-\u001f\u007f]/u.test(value)) return false;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(value)) return false;
    const tail = value.slice(3);
    if (!tail) return allowRoot;
    const components = tail.split(/[\\/]/);
    if (allowRoot && components.at(-1) === '') components.pop();
    return components.every(part => part && part !== '.' && part !== '..' &&
      !/[<>:"|?*]/u.test(part) && !/[ .]$/u.test(part) && !windowsDevice.test(part));
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false;
  const components = value.slice(1).split('/');
  if (allowRoot && components.at(-1) === '') components.pop();
  return components.every(part => part && part !== '.' && part !== '..');
}

export function parseFileOpenRequests(argv, platform = process.platform, { allowBare = false } = {}) {
  if (!Array.isArray(argv) || argv.length > 4096 || argv.some(value => typeof value !== 'string'))
    throw new Error('Invalid file-open command line');
  const requestFor = path => {
    if (!pathSyntax(path, platform)) return { path: '', error: 'invalid_path' };
    if (!workspaceExternalFileFormat(path)) return { path: '', error: 'unsupported_type' };
    return { path };
  };
  // Windows may run an application chosen by executable with just the file path.
  if (allowBare && platform === 'win32' && argv.length === 2 && win32.isAbsolute(argv[1]))
    return [requestFor(argv[1])];
  const requests = [];
  for (let index = 1; index < argv.length && argv[index] !== '--'; index++) {
    if (argv[index] !== '--open-file') continue;
    const path = argv[index + 1];
    if (path !== undefined && !path.startsWith('--')) index++;
    requests.push(requestFor(path));
  }
  return requests;
}

function containsPath(root, path, platform) {
  if (!pathSyntax(root, platform, true)) return false;
  const implementation = platform === 'win32' ? win32 : posix;
  const relative = implementation.relative(root, path);
  return !!relative && !implementation.isAbsolute(relative) &&
    relative !== '..' && !relative.startsWith('..' + implementation.sep);
}

const serverIdentity = server => JSON.stringify([
  server.id, server.transport, server.runtime, server.command, server.profile,
  server.settingsFile, server.workspacePath, server.accountIdentity?.principalId,
  server.observationTargetIdentity,
]);
const sameBinding = (left, right) => left?.serverId === right?.serverId &&
  left?.workspaceRoot === right?.workspaceRoot && left?.rootIdentity === right?.rootIdentity;
const resultStatuses = new Set(['opened', 'rejected', 'cancelled']);
const validIdentity = value => value && typeof value === 'object' &&
  Object.hasOwn(value, 'id') && typeof value.id === 'string' &&
  Object.hasOwn(value, 'deliveryId') && typeof value.deliveryId === 'string';
const validRevision = value => typeof value === 'string' && value.length > 0 && value.length <= 512 &&
  !/[\u0000-\u001f\u007f]/u.test(value);

// The shell authorizes an HTML document, never an arbitrary renderer path.
// Keep the bounded media list with its view and discard it when the view closes.
function localMediaSources(html) {
  const paths = new Set();
  const collect = (attribute, value, image) => mapHtmlMediaValue(attribute, value, source => {
    const ref = paths.size < 128 && htmlMediaReference(source);
    if (ref && image === ref.mimeType.startsWith('image/')) paths.add(ref.relative);
    return source;
  });
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:-]*)\b([^<>]{0,8192})>/gi;
  let tag;
  while (paths.size < 128 && (tag = tags.exec(html))) {
    if (!tag[1]) continue;
    const name = tag[1].toLowerCase();
    if (['style', 'script', 'textarea', 'title'].includes(name)) {
      const end = new RegExp('</' + name + '\\s*>', 'ig');
      end.lastIndex = tags.lastIndex;
      const close = end.exec(html);
      if (!close) break;
      if (name === 'style') collect('style', html.slice(tags.lastIndex, close.index), true);
      tags.lastIndex = end.lastIndex;
      continue;
    }
    for (const attr of tag[2].matchAll(/\s([^\s="'<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/gi)) {
      const key = attr[1].toLowerCase();
      if (!(key === 'style' || (key === 'poster' && name === 'video') ||
        (key === 'srcset' && ['img', 'source'].includes(name)) ||
        (key === 'src' && ['img', 'audio', 'video', 'source'].includes(name)))) continue;
      collect(key, (attr[2] ?? attr[3] ?? attr[4]).replaceAll('&amp;', '&'), name === 'img' || key !== 'src');
    }
  }
  return paths;
}

/** Bounded, serial, process-owned file intents. Only a shell argument supplies the addressed file. */
export function createFileOpenController({
  ipcMain, getWindow, getGatewayOrigin, getOwnerKey, getServers, platform = process.platform,
  readLocalFile, saveLocalFile, ownsLocalSession,
}) {
  const localPreview = platform === 'win32' && typeof readLocalFile === 'function';
  const queue = new Map();
  const acknowledgements = new Map();
  let disposed = false;
  let documentGeneration = 0;
  let documentReady = false;
  let localView = null;
  let localSaveInFlight = false;
  let attachedWindow = null;
  let detachWindow = () => {};
  const head = () => queue.values().next().value;
  const notify = () => {
    const window = getWindow();
    if (!disposed && documentReady && window && window === attachedWindow && !window.isDestroyed() &&
        isTrustedGatewayUrl(window.webContents.getURL(), getGatewayOrigin()))
      window.webContents.send('kcoder:file-open:changed');
  };
  const authorize = event => {
    const window = getWindow();
    const origin = getGatewayOrigin();
    if (disposed || !documentReady || !window || window !== attachedWindow ||
        window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        !isTrustedGatewayUrl(event.senderFrame?.url, origin))
      throw new Error('File-open requires the primary local desktop frame');
    return { window, frame: event.senderFrame, documentGeneration, origin, account: getOwnerKey() };
  };
  const matchesOwner = (left, right) => left?.window === right.window &&
    left?.frame === right.frame && left?.documentGeneration === right.documentGeneration &&
    left?.origin === right.origin && left?.account === right.account;
  const recheck = (event, owner) => {
    if (!matchesOwner(owner, authorize(event))) throw new Error('File-open owner changed');
  };
  const localSession = async (event, owner) => {
    if (!owner.account) return false;
    const current = await ownsLocalSession?.();
    recheck(event, owner);
    return current === true;
  };
  const roster = async (event, owner) => {
    if (!owner.account) return null;
    const servers = await getServers();
    recheck(event, owner);
    if (!servers) return null;
    return new Map(servers.filter(server => server.transport === 'local' && server.runtime === 'kcoder')
      .map(server => [server.id, serverIdentity(server)]));
  };
  const matchesDelivery = (request, input, owner) => request?.delivery && request.id === input?.id &&
    request.delivery.id === input.deliveryId && matchesOwner(request.delivery.owner, owner);
  const checked = (input, owner) => {
    const request = head();
    if (!matchesDelivery(request, input, owner)) throw new Error('File-open delivery changed');
    return request;
  };
  const bindingFrom = input => ({
    serverId: input.serverId, workspaceRoot: input.workspaceRoot, rootIdentity: input.rootIdentity,
  });
  const targetIsCurrent = (input, request, servers) => servers?.has(input.serverId) &&
    servers.get(input.serverId) === request.targetIdentities.get(input.serverId);

  ipcMain.handle('kcoder:file-open:pending', async event => {
    const owner = authorize(event);
    const request = head();
    if (!request) return [];
    const servers = localPreview ? null : await roster(event, owner);
    if ((localPreview ? !await localSession(event, owner) : !servers) || head() !== request) return [];
    request.account ??= owner.account;
    // An old request may report its failure, but its path cannot cross to a new account.
    const binding = request.binding;
    const bindingChanged = binding && !targetIsCurrent(binding, request, servers);
    if (request.account !== owner.account || bindingChanged) request.error = INTERRUPTED_OWNER;
    if (!request.delivery || !matchesOwner(request.delivery.owner, owner)) {
      request.delivery = { id: randomUUID(), owner };
      if (!request.binding) request.targetIdentities = servers;
    }
    return [{
      id: request.id,
      deliveryId: request.delivery.id,
      path: request.error ? '' : request.path,
      localTargetIds: localPreview || request.error ? [] : [...request.targetIdentities.keys()],
      ...(localPreview ? { localPreview: true } : {}),
      ...(request.error ? { error: request.error } : {}),
    }];
  });
  ipcMain.handle('kcoder:file-open:bind', async (event, input) => {
    const owner = authorize(event);
    const request = checked(input, owner);
    const binding = bindingFrom(input);
    if (localPreview || request.error || !containsPath(binding.workspaceRoot, request.path, platform) ||
        typeof binding.rootIdentity !== 'string' || !binding.rootIdentity ||
        binding.rootIdentity.length > 512 || /[\u0000-\u001f\u007f]/u.test(binding.rootIdentity) ||
        (request.binding && !sameBinding(request.binding, binding)))
      throw new Error('Invalid file-open workspace binding');
    const servers = await roster(event, owner);
    if (checked(input, owner) !== request || !targetIsCurrent(binding, request, servers) ||
        (request.binding && !sameBinding(request.binding, binding)))
      throw new Error('File-open target changed');
    request.binding = binding;
    request.delivery.bound = true;
    return true;
  });
  if (localPreview) ipcMain.handle('kcoder:file-open:read-local', async (event, identity) => {
    const owner = authorize(event);
    if (!validIdentity(identity) || Object.keys(identity).length !== 2)
      throw new Error('Invalid file-open delivery identity');
    const request = checked(identity, owner);
    const delivery = request.delivery;
    const format = !request.error && pathSyntax(request.path, platform) && workspaceExternalFileFormat(request.path);
    if (!format || request.account !== owner.account || delivery.reading || delivery.readComplete)
      throw new Error('File-open delivery cannot be read');
    delivery.reading = true;
    try {
      if (!await localSession(event, owner)) throw new Error('File-open owner changed');
      checked(identity, owner);
      const html = format.extension === 'html' || format.extension === 'htm';
      // Preserve the original editable text lease for small files. Large HTML
      // uses the same owner-checked, read-only byte reader as documents.
      let result;
      try {
        result = await readLocalFile(request.path, format.kind);
      } catch (error) {
        if (!html || error?.message !== 'external_file_too_large') throw error;
        checked(identity, owner);
        if (!await localSession(event, owner)) throw new Error('File-open owner changed');
        checked(identity, owner);
        result = await readLocalFile(request.path, 'binary');
      }
      const { bytes, revision } = result;
      const limit = html ? MAX_HTML_PREVIEW_BYTES :
        format.kind === 'text' ? WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES : 32 * 1024 * 1024;
      if (!(bytes instanceof Uint8Array)) throw new Error('external_file_unavailable');
      if (bytes.byteLength > limit) throw new Error('external_file_too_large');
      if (!await localSession(event, owner)) throw new Error('File-open owner changed');
      checked(identity, owner);
      const editable = format.kind === 'text' && bytes.byteLength <= WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES && typeof saveLocalFile === 'function' &&
        validRevision(revision) && !delivery.released;
      delivery.revision = editable ? revision : null;
      if (html) request.media = localMediaSources(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
      delivery.readComplete = true;
      return { bytes, editable };
    } finally {
      delivery.reading = false;
    }
  });
  if (localPreview) ipcMain.handle('kcoder:file-open:read-media', async (event, input) => {
    const owner = authorize(event);
    const ref = htmlMediaReference(input?.source);
    if (!validIdentity(input) || Object.keys(input).length !== 3 || !ref)
      throw new Error('Invalid file-open media request');
    const current = () => matchesDelivery(localView, input, owner) ? localView : head();
    const view = current();
    const check = async () => {
      if (!await localSession(event, owner) || current() !== view || !matchesDelivery(view, input, owner) ||
          view.delivery.released || !view.media?.has(ref.relative)) throw new Error('File-open media unavailable');
    };
    await check();
    const root = win32.dirname(view.path);
    const path = win32.join(root, ref.relative);
    if (!pathSyntax(path, platform) || !containsPath(root, path, platform)) throw new Error('Invalid file-open media path');
    const { bytes } = await readLocalFile(path, 'binary');
    await check();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_HTML_PREVIEW_BYTES)
      throw new Error('File-open media unavailable');
    return bytes;
  });
  if (localPreview) ipcMain.handle('kcoder:file-open:release-local', async (event, identity) => {
    const owner = authorize(event);
    if (!validIdentity(identity) || Object.keys(identity).length !== 2)
      throw new Error('Invalid file-open delivery identity');
    if (!await localSession(event, owner)) throw new Error('File-open owner changed');
    if (matchesDelivery(localView, identity, owner)) localView = null;
    // A close can race the opened acknowledgement. Revoke editing without
    // consuming the pending delivery or preventing the normal acknowledgement.
    const request = head();
    if (matchesDelivery(request, identity, owner)) request.delivery.released = true;
  });
  if (localPreview) ipcMain.handle('kcoder:file-open:save-local', async (event, input) => {
    const owner = authorize(event);
    if (!validIdentity(input) || Object.keys(input).length !== 3 ||
        !Object.hasOwn(input, 'content') || typeof input.content !== 'string')
      throw new Error('external_file_edit_unavailable');
    const view = localView;
    if (!matchesDelivery(view, input, owner) || !view.revision)
      throw new Error('external_file_edit_unavailable');
    if (input.content.length > WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES ||
        Buffer.byteLength(input.content, 'utf8') > WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES)
      throw new Error('external_file_too_large');
    if (!input.content.isWellFormed()) throw new Error('external_file_invalid_utf8');
    if (localSaveInFlight) throw new Error('external_file_save_busy');
    localSaveInFlight = true;
    try {
      if (!await localSession(event, owner) || localView !== view)
        throw new Error('external_file_edit_unavailable');
      const revision = await saveLocalFile(view.path, view.revision, input.content);
      const stillOwned = await localSession(event, owner).catch(() => false);
      if (!stillOwned || localView !== view || !validRevision(revision)) {
        if (localView === view) localView = null;
        throw new Error('external_file_save_unknown');
      }
      view.revision = revision;
      if (view.media) view.media = localMediaSources(input.content);
    } finally {
      localSaveInFlight = false;
    }
  });
  ipcMain.handle('kcoder:file-open:ack', async (event, input) => {
    const owner = authorize(event);
    if (!resultStatuses.has(input?.status)) throw new Error('Invalid file-open acknowledgement');
    const binding = input.status === 'opened' && !localPreview ? bindingFrom(input) : null;
    const replay = () => {
      const saved = acknowledgements.get(input.id);
      if (!saved) return null;
      if (saved.delivery.id !== input.deliveryId || !matchesOwner(saved.delivery.owner, owner) ||
          saved.status !== input.status || !sameBinding(saved.binding, binding))
        throw new Error('Conflicting file-open acknowledgement');
      return saved;
    };
    const previous = replay();
    if (previous) {
      if (previous.status === 'opened' && localPreview) {
        if (!await localSession(event, owner)) throw new Error('File-open owner changed');
      } else if (previous.status === 'opened') {
        const servers = await roster(event, owner);
        if (replay() !== previous ||
            servers?.get(previous.binding.serverId) !== previous.targetIdentity)
          throw new Error('File-open target changed');
      }
      return { status: previous.status };
    }
    const request = checked(input, owner);
    if (input.status === 'opened' && localPreview) {
      if (request.error || !request.delivery.readComplete) throw new Error('File-open success requires its current local read');
      if (!await localSession(event, owner)) throw new Error('File-open owner changed');
      const settled = replay();
      if (settled) return { status: settled.status };
      checked(input, owner);
      const { delivery } = request;
      request.revision = delivery.revision;
      localView = !delivery.released && (delivery.revision || request.media) ? request : null;
    } else if (input.status === 'opened') {
      if (request.error || !request.delivery.bound || !sameBinding(request.binding, binding))
        throw new Error('File-open success requires its current workspace binding');
      const servers = await roster(event, owner);
      const settled = replay();
      if (settled) {
        if (servers?.get(settled.binding.serverId) !== settled.targetIdentity)
          throw new Error('File-open target changed');
        return { status: settled.status };
      }
      if (checked(input, owner) !== request || !targetIsCurrent(binding, request, servers))
        throw new Error('File-open target changed');
    }
    queue.delete(request.id);
    acknowledgements.set(request.id, {
      delivery: request.delivery, status: input.status, binding,
      targetIdentity: binding ? request.targetIdentities.get(binding.serverId) : undefined,
    });
    if (acknowledgements.size > MAX_ACKNOWLEDGEMENTS)
      acknowledgements.delete(acknowledgements.keys().next().value);
    if (head()) notify();
    return { status: input.status };
  });
  return {
    attachWindow(window) {
      if (disposed || window === attachedWindow) return;
      detachWindow();
      attachedWindow = window;
      const contents = window.webContents;
      const retire = () => {
        documentGeneration++;
        documentReady = false;
        localView = null;
      };
      const navigate = (event, _url, isInPlace, isMainFrame) => {
        if ((event?.isMainFrame ?? isMainFrame) && !(event?.isSameDocument ?? isInPlace)) retire();
      };
      const ready = () => {
        documentReady = true;
        if (head()) notify();
      };
      // Electron can reuse WebFrameMain across a same-origin reload; the
      // document's lease must retire at navigation, rather than by object ID.
      retire();
      contents.on('did-start-navigation', navigate);
      contents.on('render-process-gone', retire);
      contents.on('dom-ready', ready);
      detachWindow = () => {
        contents.removeListener('did-start-navigation', navigate);
        contents.removeListener('render-process-gone', retire);
        contents.removeListener('dom-ready', ready);
      };
    },
    enqueue(requests) {
      if (disposed) return requests.length;
      const space = MAX_PENDING - queue.size;
      for (const request of requests.slice(0, space)) {
        const id = randomUUID();
        queue.set(id, { ...request, id, account: getOwnerKey() });
      }
      if (space && requests.length) notify();
      return Math.max(0, requests.length - space);
    },
    get pendingCount() { return queue.size; },
    changed() {
      if (localView && localView.delivery.owner.account !== getOwnerKey()) localView = null;
      if (head()) notify();
    },
    dispose() {
      disposed = true;
      detachWindow();
      attachedWindow = null;
      localView = null;
      queue.clear();
      acknowledgements.clear();
      for (const method of ['pending', 'bind', 'ack'])
        ipcMain.removeHandler(`kcoder:file-open:${method}`);
      if (localPreview) for (const method of ['read-local', 'read-media', 'save-local', 'release-local'])
        ipcMain.removeHandler(`kcoder:file-open:${method}`);
    },
  };
}
