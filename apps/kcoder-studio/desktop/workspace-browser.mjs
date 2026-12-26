import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isTrustedGatewayUrl } from './security-policy.mjs';

const channel = 'kcoder:workspace-browser';
const maxTabs = 8;
const maxViews = 16;
const maxDocument = 32 * 1024 * 1024;
const zoomSteps = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300];
const exportTypes = new Map([['csv', 'text/csv'], ['json', 'application/json'], ['png', 'image/png']]);

// Only accept Chromium's own gesture and response metadata. Never let HTML
// supply a destination path, overwrite decision or privileged save command.
export function localExportOptions(item, documentUrl) {
  const prefix = 'blob:' + documentUrl;
  const url = item.getURL();
  const chain = item.getURLChain();
  const size = item.getTotalBytes();
  if (item.hasUserGesture?.() !== true || !url.startsWith(prefix) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(url.slice(prefix.length)) ||
      chain.length !== 1 || chain[0] !== url ||
      !Number.isSafeInteger(size) || size <= 0 || size > maxDocument) return null;
  const name = item.getFilename();
  const match = /^([\p{L}\p{N}_-][\p{L}\p{M}\p{N}_ ()-]{0,119})\.(csv|json|png)$/iu.exec(name);
  if (!match || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(match[1].trim()) ||
      Buffer.byteLength(name) > 240) return null;
  const extension = match[2].toLowerCase();
  if (item.getMimeType().split(';', 1)[0].trim().toLowerCase() !== exportTypes.get(extension)) return null;
  return {
    defaultPath: name,
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
    properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
  };
}

export function webUrl(value, gateway) {
  if (typeof value !== 'string' || value.length > 16384) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin === gateway)
      return null;
    return url.href;
  } catch {
    return null;
  }
}

// The page never receives a preload or a reference to the privileged window.
// Only the trusted workbench can create views and select their visible bounds.
export function registerWorkspaceBrowser({
  window,
  ipcMain,
  session,
  WebContentsView,
  Menu,
  clipboard,
  locale,
  getOrigin,
  channelScope = '',
}) {
  const commandChannel = channelScope ? channel + ':' + channelScope : channel;
  const owner = window.webContents;
  const groups = new Map();
  let showing;
  const valid = () =>
    !window.isDestroyed() && !owner.isDestroyed() && isTrustedGatewayUrl(owner.getURL(), getOrigin());
  const allow = (url) => webUrl(url, getOrigin());
  function hide(group) {
    if (!group || showing !== group) return;
    showing = undefined;
    if (!window.isDestroyed()) window.contentView.removeChildView(group.shown);
    group.shown = null;
  }
  function show(group) {
    const view = group.tabs.get(group.selected)?.view;
    const box = group.bounds;
    if (!view || !box || !valid()) return hide(group);
    const scale = owner.getZoomFactor();
    const [width, height] = window.getContentSize();
    const x = Math.max(0, Math.round(box.x * scale));
    const y = Math.max(0, Math.round(box.y * scale));
    const w = Math.min(width - x, Math.round(box.width * scale));
    const h = Math.min(height - y, Math.round(box.height * scale));
    if (w < 8 || h < 8) return hide(group);
    view.setBounds({ x, y, width: w, height: h });
    if (showing === group && group.shown === view) return;
    hide(showing);
    window.contentView.addChildView(view);
    group.shown = view;
    showing = group;
    // Only the initial display of a local document may request focus. A resize
    // or a menu closing must not take focus back from the chat composer.
    if (group.document && !group.document.presented) {
      group.document.presented = true;
      if (window.isFocused()) view.webContents.focus();
    }
  }
  function update(group, command) {
    if (!valid() || groups.get(group.id) !== group) return;
    owner.send(channel + ':state', {
      id: group.id,
      selected: group.selected,
      command,
      tabs: [...group.tabs.values()].map((tab) => {
        const wc = tab.view.webContents;
        return {
          id: tab.id,
          title: wc.getTitle().slice(0, 200),
          url: allow(wc.getURL()) || tab.url,
          failed: tab.failed,
          loading: wc.isLoading(),
          zoom: Math.round(wc.getZoomFactor() * 100),
          match: tab.match,
          back: wc.navigationHistory.canGoBack(),
          forward: wc.navigationHistory.canGoForward(),
        };
      }),
    });
  }
  function stopFind(tab) {
    if (tab?.findRequest === undefined) return;
    tab.findRequest = undefined;
    tab.match = undefined;
    tab.view.webContents.stopFindInPage('clearSelection');
  }
  function select(group, tab) {
    if (tab.id !== group.selected) stopFind(group.tabs.get(group.selected));
    group.selected = tab.id;
    show(group);
    update(group);
  }
  function find(group, tab, query, direction) {
    if (typeof query !== 'string' || query.length > 1024) throw new Error('BROWSER_FIND');
    if (!query) stopFind(tab);
    else {
      tab.match = undefined;
      tab.findRequest = tab.view.webContents.findInPage(query, {
        forward: direction !== 'previous',
        findNext: !direction || tab.findRequest === undefined,
      });
    }
    update(group);
  }
  function zoom(group, tab, direction) {
    const wc = tab.view.webContents;
    const percent = Math.round(wc.getZoomFactor() * 100);
    const next = direction === 'in' ? zoomSteps.find(step => step > percent)
      : direction === 'out' ? zoomSteps.findLast(step => step < percent) : 100;
    if (next !== undefined) wc.setZoomFactor(next / 100);
    update(group);
  }
  function close(group, tab) {
    if (!group.tabs.delete(tab.id)) return;
    if (group.shown === tab.view) hide(group);
    if (group.selected === tab.id) group.selected = [...group.tabs.keys()].at(-1) ?? null;
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    if (group.bounds && group.tabs.size) show(group);
    update(group);
  }
  function dispose(group) {
    hide(group);
    groups.delete(group.id);
    group.bounds = null;
    for (const tab of [...group.tabs.values()]) close(group, tab);
    for (const item of group.downloads) item.cancel();
    group.session.removeListener('will-download', group.download);
    if (group.document) group.session.protocol.unhandle('https');
    group.session.webRequest.onBeforeRequest((_details, done) => done({ cancel: true }));
    const cleaning = group.session.clearStorageData();
    void cleaning.catch(() => {});
    return cleaning;
  }
  function createGroup(id, document) {
    if (groups.size >= maxViews) throw new Error('BROWSER_LIMIT');
    const ses = session.fromPartition('kcoder-workspace-' + randomUUID(), { cache: false });
    const group = {
      id,
      session: ses,
      tabs: new Map(),
      selected: null,
      document,
      bounds: null,
      downloads: new Set(),
      shown: null,
    };
    ses.setPermissionCheckHandler(() => false);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    group.download = (event, item, source) => {
      const tab = group.tabs.get(group.selected);
      if (
        showing !== group ||
        !tab ||
        !source ||
        tab.view.webContents !== source ||
        group.downloads.size >= 3 ||
        !valid() ||
        !window.isFocused()
      ) {
        event.preventDefault();
        return;
      }
      // No automatic file writes. Chromium asks for a destination for every item.
      const options = document
        ? source.isFocused() && !group.downloads.size && localExportOptions(item, document.url)
        : item.getURL().startsWith('data:application/pdf;base64,')
          ? { defaultPath: 'page.pdf', filters: [{ name: 'PDF', extensions: ['pdf'] }] }
          : { defaultPath: basename(item.getFilename()) || 'download' };
      if (!options) {
        event.preventDefault();
        return;
      }
      item.setSaveDialogOptions(options);
      group.downloads.add(item);
      item.once('done', (_event, status) => {
        group.downloads.delete(item);
        update(
          group,
          status === 'completed' ? 'saved' : status === 'cancelled' ? 'cancelled' : 'downloadFailed',
        );
      });
      update(group, 'saving');
    };
    ses.on('will-download', group.download);
    ses.webRequest.onBeforeRequest((details, done) => {
      const url = details.url;
      const internal = url.startsWith('data:') || url.startsWith('blob:') || url === 'about:blank';
      if (document) return done({ cancel: !internal && url !== document.url });
      if (internal && details.resourceType !== 'mainFrame') return done({});
      const request = url.replace(/^ws(s?):/, 'http$1:');
      done({ cancel: !allow(request) });
    });
    if (document) {
      // This is a top-level view with no parent, a random .invalid origin
      // and a fresh, non-persistent partition per document. Its own web storage
      // works without granting access to Studio, other pages or local files.
      ses.protocol.handle('https', (request) => {
        if (request.url !== document.url) return new Response(null, { status: 403 });
        return new Response(document.html, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            // Let client-side validation and submit handlers run. Form actions,
            // navigation and network requests remain independently blocked.
            'Content-Security-Policy':
              "sandbox allow-scripts allow-same-origin allow-forms allow-downloads; default-src 'none'; worker-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'",
            'Referrer-Policy': 'no-referrer',
            'X-DNS-Prefetch-Control': 'off',
          },
        });
      });
    }
    groups.set(id, group);
    return group;
  }
  function navigate(group, tab, url, referrer) {
    tab.url = url;
    tab.failed = false;
    const options = allow(referrer?.url) ? { httpReferrer: referrer } : {};
    void tab.view.webContents.loadURL(url, options).catch((error) => {
      if (error.code !== 'ERR_ABORTED' && tab.url === url && group.tabs.has(tab.id)) {
        tab.failed = true;
        update(group);
      }
    });
  }
  function addTab(group, url, { referrer, background = false } = {}) {
    let count = 0;
    for (const item of groups.values()) count += item.tabs.size;
    if (group.tabs.size >= maxTabs || count >= maxViews) {
      update(group, 'limit');
      return;
    }
    const view = new WebContentsView({
      webPreferences: {
        session: group.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        disableDialogs: !!group.document,
        navigateOnDragDrop: false,
        devTools: false,
      },
    });
    const wc = view.webContents;
    const tab = { id: randomUUID(), view, url, failed: false };
    group.tabs.set(tab.id, tab);
    if (!background) {
      stopFind(group.tabs.get(group.selected));
      group.selected = tab.id;
    }
    const current = () => valid() && showing === group && group.selected === tab.id;
    const zh = locale?.startsWith('zh');
    const print = async (pdf) => {
      if (!current() || group.document || tab.printing || !window.isFocused()) return;
      tab.printing = true;
      const page = tab.page;
      try {
        if (pdf) {
          const bytes = await wc.printToPDF({ printBackground: true });
          if (!current() || page !== tab.page || !window.isFocused()) return;
          if (!bytes.length || bytes.length > maxDocument) throw new Error('BROWSER_PDF_SIZE');
          // Route generated bytes through the same visible-tab save dialog as
          // downloads. The page never receives the PDF or a filesystem path.
          wc.downloadURL('data:application/pdf;base64,' + bytes.toString('base64'));
        } else {
          const result = await new Promise(resolve => wc.print({ silent: false },
            (ok, reason) => resolve(ok || /cancel/i.test(reason))));
          if (!result && current() && page === tab.page) update(group, 'printFailed');
        }
      } catch {
        if (current() && page === tab.page) update(group, 'printFailed');
      } finally {
        tab.printing = false;
      }
    };
    const printItems = () => [
      { label: zh ? '打印…' : 'Print…', click: () => void print(false) },
      { label: zh ? '另存为 PDF…' : 'Save as PDF…', click: () => void print(true) },
    ];
    wc.on('will-attach-webview', (event) => event.preventDefault());
    const guard = (event, value) => {
      if (group.document || !allow(value ?? event.url)) event.preventDefault();
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.setWindowOpenHandler((details) => {
      const dest = allow(details.url);
      if (current() && !group.document && dest && !details.postBody)
        addTab(group, dest, { referrer: details.referrer, background: details.disposition === 'background-tab' });
      return { action: 'deny' };
    });
    wc.on('destroyed', () => close(group, tab));
    wc.on('render-process-gone', () => {
      tab.failed = true;
      update(group);
    });
    wc.on('did-start-navigation', (_e, _url, _inPlace, main) => {
      if (main) {
        tab.failed = false;
        if (!_inPlace) {
          tab.page = Symbol();
          stopFind(tab);
        }
      }
    });
    wc.on('found-in-page', (_event, result) => {
      if (result.requestId !== tab.findRequest || !result.finalUpdate || group.selected !== tab.id) return;
      tab.match = { active: result.activeMatchOrdinal, count: result.matches };
      update(group);
    });
    wc.on('zoom-changed', (_event, direction) => {
      if (current()) zoom(group, tab, direction);
    });
    wc.on('did-fail-load', (_e, code, _message, _url, main) => {
      if (main && code !== -3) {
        tab.failed = true;
        update(group);
      }
    });
    for (const event of [
      'page-title-updated',
      'did-start-loading',
      'did-stop-loading',
      'did-navigate',
      'did-navigate-in-page',
    ])
      wc.on(event, () => update(group));
    wc.on('context-menu', (_e, info) => {
      if (!current()) return;
      const items = [];
      const link = !group.document && allow(info.linkURL);
      if (link)
        items.push({
          label: locale?.startsWith('zh') ? '在新标签页打开' : 'Open in new tab',
          click: () => {
            if (current()) addTab(group, link);
          },
        });
      if (link && clipboard)
        items.push({
          label: locale?.startsWith('zh') ? '复制链接地址' : 'Copy link address',
          click: () => {
            if (current() && window.isFocused()) clipboard.writeText(link);
          },
        });
      if (info.isEditable) items.push({ role: 'cut' }, { role: 'paste' });
      if (info.selectionText) items.push({ role: 'copy' });
      items.push({ role: 'selectAll' });
      if (!group.document) items.push(...printItems());
      items.push(
        { type: 'separator' },
        { label: zh ? '在页内查找' : 'Find in page', click: () => {
          if (!current()) return;
          owner.focus();
          update(group, 'find');
        } },
        { label: zh ? '放大' : 'Zoom in', click: () => current() && zoom(group, tab, 'in') },
        { label: zh ? '缩小' : 'Zoom out', click: () => current() && zoom(group, tab, 'out') },
        { label: zh ? '恢复默认缩放' : 'Actual size', click: () => current() && zoom(group, tab, 'reset') },
      );
      Menu.buildFromTemplate(items).popup({ window });
    });
    wc.on('before-input-event', (event, input) => {
      if (!current() || input.type !== 'keyDown' || input.isComposing) return;
      const key = input.key.toLowerCase();
      const shortcut = process.platform === 'darwin' ? input.meta : input.control;
      if (input.alt && !shortcut && !group.document && ['arrowleft', 'arrowright'].includes(key)) {
        event.preventDefault();
        const history = wc.navigationHistory;
        if (key === 'arrowleft' && history.canGoBack()) history.goBack();
        if (key === 'arrowright' && history.canGoForward()) history.goForward();
      } else if (input.alt) return;
      else if (!group.document && shortcut && key === 'p') {
        event.preventDefault();
        Menu.buildFromTemplate(printItems()).popup({window});
      } else if (key === 'f5' || (shortcut && key === 'r')) {
        event.preventDefault();
        if (input.shift || (input.control && key === 'f5')) wc.reloadIgnoringCache();
        else wc.reload();
      } else if (key === 'f3' || (shortcut && key === 'f')) {
        event.preventDefault();
        owner.focus();
        update(group, 'find');
      } else if (key === 'escape' && tab.findRequest !== undefined) {
        event.preventDefault();
        stopFind(tab);
        update(group, 'endFind');
      } else if (key === 'escape' && wc.isLoading()) {
        event.preventDefault();
        wc.stop();
      } else if (!group.document && input.control && key === 'tab') {
        event.preventDefault();
        const tabs = [...group.tabs.values()];
        select(group, tabs[(tabs.indexOf(tab) + (input.shift ? -1 : 1) + tabs.length) % tabs.length]);
        group.shown?.webContents.focus();
      } else if (shortcut) {
        if (['c', 'x', 'v', 'a'].includes(key)) {
          event.preventDefault();
          wc[{ c: 'copy', x: 'cut', v: 'paste', a: 'selectAll' }[key]]();
        } else if (['+', '=', '-', '0'].includes(key)) {
          event.preventDefault();
          zoom(group, tab, key === '0' ? 'reset' : key === '-' ? 'out' : 'in');
        } else if (!group.document && /^[1-9]$/.test(key)) {
          event.preventDefault();
          const target = [...group.tabs.values()].at(key === '9' ? -1 : Number(key) - 1);
          if (target) {
            select(group, target);
            group.shown?.webContents.focus();
          }
        } else if (!group.document && ['l', 't', 'w'].includes(key)) {
          event.preventDefault();
          if (key === 'w') close(group, tab);
          else {
            owner.focus();
            update(group, key === 'l' ? 'address' : 'new');
          }
        }
      }
    });
    navigate(group, tab, url, referrer);
    show(group);
    update(group);
  }
  function clear() {
    for (const group of [...groups.values()]) dispose(group);
  }
  const navigated = (_event, _url, inPlace, main) => {
    if (main && !inPlace) clear();
  };
  owner.on('did-start-navigation', navigated);
  owner.on('render-process-gone', clear);
  owner.once('destroyed', clear);
  ipcMain.handle(commandChannel, (event, req) => {
    if (
      event.sender !== owner ||
      !event.senderFrame ||
      event.senderFrame !== owner.mainFrame ||
      !valid() ||
      !isTrustedGatewayUrl(event.senderFrame.url, getOrigin()) ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(req?.id ?? '')
    )
      throw new Error('BROWSER_OWNER');
    const { action, id } = req;
    if (action === 'clear') {
      return Promise.all(
        [...groups.values()].map((current) => {
          const cleaning = dispose(current);
          owner.send(channel + ':state', { id: current.id, command: 'cleared', selected: null, tabs: [] });
          return cleaning;
        }),
      ).then(() => undefined);
    }
    let group = groups.get(id);
    if (action === 'open' || action === 'document') {
      const local = action === 'document';
      if (local && (typeof req.html !== 'string' || Buffer.byteLength(req.html) > maxDocument * 4))
        throw new Error('BROWSER_DOCUMENT');
      const url = local ? 'https://' + randomUUID() + '.invalid/' : allow(req.url);
      if (!url || (group && (local || group.document))) throw new Error('BROWSER_URL');
      group ??= createGroup(id, local ? { url, html: req.html } : null);
      addTab(group, url);
      return;
    }
    if (!group) return;
    if (action === 'dispose') return dispose(group);
    if (action === 'hide') {
      group.bounds = null;
      hide(group);
      return;
    }
    if (action === 'bounds') {
      const { x, y, width, height } = req;
      if (![x, y, width, height].every(Number.isFinite)) throw new Error('BROWSER_BOUNDS');
      group.bounds = { x, y, width, height };
      show(group);
      return;
    }
    const tab = group.tabs.get(req.tab);
    if (!tab) return;
    const wc = tab.view.webContents;
    if (action === 'close') return close(group, tab);
    if (action === 'select') return select(group, tab);
    if (tab.id !== group.selected) return;
    if (action === 'find') return find(group, tab, req.query, req.direction);
    if (action === 'endFind') {
      stopFind(tab);
      if (showing === group && window.isFocused()) wc.focus();
      update(group);
      return;
    }
    if (action === 'resetZoom') return zoom(group, tab, 'reset');
    if (action === 'reload') return wc.reload();
    if (group.document) return;
    if (action === 'navigate' && allow(req.url)) navigate(group, tab, allow(req.url));
    if (action === 'stop') wc.stop();
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
  });
  return () => {
    ipcMain.removeHandler(commandChannel);
    owner.removeListener('did-start-navigation', navigated);
    owner.removeListener('render-process-gone', clear);
    owner.removeListener('destroyed', clear);
    clear();
  };
}
