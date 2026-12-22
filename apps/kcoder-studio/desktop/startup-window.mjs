import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startupDocument } from './startup-document.mjs';

const startupLogo = new URL('../renderer/src/assets/kunlunmeta-logo.png', import.meta.url);
const startupStylesheet = new URL('../shared/startup-scene.css', import.meta.url);

/** Observe only the captured window's native visibility, never its page or session. */
export function ownedDesktopWindowObservation(window, { currentWindow, isQuitting }, stage) {
  const destroyed = window.isDestroyed();
  const result = { stage, current: currentWindow() === window, quitting: isQuitting(), destroyed };
  if (destroyed) return result;
  const handle = window.getNativeWindowHandle();
  return { ...result, visible: window.isVisible(), minimized: window.isMinimized(),
    hwnd: `0x${(handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())).toString(16)}` };
}

/** A loaded window must remain usable when the compositor never emits ready-to-show. */
export function showOwnedDesktopWindow(window, { currentWindow, isQuitting }) {
  if (isQuitting() || window.isDestroyed() || currentWindow() !== window) return false;
  // Preserve an explicit user minimize, and do not refocus a visible window.
  showWindow(window);
  return true;
}

/** A cancelled await can dispose its captured owner without touching another window. */
export async function runDesktopStartup({ createWindow, publish, clear, isQuitting, startMain, cancelMain, observe }) {
  const owned = createWindow();
  publish(owned);
  observe?.('status_created');
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    owned.dispose();
    clear(owned);
  };
  try {
    const ready = Promise.resolve(owned.ready).then(() => {
      if (!disposed && !isQuitting()) observe?.('status_ready');
    }).catch(error => {
      if (disposed || isQuitting()) return;
      cancelMain();
      throw error;
    });
    // The isolated status window and authenticated main startup have independent owners.
    const main = Promise.resolve().then(() => { if (!isQuitting()) return startMain(); });
    // A fast main window can replace the splash before the splash has painted.
    await Promise.race([main, ready.then(() => main)]);
    observe?.('main_ready');
    dispose();
  } catch (error) {
    if (isQuitting()) { dispose(); return; }
    // Keep the window owned until the caller reports failure and quits the app.
    throw error;
  }
}

export async function startOwnedGateway({ start, isQuitting }) {
  if (isQuitting()) return null;
  const owned = await start();
  if (isQuitting()) { await owned.stop(); return null; }
  return owned;
}

const handoffTimeoutMs = 12_000;
const frameGraceMs = 200;
const workbenchDom = `new Promise(resolve => {
  const finish = ready => {
    observer.disconnect();
    clearTimeout(deadline);
    resolve(ready);
  };
  const check = () => { if (document.querySelector('[data-kcoder-startup-ready="true"]')) finish(true); };
  const observer = new MutationObserver(check);
  const deadline = setTimeout(() => finish(false), ${handoffTimeoutMs});
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-kcoder-startup-ready'] });
  check();
})`;
const workbenchFrames = `new Promise(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
})`;

function showWindow(window) {
  if (!window.isDestroyed() && !window.isVisible() && !window.isMinimized()) window.show();
}

/** Keep the splash until the DOM is ready, then give the compositor a short opportunity to draw. */
export async function presentWorkbench(window, signal, observe) {
  const cancelled = () => window.isDestroyed() || signal?.aborted;
  if (cancelled()) return false;
  let timer, frameTimer, cancel;
  const deadline = new Promise(resolve => {
    cancel = () => resolve(false);
    timer = setTimeout(cancel, handoffTimeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
  });
  let domReady, frameReady;
  try {
    domReady = await Promise.race([window.webContents.executeJavaScript(workbenchDom), deadline]);
    if (cancelled()) return false;
    if (domReady) {
      observe?.('renderer_dom_ready');
      // The splash can occlude the page and suspend its frame callbacks. Use a
      // main-process deadline once the renderer has already published readiness.
      const frameDeadline = new Promise(resolve => {
        frameTimer = setTimeout(() => resolve(false), frameGraceMs);
      });
      frameReady = await Promise.race([
        window.webContents.executeJavaScript(workbenchFrames),
        frameDeadline,
        deadline,
      ]);
    }
  } catch (error) {
    if (cancelled()) return false;
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(frameTimer);
    signal?.removeEventListener('abort', cancel);
  }
  if (cancelled()) return false;
  const stage = !domReady ? 'renderer_readiness_timeout'
    : frameReady ? 'renderer_frame_ready' : 'renderer_frame_fallback';
  observe?.(stage);
  showWindow(window);
  return true;
}

/** Native startup status has no preload, application Cookie, IPC or network access. */
export function createStartupWindow({ window, WebContentsView, session, locale = 'en' }) {
  let url = '';
  const partition = `kcoder-startup-${randomUUID()}`;
  const isolated = session.fromPartition(partition);
  isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, reply) => reply({ cancel: details.url !== url }));
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, partition, backgroundThrottling: false },
  });
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  const owner = window.contentView;
  const resize = () => {
    const { width, height } = window.getContentBounds();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  resize();
  owner.addChildView(view);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    window.removeListener('resize', resize);
    window.removeListener('closed', dispose);
    if (!window.isDestroyed()) owner.removeChildView(view);
    if (!contents.isDestroyed()) contents.close();
    isolated.webRequest.onBeforeRequest(null);
  };
  window.on('resize', resize);
  window.once('closed', dispose);
  const ready = Promise.all([readFile(startupStylesheet, 'utf8'), readFile(startupLogo)])
    .then(async ([stylesheet, logo]) => {
      if (disposed || window.isDestroyed()) return;
      const html = startupDocument(locale, stylesheet, logo);
      url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      await contents.loadURL(url);
      // The parent must be shown before a compositor is expected to paint the child.
      if (!disposed) showWindow(window);
    });
  return { dispose, ready };
}
