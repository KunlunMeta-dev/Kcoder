import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createStartupWindow, ownedDesktopWindowObservation, presentWorkbench, showOwnedDesktopWindow, runDesktopStartup, startOwnedGateway } from './startup-window.mjs';

test('window diagnosis reads only the captured native handle and visibility without showing it', () => {
  let shows = 0;
  const window = { isDestroyed: () => false, isVisible: () => false, isMinimized: () => true,
    getNativeWindowHandle: () => Buffer.from('16014d2b00000000', 'hex'), show: () => { shows++; } };
  const owner = { currentWindow: () => window, isQuitting: () => false };
  assert.deepEqual(ownedDesktopWindowObservation(window, owner, 'load_complete'), {
    stage: 'load_complete', current: true, quitting: false, destroyed: false,
    visible: false, minimized: true, hwnd: '0x2b4d0116',
  });
  assert.equal(shows, 0);
  assert.deepEqual(ownedDesktopWindowObservation({ isDestroyed: () => true }, owner, 'load_complete'), {
    stage: 'load_complete', current: false, quitting: false, destroyed: true,
  });
});

test('a loaded main window is shown without a compositor event and never refocused twice', () => {
  let visible = false, shows = 0;
  const window = { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => false,
    show: () => { visible = true; shows++; } };
  const owner = { currentWindow: () => window, isQuitting: () => false };
  assert.equal(showOwnedDesktopWindow(window, owner), true);
  assert.equal(visible, true);
  assert.equal(showOwnedDesktopWindow(window, owner), true);
  assert.equal(shows, 1);
});

test('late window readiness cannot reopen a minimized, closed, replaced or quitting owner', () => {
  let current, quitting = false, destroyed = false, minimized = false, shows = 0;
  const window = { isDestroyed: () => destroyed, isVisible: () => false,
    isMinimized: () => minimized, show: () => { shows++; } };
  const owner = { currentWindow: () => current, isQuitting: () => quitting };
  current = window; minimized = true;
  assert.equal(showOwnedDesktopWindow(window, owner), true);
  minimized = false; destroyed = true;
  assert.equal(showOwnedDesktopWindow(window, owner), false);
  destroyed = false; current = {};
  assert.equal(showOwnedDesktopWindow(window, owner), false);
  current = window; quitting = true;
  assert.equal(showOwnedDesktopWindow(window, owner), false);
  assert.equal(shows, 0);
});

async function fixture({ loadFailure = false } = {}) {
  let options, contents, bounds, permission, check, requests, visible = false;
  const views = new Set();
  const isolated = { setPermissionRequestHandler: value => {permission=value;}, setPermissionCheckHandler: value => {check=value;}, webRequest: {onBeforeRequest: (filter, callback) => {requests=callback;}} };
  const window = Object.assign(new EventEmitter(), {
    isDestroyed() { return this.destroyed === true; }, isVisible: () => visible, isMinimized: () => false,
    show: () => { visible = true; }, getContentBounds: () => ({ width: 1280, height: 900 }),
    contentView: { addChildView: view => views.add(view), removeChildView: view => views.delete(view) },
  });
  class WebContentsView {
    constructor(value) {
      options = value;
      contents = this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(handler) { this.open = handler; },
        async loadURL(value) { this.url = value; if (loadFailure) throw Error('Owned startup document failed'); },
        async executeJavaScript() { assert.fail('Showing the startup window must not wait for a hidden renderer frame'); },
        close() { this.closed = true; },
        isDestroyed() { return this.closed === true; },
      });
    }
    setBounds(value) { bounds = value; }
  }
  const handle = createStartupWindow({ window, WebContentsView, session: { fromPartition: name => {
    assert.ok(!name.startsWith('persist:')); return isolated;
  } }, locale: 'zh-CN' });
  return { window, options, handle, contents, bounds, views, permission, check, requests };
}

test('startup status is a visible isolated document with no preload or runtime permissions', async () => {
  const f=await fixture();
  await f.handle.ready;
  assert.equal(f.views.size,1);assert.equal(f.window.isVisible(),true);assert.equal(f.options.webPreferences.sandbox,true);
  assert.equal(f.options.webPreferences.contextIsolation,true);assert.equal(f.options.webPreferences.nodeIntegration,false);
  assert.equal(f.options.webPreferences.preload,undefined);
  assert.deepEqual(f.bounds, { x: 0, y: 0, width: 1280, height: 900 });
  const html=decodeURIComponent(f.contents.url.split(',').slice(1).join(','));
  assert.match(html,/default-src 'none'/);assert.match(html,/kcoder-desktop-startup/);
  assert.match(html, /img-src data:/);
  const logoPath = 'renderer/src/assets/kunlunmeta-logo.png';
  const logo = await readFile(new URL('../' + logoPath, import.meta.url));
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(metadata.build.files.includes(logoPath));
  assert.ok(html.includes('src="data:image/png;base64,' + logo.toString('base64') + '"'));
  assert.match(html, /<img [^>]*alt="KunlunMeta"[^>]*>/);
  assert.match(html,/<h1[^>]*>正在整理你的工作台<\/h1>/);
  assert.match(html,/<span>Studio<\/span>/);
  assert.match(html,/<p class="kcoder-startup-description">我们在准备文件、会话和本机工作环境。马上就可以开始。<\/p>/);
  assert.equal((html.match(/class="kcoder-startup-card-slot /g) ?? []).length, 3);
  assert.equal((html.match(/class="kcoder-startup-step"/g) ?? []).length, 3);
  assert.match(html,/role="progressbar"/);
  assert.match(html,/background-clip:\s*text/);
  assert.match(html,/animation:\s*kcoder-startup-text-flow\s+9s\s+ease-in-out\s+-3s\s+infinite/);
  assert.doesNotMatch(html,/请稍候|仍在启动|重新加载页面/);
  assert.doesNotMatch(html,/<script|<iframe|http:\/\/|https:\/\//);
  let allowed;f.permission(null,'filesystem',value=>{allowed=value;});assert.equal(allowed,false);assert.equal(f.check(),false);
  for(const url of ['http://127.0.0.1:1234/api/rpc','https://example.invalid/','file:///private']){
    f.requests({url},value=>{allowed=value.cancel;});assert.equal(allowed,true);
  }
  assert.deepEqual(f.contents.open({url:'https://example.invalid'}),{action:'deny'});
  let prevented=false;f.contents.emit('will-navigate',{preventDefault(){prevented=true;}});assert.equal(prevented,true);
  f.handle.dispose();assert.equal(f.views.size,0);assert.equal(f.window.isDestroyed(),false);
});

test('the startup view closes with its window and handoff keeps the window alive', async () => {
  const user=await fixture();user.window.destroyed=true;user.window.emit('closed');
  await user.handle.ready;assert.equal(user.contents.closed,true);
  const handoff=await fixture();await handoff.handle.ready;handoff.handle.dispose();handoff.handle.dispose();
  assert.equal(handoff.views.size,0);assert.equal(handoff.contents.closed,true);assert.equal(handoff.window.isVisible(),true);
});

test('a failed startup document remains owned until the parent reports failure and disposes it', async () => {
  const f=await fixture({loadFailure:true});
  await assert.rejects(f.handle.ready,/Owned startup document failed/);
  assert.equal(f.window.isDestroyed(),false);assert.equal(f.contents.isDestroyed(),false);
  f.handle.dispose();assert.equal(f.contents.isDestroyed(),true);assert.equal(f.window.isDestroyed(),false);
});

const deferred = () => { let resolve, reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject}; };
function sequence(ready, main) {
  let current, quitting=false, starts=0, disposes=0, cancellations=0;
  const owned={ready,dispose(){disposes++;}};
  const result=runDesktopStartup({createWindow:()=>owned,publish:value=>{current=value;},clear:value=>{if(current===value)current=null;},isQuitting:()=>quitting,startMain:()=>{starts++;return main;},cancelMain:()=>{cancellations++;}});
  return {result,owned,get current(){return current;},get starts(){return starts;},get disposes(){return disposes;},get cancellations(){return cancellations;},cancel(){quitting=true;owned.dispose();current=null;},replace(value){current=value;}};
}

test('a visible main window replaces a pending splash and its late cancellation stays local', async () => {
  const ready=deferred(), main=deferred();
  const s=sequence(ready.promise,main.promise);
  await Promise.resolve();
  assert.equal(s.starts,1);
  main.resolve();
  await s.result;
  assert.equal(s.current,null);
  assert.equal(s.disposes,1);
  ready.reject(Error('splash navigation cancelled'));
  await Promise.resolve();
  assert.equal(s.cancellations,0);
});

test('the visible window keeps its splash until the workbench has painted underneath', async () => {
  const painted = deferred(), loaded = deferred(), measuring = deferred();
  const native = {
    isDestroyed: () => false, isVisible: () => true, show: () => assert.fail('visible window shown again'),
    webContents: { executeJavaScript(script) {
      if (script.includes('data-kcoder-startup-ready')) return Promise.resolve(true);
      assert.match(script, /requestAnimationFrame.*requestAnimationFrame/);
      measuring.resolve();
      return painted.promise;
    } },
  };
  const s = sequence(Promise.resolve(), loaded.promise.then(() => presentWorkbench(native)));
  loaded.resolve();
  await measuring.promise;
  assert.equal(s.current, s.owned);
  painted.resolve();
  await s.result;
  assert.equal(s.disposes, 1);
});

test('startup cancellation prevents a late window show after renderer readiness', async () => {
  const painted = deferred();
  const native = {
    isDestroyed: () => false, isVisible: () => false, show: () => assert.fail('cancelled window shown'),
    webContents: { executeJavaScript: () => painted.promise },
  };
  const abort = new AbortController();
  const result = presentWorkbench(native, abort.signal);
  abort.abort();
  assert.equal(await result, false);
  painted.resolve();
});

test('the original deadline still hands off when the renderer does not publish DOM readiness', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frame = deferred();
  const stages = [];
  let shows = 0;
  const window = {
    isDestroyed: () => false, isVisible: () => false, isMinimized: () => false,
    show: () => { shows++; }, webContents: { executeJavaScript: () => frame.promise },
  };
  const result = presentWorkbench(window, undefined, stage => stages.push(stage));
  t.mock.timers.tick(12_000);
  assert.equal(await result, true);
  assert.deepEqual(stages, ['renderer_readiness_timeout']);
  assert.equal(shows, 1);
  frame.resolve(true);
});

test('published DOM readiness survives a compositor that cannot deliver a frame', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = deferred(), frameRequested = deferred();
  const stages = [];
  let shows = 0;
  const window = {
    isDestroyed: () => false, isVisible: () => false, isMinimized: () => false,
    show: () => { shows++; },
    webContents: { executeJavaScript(script) {
      if (script.includes('data-kcoder-startup-ready')) return Promise.resolve(true);
      frameRequested.resolve();
      return stalled.promise;
    } },
  };
  const result = presentWorkbench(window, undefined, stage => stages.push(stage));
  await frameRequested.promise;
  assert.deepEqual(stages, ['renderer_dom_ready']);
  t.mock.timers.tick(199);
  assert.equal(shows, 0);
  t.mock.timers.tick(1);
  assert.equal(await result, true);
  assert.deepEqual(stages, ['renderer_dom_ready', 'renderer_frame_fallback']);
  assert.equal(shows, 1);
  stalled.resolve(true);
});

test('cancelling after DOM readiness still prevents the window from being shown', async () => {
  const stalled = deferred(), frameRequested = deferred();
  const abort = new AbortController();
  const stages = [];
  const window = {
    isDestroyed: () => false, isVisible: () => false, isMinimized: () => false,
    show: () => assert.fail('cancelled window shown'),
    webContents: { executeJavaScript(script) {
      if (script.includes('data-kcoder-startup-ready')) return Promise.resolve(true);
      frameRequested.resolve();
      return stalled.promise;
    } },
  };
  const result = presentWorkbench(window, abort.signal, stage => stages.push(stage));
  await frameRequested.promise;
  abort.abort();
  assert.equal(await result, false);
  assert.deepEqual(stages, ['renderer_dom_ready']);
  stalled.resolve(true);
});

test('failure of the isolated document cancels the in-flight main startup and retains the original error', async () => {
  const ready=deferred(), pending=deferred(), finished=deferred();
  const abort=new AbortController();
  const owned={ready:ready.promise,dispose(){assert.fail('caller still owns the failure window');}};
  let published=null, started=0, stopped=0, cancellationCalls=0;
  const result=runDesktopStartup({
    createWindow:()=>owned, publish:value=>{published=value;}, clear:()=>{published=null;}, isQuitting:()=>false,
    cancelMain:()=>{cancellationCalls++;abort.abort();},
    startMain:async()=>{
      const gateway=await startOwnedGateway({start:()=>{started++;return pending.promise;},isQuitting:()=>abort.signal.aborted});
      finished.resolve(gateway);
    },
  });
  await Promise.resolve();
  assert.equal(started,1);
  ready.reject(Error('owned document failure'));
  await assert.rejects(result,/owned document failure/);
  assert.equal(cancellationCalls,1);
  assert.equal(published,owned);
  pending.resolve({stop:async()=>{stopped++;}});
  assert.equal(await finished.promise,null);
  assert.equal(stopped,1);
});

test('closing during document readiness cannot dereference a cleared global or start the main UI', async () => {
  const ready=deferred();const s=sequence(ready.promise,Promise.resolve());s.cancel();ready.resolve();await s.result;
  assert.equal(s.current,null);assert.equal(s.starts,0);
});

test('closing during main startup disposes the captured window and preserves a replacement owner', async () => {
  const main=deferred();const s=sequence(Promise.resolve(),main.promise);await Promise.resolve();assert.equal(s.starts,1);
  s.cancel();const peer={peer:true};s.replace(peer);main.resolve();await s.result;assert.equal(s.current,peer);
});

test('a cancelled main await does not display a startup error while an uncancelled error retains its owner', async () => {
  const pending=deferred();const cancelled=sequence(Promise.resolve(),pending.promise);await Promise.resolve();cancelled.cancel();pending.reject(Error('cancelled'));await cancelled.result;
  const failed=sequence(Promise.resolve(),Promise.reject(Error('original failure')));await assert.rejects(failed.result,/original failure/);assert.equal(failed.current,failed.owned);assert.equal(failed.disposes,0);
});

test('cancellation before spawn creates no Gateway and cancellation during spawn stops only its returned instance', async () => {
  let quitting=true,spawns=0,stops=0;
  const start=()=>{spawns++;return Promise.resolve({stop:async()=>{stops++;}});};
  assert.equal(await startOwnedGateway({start,isQuitting:()=>quitting}),null);assert.equal(spawns,0);
  const pending=deferred();quitting=false;const result=startOwnedGateway({start:()=>pending.promise,isQuitting:()=>quitting});quitting=true;pending.resolve({stop:async()=>{stops++;}});
  assert.equal(await result,null);assert.equal(stops,1);
});
