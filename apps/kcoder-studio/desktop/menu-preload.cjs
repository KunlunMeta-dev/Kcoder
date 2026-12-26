const { contextBridge, ipcRenderer } = require('electron');
const scope = process.argv.find(value => value.startsWith('--kcoder-window-scope='))?.split('=')[1];
if (scope && !/^[a-zA-Z0-9-]{1,64}$/.test(scope)) throw new Error('Invalid desktop window scope');
const invoke = (channel, ...args) => ipcRenderer.invoke(scope ? `${channel}:${scope}` : channel, ...args);
// Keep in sync with desktop/local-models/ipc-controller.mjs LOCAL_MODELS_METHODS.
const LOCAL_MODEL_METHODS = ['refreshHardware', 'updateSettings', 'installRuntime', 'checkRuntimeUpdate', 'cancelRuntimeInstall', 'removeRuntime',
  'selectRuntime', 'selectRuntimeVersion', 'previewDownload', 'download', 'pauseDownload', 'resumeDownload', 'cancelDownload',
  'searchMarket', 'prepareMarketDownload', 'resolveCustom',
  'addCustom', 'pickImport', 'pickImportMmproj', 'confirmImport', 'relocate', 'verify', 'start', 'stop', 'updateModel',
  'diagnostics', 'previewDelete', 'delete', 'previewModelsDirectory', 'applyModelsDirectory',
  'deleteModelsDirectoryResidue', 'openFolder', 'recordRegistration'];
function localModelsBridge() {
  const bridge = { snapshot: () => invoke('kcoder:local-models:snapshot') };
  for (const method of LOCAL_MODEL_METHODS) bridge[method] = request => invoke(`kcoder:local-models:${method}`, request);
  // One main-process subscription per window, shared by every renderer listener.
  let subscribers = 0;
  bridge.subscribe = callback => {
    if (typeof callback !== 'function') throw new TypeError('Expected a local models listener');
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('kcoder:local-models:event', listener);
    if (subscribers++ === 0) void Promise.resolve(invoke('kcoder:local-models:subscribe')).catch(() => {});
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      ipcRenderer.removeListener('kcoder:local-models:event', listener);
      if (--subscribers === 0) void Promise.resolve(invoke('kcoder:local-models:unsubscribe')).catch(() => {});
    };
  };
  return Object.freeze(bridge);
}

const windowsImagePaste = process.platform === 'win32' && process.argv.includes('--kcoder-windows-png-paste');
if (process.isMainFrame && windowsImagePaste) {
  // A native menu command may consume transient activation before the
  // clipboard event. Accept only a single recent trusted Paste selection.
  let menuPasteUntil = 0;
  window.addEventListener('click', event => {
    if (!event.isTrusted) return;
    menuPasteUntil = event.target?.closest?.('[data-desktop-command-menu] button[data-kcoder-paste-command]:enabled')
      ? performance.now() + 1000 : 0;
  }, true);
  // Chromium can deliver a trusted, empty paste for a registered Windows PNG.
  // Keep the read in this isolated world. Do not expose a clipboard API.
  window.addEventListener('paste', async event => {
    const data = event.clipboardData;
    if (!event.isTrusted) return;
    const activated = navigator.userActivation?.isActive || performance.now() < menuPasteUntil;
    menuPasteUntil = 0;
    if (!activated || event.defaultPrevented ||
        !data || data.files.length || data.items.length || Array.from(data.types).some(type => type !== 'Files')) return;
    const editor = document.activeElement;
    const owner = editor?.getAttribute('data-kcoder-image-paste');
    const current = () => document.visibilityState === 'visible' && document.hasFocus() &&
      document.activeElement === editor && editor.isContentEditable &&
      editor.getAttribute('data-kcoder-image-paste') === owner;
    if (!owner || !editor.contains(event.target) || !current()) return;
    // An empty paste makes ProseMirror move focus into a temporary editable
    // element. Claim this event before awaiting IPC so real blur can still
    // invalidate a pending attachment.
    event.preventDefault();
    editor.dispatchEvent(new Event('kcoder:paste-image-start'));
    let blurred = false;
    const invalidate = () => { blurred = true; };
    editor.addEventListener('blur', invalidate, { once: true });
    try {
      const bytes = await ipcRenderer.invoke('kcoder:paste:windows-png');
      if (blurred || !current()) return;
      if (bytes?.tooLarge === true) {
        const { width, height, bytes: size } = bytes;
        editor.dispatchEvent(new CustomEvent('kcoder:paste-image-too-large', { detail: { width, height, size } }));
        return;
      }
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return;
      const file = new File([bytes], 'clipboard.png', { type: 'image/png' });
      editor.dispatchEvent(new CustomEvent('kcoder:paste-image', { detail: file }));
    } catch {
      // A closing window or an unavailable format leaves the draft untouched.
    } finally {
      editor.removeEventListener('blur', invalidate);
      if (editor.getAttribute('data-kcoder-image-paste') === owner) {
        editor.dispatchEvent(new Event('kcoder:paste-image-end'));
      }
    }
  }, true);
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('kcoderDesktopHost', Object.freeze({
    capabilities: Object.freeze({ completionBadge: process.platform === 'win32', windowsImagePaste }),
    widgets: Object.freeze({
      getCapabilities: () => ipcRenderer.invoke('kcoder:widgets:capabilities'),
      authorize: request => ipcRenderer.invoke('kcoder:widgets:authorize', request),
      heartbeat: request => ipcRenderer.invoke('kcoder:widgets:heartbeat', request),
      revoke: request => ipcRenderer.invoke('kcoder:widgets:revoke', request),
      onRevoked: callback => {
        if (typeof callback !== 'function') throw new TypeError('Expected a widget listener');
        const listener = (_event, value) => callback(value);
        ipcRenderer.on('kcoder:widgets:revoked', listener);
        return () => ipcRenderer.removeListener('kcoder:widgets:revoked', listener);
      },
    }),
    htmlPreview: Object.freeze({
      getCapabilities: () => ipcRenderer.invoke('kcoder:html-preview:capabilities'),
      authorize: request => ipcRenderer.invoke('kcoder:html-preview:authorize', request),
      heartbeat: request => ipcRenderer.invoke('kcoder:html-preview:heartbeat', request),
      revoke: request => ipcRenderer.invoke('kcoder:html-preview:revoke', request),
      onRevoked: callback => {
        if (typeof callback !== 'function') throw new TypeError('Expected an HTML preview listener');
        const listener = (_event, value) => callback(value);
        ipcRenderer.on('kcoder:html-preview:revoked', listener);
        return () => ipcRenderer.removeListener('kcoder:html-preview:revoked', listener);
      },
    }),
    ...(process.argv.includes('--kcoder-local-directory-picker') ? {
      confirmGroupWorkspaceTrust: options => invoke('kcoder:directories:group-trust', options),
      pickWorkspacePaths: options => invoke('kcoder:directories:pick', options),
    } : {}),
    ...(process.argv.includes('--kcoder-local-storage-locations') ? {
      storageLocations: Object.freeze({
        read: options => options?.measureCache === true ? invoke('kcoder:storage-locations:read', { measureCache: true }) : invoke('kcoder:storage-locations:read'),
        pick: options => invoke('kcoder:storage-locations:pick', options),
        preview: options => invoke('kcoder:storage-locations:preview', options),
        migrate: options => invoke('kcoder:storage-locations:migrate', options),
        retry: options => invoke('kcoder:storage-locations:retry', options),
        cleanupPreview: options => invoke('kcoder:storage-locations:cleanupPreview', options),
        cleanupConfirm: options => invoke('kcoder:storage-locations:cleanupConfirm', options),
        cleanupStatus: options => invoke('kcoder:storage-locations:cleanupStatus', options),
      }),
    } : {}),
    ...(process.argv.includes('--kcoder-local-models') ? { localModels: localModelsBridge() } : {}),
    ...(process.argv.includes('--kcoder-app-update') ? {
      appUpdate: Object.freeze({
        check: () => ipcRenderer.invoke('kcoder:app-update:check'),
        install: version => ipcRenderer.invoke('kcoder:app-update:install', version),
        onProgress: callback => {
          if (typeof callback !== 'function') throw new TypeError('Expected an update progress listener');
          const listener = (_event, progress) => callback(progress);
          ipcRenderer.on('kcoder:app-update:progress', listener);
          return () => ipcRenderer.removeListener('kcoder:app-update:progress', listener);
        },
      }),
    } : {}),
    ...(process.argv.includes('--kcoder-local-workspace-open') ? {
      takeWorkspaceOpenRequests: () => ipcRenderer.invoke('kcoder:workspace-open:pending'),
      acknowledgeWorkspaceOpen: id => ipcRenderer.invoke('kcoder:workspace-open:ack', id),
      onWorkspaceOpen: callback => {
        if (typeof callback !== 'function') throw new TypeError('Expected a workspace listener');
        const listener = () => callback();
        ipcRenderer.on('kcoder:workspace-open:changed', listener);
        return () => ipcRenderer.removeListener('kcoder:workspace-open:changed', listener);
      },
    } : {}),
    ...(!scope && process.argv.includes('--kcoder-local-file-open') ? {
      takeFileOpenRequests: () => ipcRenderer.invoke('kcoder:file-open:pending'),
      ...(process.argv.includes('--kcoder-local-file-preview') ? {
        readLocalHtmlMedia: input => ipcRenderer.invoke('kcoder:file-open:read-media', input),
        readLocalFileOpen: identity => ipcRenderer.invoke('kcoder:file-open:read-local', identity),
        saveLocalFileOpen: input => ipcRenderer.invoke('kcoder:file-open:save-local', input),
        releaseLocalFileOpen: identity => ipcRenderer.invoke('kcoder:file-open:release-local', identity),
      } : {}),
      bindFileOpenRequest: request => ipcRenderer.invoke('kcoder:file-open:bind', request),
      acknowledgeFileOpen: request => ipcRenderer.invoke('kcoder:file-open:ack', request),
      onFileOpen: callback => {
        if (typeof callback !== 'function') throw new TypeError('Expected a file-open listener');
        const listener = () => callback();
        ipcRenderer.on('kcoder:file-open:changed', listener);
        return () => ipcRenderer.removeListener('kcoder:file-open:changed', listener);
      },
    } : {}),
    ...(process.argv.includes('--kcoder-local-microphone') ? {
      microphone: Object.freeze({
        remembered: () => ipcRenderer.invoke('kcoder:microphone:status'),
        forget: () => ipcRenderer.invoke('kcoder:microphone:forget'),
      }),
    } : {}),
    ...(process.argv.includes('--kcoder-workspace-browser') ? {
      workspaceBrowser: Object.freeze({
        command: request => invoke('kcoder:workspace-browser', request),
        subscribe: callback => {
          if (typeof callback !== 'function') throw new TypeError('Expected a browser listener');
          const listener = (_event, state) => callback(state);
          ipcRenderer.on('kcoder:workspace-browser:state', listener);
          return () => ipcRenderer.removeListener('kcoder:workspace-browser:state', listener);
        },
      }),
    } : {}),
    download: params => ipcRenderer.invoke('kcoder:download', params),
    ...(process.argv.includes('--kcoder-group-attention') ? {
      notifyGroupAttention: (kind, language) => ipcRenderer.invoke('kcoder:group-attention', kind, language),
    } : {}),
    readFeedbackDiagnostics: options => ipcRenderer.invoke('kcoder:feedback:diagnostics', options),
    captureFeedbackScreenshot: () => ipcRenderer.invoke('kcoder:feedback:capture'),
    setPreferences: preferences => invoke('kcoder:tray:preferences', preferences),
    setTrayState: state => invoke('kcoder:tray:state', state),
    setTaskActivity: count => invoke('kcoder:tray:activity', count),
    getTrayCapabilities: () => invoke('kcoder:tray:capabilities'),
    hideToTray: () => invoke('kcoder:tray:hide'),
    windowAction: action => invoke('kcoder:tray:window', action),
    onMenuCommand: callback => {
      if (typeof callback !== 'function') throw new TypeError('Expected a menu listener');
      const listener = (_event, command) => {
        if (['new-chat', 'new-temporary-chat', 'open-folder', 'logout'].includes(command)) callback(command);
      };
      ipcRenderer.on('kcoder:menu:command', listener);
      return () => ipcRenderer.removeListener('kcoder:menu:command', listener);
    },
    onSettings: callback => {
      if (typeof callback !== 'function') throw new TypeError('Expected a settings listener');
      const listener = () => callback();
      ipcRenderer.on('kcoder:tray:settings', listener);
      return () => ipcRenderer.removeListener('kcoder:tray:settings', listener);
    },
  }));
  // Older Gateway renderers export Blob files with a disconnected anchor. Adapt
  // only this main document; the host still mints its ordinary one-use permit.
  try {
    if (typeof contextBridge.executeInMainWorld !== 'function') throw new Error('Adapter unavailable');
    contextBridge.executeInMainWorld({ func: () => {
      const nativeClick = HTMLAnchorElement.prototype.click;
      let downloadPending = false;
      const notify = result => window.dispatchEvent(new CustomEvent('kcoder:download-result', { detail: result }));
      const download = link => {
        if (link.ownerDocument !== document || !link.download || !link.href.startsWith('blob:')) return false;
        try { if (new URL(link.href).origin !== location.origin) return false; }
        catch { return false; }
        if (downloadPending) return true;
        downloadPending = true;
        const filename = link.download;
        void (async () => {
          try { notify(await window.kcoderDesktopHost.download({ url: link.href, filename })); }
          catch { console.warn('DESKTOP_LEGACY_DOWNLOAD_FAILED'); notify({ status: 'interrupted', filename }); }
          finally { downloadPending = false; }
        })();
        return true;
      };
      Object.defineProperty(HTMLAnchorElement.prototype, 'click', {
        configurable: true, writable: true,
        value: function () { if (this.isConnected || !download(this)) nativeClick.call(this); },
      });
      document.addEventListener('click', event => {
        const link = event.target?.closest?.('a[download]');
        if (!event.defaultPrevented && link && download(link)) event.preventDefault();
      });
    } });
  } catch { console.warn('DESKTOP_BLOB_ADAPTER_UNAVAILABLE'); }
}

// Expose only allowlisted menu operations, never the IPC object or Node primitives.
if (process.isMainFrame && process.argv.includes('--kcoder-custom-menu')) {
  contextBridge.exposeInMainWorld('kcoderDesktopMenu', Object.freeze({
    list: locale => invoke('kcoder:menu:list', locale),
    invoke: (index, position) => invoke('kcoder:menu:invoke', { index, position }),
    setTheme: (dark, backgroundColor) => invoke('kcoder:menu:theme', dark, backgroundColor),
    setVisible: visible => invoke('kcoder:menu:visible', visible),
    open: (index, x, y) => invoke('kcoder:menu:open', { index, x, y }),
  }));
}
