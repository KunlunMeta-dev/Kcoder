// Owned Windows actor. The enclosing controller creates and retires the
// ordinary SID, private window station, profile and kill-on-close Job.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { HeaderWebSocket } from './header-websocket.mjs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function verifyFile(path, hash) {
  assert.match(hash, /^[0-9a-f]{64}$/);
  const info = await lstat(path);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size > 0);
  const digester = createHash('sha256');
  for await (const bytes of createReadStream(path)) digester.update(bytes);
  assert.equal(digester.digest('hex'), hash);
}

function bounded(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })])
    .finally(() => clearTimeout(timer));
}

async function poll(check, deadline, phase) {
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error(phase + ' timed out');
}

async function listen(server) {
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server) {
  if (!server.listening) return;
  const drained = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await drained;
}

// The controlled provider never reads a session belonging to another actor.
// Only synthetic prompt matches can receive a response. No request is saved.
function fixtureProvider(report, cases) {
  return createServer(async (req, res) => {
    res.on('error', () => res.destroy());
    if (req.method !== 'POST') return res.writeHead(req.method === 'HEAD' ? 204 : 404).end();
    report.posts++;
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        raw += part;
        if (raw.length > 1024 * 1024) throw Error('Oversized synthetic request');
      }
      const payload = JSON.parse(raw);
      const item = cases[report.posts - 1];
      if (report.modelAt) report.modelAt.push(Date.now());
      const user = payload.messages?.findLast(message => message.role === 'user');
      assert.ok(item && JSON.stringify(user?.content ?? '').includes(item.prompt));
      assert.equal(payload.model, 'owned');
      const base = { id: 'owned-' + report.posts, object: 'chat.completion.chunk',
        created: Math.floor(Date.now()/1000), model: payload.model };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      if (item.hold || item.untilQuit) {
        const delta = { role: 'assistant', content: item.partial };
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
        if (item.untilQuit) {
          res.once('close', () => { report.checks.originalStreamEnded = true; });
          return;
        }
        assert.equal(await bounded(item.hold, 40000), true);
        assert.ok(!res.destroyed);
      }
      for (const chunk of [{ delta: { role: 'assistant', content: item.reply }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' }]) {
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, ...chunk }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch {
      report.unexpectedRequests++;
      if (res.headersSent) res.destroy();
      else res.writeHead(400).end();
    }
  });
}

// Leave the observer while the original window still owns an active turn.
// Require visible incremental delivery before unblocking the synthetic model.
export async function observeSharedWindowTurn(primary, item, turn, report) {
  report.phase = 'shared-turn-attach';
  const observer = await primary.openAdditional();
  let released = false;
  try {
    await observer.wait('desktop-sidebar');
    await observer.wait(item.row);
    await observer.click(item.row);
    await observer.wait('message-assistant', item.reply);
    assert.equal('runtime-local-task-row-' + await observer.taskId(), item.row);
    assert.equal(await observer.taskId(), await primary.taskId());
    report.phase = 'shared-turn-submit';
    await primary.fill(turn.prompt);
    await primary.click('send-message-button');
    report.phase = 'shared-turn-stream';
    await primary.wait('message-assistant', turn.partial);
    await observer.wait('message-assistant', turn.partial);
    assert.equal(await observer.visibleCount('message-user', turn.prompt), 1);
    assert.equal(await observer.visibleCount('message-assistant', turn.reply), 0);
    report.checks.sharedStreamVisible = true;
    if (turn.navigate) {
      report.phase = 'shared-turn-switch-observer';
      await observer.click('new-chat-button');
      await observer.wait('chat-message-input');
      await poll(async () => !await observer.taskId() &&
        !await observer.visibleCount('message-assistant', turn.partial), Date.now() + 10000, 'new task');
      report.checks.observerLeftBeforeCompletion = true;
      turn.release(true);
      released = true;
      await primary.wait('message-assistant', turn.partial + turn.reply);
      assert.equal(await observer.visibleCount('message-assistant', turn.reply), 0);
      report.checks.ownerCompletedAfterObserverLeft = true;
    } else {
      report.phase = 'shared-turn-close-observer';
      await observer.closeAdditional(turn.confirm);
    }
  } finally {
    if (!released) turn.release(true);
    observer.close();
  }
  report.phase = 'shared-turn-owner-completes';
  if (!turn.navigate) await primary.wait('message-assistant', turn.partial + turn.reply);
  assert.equal(await primary.visibleCount('message-user', turn.prompt), 1);
  assert.equal('runtime-local-task-row-' + await primary.taskId(), item.row);
  if (!turn.navigate) report.checks.ownerCompletedAfterObserverClosed = true;
}

async function desktopEndpoint(path, owner, deadline) {
  return poll(async () => {
    assert.equal(owner.exitCode, null, 'desktop exited during startup');
    const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info) return;
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size < 512);
    const [port, suffix] = (await readFile(path, 'utf8')).trim().split(/\r?\n/);
    if (!/^\d{1,5}$/.test(port) || !/^\/devtools\/browser\/[a-z0-9-]+$/.test(suffix)) return;
    const origin = '127.0.0.1:' + port;
    const meta = await fetch('http://' + origin + '/json/version', {
      redirect: 'error', signal: AbortSignal.timeout(1000),
    }).then(r => r.json()).catch(() => null);
    const endpoint = 'ws://' + origin + suffix;
    if (meta?.webSocketDebuggerUrl === endpoint) return endpoint;
  }, deadline, 'owned desktop endpoint');
}

async function attachWorkbench(endpoint, entry, deadline, timeline, additional) {
  const { attachCommittedLoopbackClient } = createRequire(import.meta.url)('./windows-cdp-document.cjs');
  const { host } = new URL(endpoint);
  return poll(async () => {
    const pages = await fetch('http://' + host + '/json/list', {
      signal: AbortSignal.timeout(2000), redirect: 'error',
    }).then(res => res.json()).catch(() => []);
    for (const target of pages) {
      if (target.type !== 'page' || !/^http:\/\/127\.0\.0\.1:\d+\//.test(target.url) ||
        !target.webSocketDebuggerUrl?.startsWith('ws://' + host + '/devtools/page/')) continue;
      if (!target.id || (additional && (target.id === additional.primary ||
          new URL(target.url).origin !== additional.origin))) continue;
      const client = await attachCommittedLoopbackClient(target.webSocketDebuggerUrl, {
        WebSocketType:HeaderWebSocket, onEvent:timeline?.onEvent,
      });
      if (!client) continue;
      const evaluate = async (fn, ...args) => {
        const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
        const result = await client.request('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 6000);
        assert.ok(!result.exceptionDetails, 'workbench evaluation failed');
        return result.result.value;
      };
      const ready = await evaluate((source, primary) => Boolean(window.kcoderDesktopMenu &&
        typeof window.kcoderDesktopHost?.windowAction === 'function' &&
        (typeof window.kcoderDesktopHost.takeFileOpenRequests === 'function') === primary &&
        [...document.scripts].some(node => node.getAttribute('src') === source)), entry, !additional).catch(() => false);
      if (!ready) { client.close(); continue; }
      if (timeline) await client.request('Network.enable');
      const visibleCount = (testId, text) => evaluate((id, expected) =>
        [...document.querySelectorAll('[data-testid="' + CSS.escape(id) + '"]')].filter(node =>
          node.getClientRects().length && (!expected || node.innerText.includes(expected))).length, testId, text);
      const wait = (id, text) => poll(async () => (await visibleCount(id,text)) === 1, Date.now()+20000, id);
      const click = async (id, button = 'left') => {
        const point = await poll(() => evaluate(testId => {
          const node = [...document.querySelectorAll('[data-testid="' + CSS.escape(testId) + '"]')]
            .find(element => element.getClientRects().length && !element.disabled);
          if (!node) return;
          node.scrollIntoView({block:'nearest'});
          const rect = node.getBoundingClientRect();
          const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
          if (node.contains(document.elementFromPoint(x,y))) return {x,y};
        }, id), Date.now()+15000, id);
        for (const type of ['mousePressed','mouseReleased']) {
          await client.request('Input.dispatchMouseEvent', {type,...point,button,clickCount:1});
        }
      };
      return {
        evaluate, visibleCount, wait, click, close: () => client.close(),
        async openAdditional() {
          assert.ok(!additional);
          await evaluate(async () => {
            const menu = window.kcoderDesktopMenu;
            const file = (await menu.list()).find(entry => entry.id === 'file');
            const item = file?.entries.find(entry => entry.id === 'newWindow' && entry.enabled && entry.visible);
            if (!item) throw new Error('missing new window item');
            await menu.invoke(file.index, item.position);
          });
          return attachWorkbench(endpoint, entry, Date.now() + 25000, undefined, {
            primary: target.id, origin: new URL(target.url).origin,
          });
        },
        async closeAdditional(confirm) {
          assert.ok(additional);
          // The window may close before the IPC promise returns. Confirm the
          // actual disappearance of this page and the original page's survival.
          await evaluate(() => { void window.kcoderDesktopHost.windowAction('close'); }).catch(() => {});
          confirm?.();
          await poll(async () => {
            const targets = await fetch('http://' + host + '/json/list', {
              signal: AbortSignal.timeout(2000), redirect: 'error',
            }).then(res => res.json()).catch(() => []);
            return targets.some(row => row.id === additional.primary) && !targets.some(row => row.id === target.id);
          }, Date.now() + 10000, 'owned additional window closed');
        },
        activity: () => timeline?.activity(),
        recoveredFirst: since => timeline?.recoveredFirst(since),
        attachmentWire: () => timeline?.calls.filter(row => row.method.startsWith('attachment/')) ?? [],
        async screenshot(file) {
          const { data } = await client.request('Page.captureScreenshot', {format:'png', captureBeyondViewport:false});
          await writeFile(file, Buffer.from(data,'base64'), {flag:'wx'});
        },
        taskId: () => evaluate(() => new URL(location.href).searchParams.get('taskId')),
        async pasteShortcut() {
          const key = { key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 };
          await client.request('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown', commands: ['Paste'] });
          await client.request('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
        },
        async fill(text) {
          await click('chat-message-input');
          await client.request('Input.insertText',{text});
          await wait('chat-message-input',text);
        },
        async rename(row, title) {
          const id = row.slice('runtime-local-task-row-'.length);
          await click(row, 'right');
          await click('runtime-local-task-menu-rename-' + id);
          const input = 'rename-runtime-local-task-input-' + id;
          await wait(input);
          assert.equal(await evaluate(testId => {
            const element = document.querySelector('[data-testid="' + CSS.escape(testId) + '"]');
            if (!(element instanceof HTMLInputElement)) return false;
            element.focus();
            element.select();
            return true;
          }, input), true);
          const [prefix, suffix] = title.split(' ');
          await client.request('Input.insertText', {text: prefix});
          for (const type of ['keyDown', 'keyUp']) {
            await client.request('Input.dispatchKeyEvent', {
              type, code:'Space', key:' ', windowsVirtualKeyCode:32, ...(type === 'keyDown' ? {text:' '} : {}),
            });
          }
          await client.request('Input.insertText', {text: suffix});
          assert.equal(await evaluate((testId, expected) =>
            document.querySelector('[data-testid="' + CSS.escape(testId) + '"]')?.value === expected,
          input, title), true);
          await click('confirm-rename-runtime-local-task-' + id);
          await wait(row, title);
        },
        async quit() {
          await evaluate(async () => {
            const menu = window.kcoderDesktopMenu;
            const file = (await menu.list()).find(entry => entry.id === 'file');
            const quit = file?.entries.find(entry => entry.id === 'quit' && entry.enabled && entry.visible);
            if (!quit) throw new Error('missing quit item');
            return menu.invoke(file.index, quit.position);
          });
        },
      };
    }
  }, deadline, 'owned workbench');
}

// Observe only named RPC durations inside a synthetic run. Never retain
// arbitrary frames, URLs, headers, thread IDs or request parameters.
export function timingProbe(start, extendedHistory = false, recoveryCases) {
  const detailLimit = extendedHistory === true ? 1200 : 300;
  const methods = new Set(['initialize','thread/list','thread/start','turn/start','thread/resume','thread/read','device/execute',
    'thread/workspace/lookup','thread/standalone/list','thread/metadata/update','thread/goal/status/readMany',
    'gateway/thread/exclusions',
    'attachment/upload/start','attachment/upload/finish','attachment/upload/cancel']);
  if (recoveryCases) methods.add('thread/read/indexed');
  const pending = new Map();
  const calls = [];
  const sockets = new Map();
  const hosts = new Map(), workspaces = new Map(), owners = new Map();
  function ordinal(index, value) {
    if (typeof value !== 'string' || !value || value.length > 4096) return undefined;
    if (!index.has(value) && index.size < 128) index.set(value, index.size + 1);
    return index.get(value);
  }
  const reads = new Set([...methods, 'thread/expert', 'thread/goal/get', 'thread/goal/status/readMany',
    'thread/config/read', 'thread/metadata/read', 'thread/turns/list', 'gateway/thread/attach',
    'gateway/thread/detach', 'runtime.workspaces.list', 'runtime.worktrees.list', 'model/list', 'models/list',
    'skills/list', 'plugins/list', 'plugin/list', 'settings/execution-defaults/read', 'runtime.models.list', 'session/modes',
    'settings/tools/selection/read', 'settings/read', 'settings/context/read', 'config/read',
    'migration/history/continuation/source',
    'integrations/assistant/list', 'agentDefinitions/scope/read', 'integrations/models/settings/read',
    'work/list', 'cron/list', 'workflow/list', 'mcpServerStatus/list', 'skills/config/read']);
  const deviceKeys = new Set(['home_dir', 'mkdir_p', 'ls_skills', 'git_is_worktree', 'workspace_tree',
    'git_branch', 'git_status_porcelain']);
  const openChannels = () => {
    const groups = new Map();
    for (const names of sockets.values()) {
      const signature = [...names].sort().join(',');
      groups.set(signature, (groups.get(signature) ?? 0) + 1);
    }
    return [...groups].map(([methods, count]) => ({ methods, count }));
  };
  let initialized = 0, inventories = 0, lookups = 0, resumes = 0, overflow = false;
  // Keep aggregate counts past the bounded detail window without retaining
  // addresses in the receipt. A renderer socket is not an app-server process.
  const activity = () => ({ initialized, inventories, lookups, resumes,
    observedOpenSockets: sockets.size, overflow });
  // An immediate cached frame cannot establish that the original task
  // resumed successfully after its inactive host left the process table.
  const recoveredFirst = since => {
    const resume = calls.find(row => row.startMs >= since && row.method === 'thread/resume' &&
      row.caseNumber === 1 && row.channel && row.failed === false);
    return Boolean(resume && calls.some(row => row.startMs >= resume.endMs &&
      row.channel === resume.channel && row.caseNumber === 1 && row.readMessages && row.failed === false));
  };
  return {calls, activity, openChannels, recoveredFirst, onEvent({method,params}) {
    if (method === 'Network.webSocketClosed') {
      sockets.delete(params?.requestId);
      owners.delete(params?.requestId);
      return;
    }
    const sent = method === 'Network.webSocketFrameSent';
    if ((!sent && method !== 'Network.webSocketFrameReceived') ||
      params?.response?.opcode !== 1 || typeof params.response.payloadData !== 'string' ||
      params.response.payloadData.length > 512 * 1024) return;
    let message;
    try { message = JSON.parse(params.response.payloadData); } catch { return; }
    if (message?.id == null || typeof params.requestId !== 'string' || params.requestId.length > 128) return;
    const key = JSON.stringify([params.requestId, message.id]);
    if (sent) {
      if (message.method === 'initialize') {
        initialized++;
        if (sockets.size < 256) sockets.set(params.requestId, new Set());
        else overflow = true;
      }
      const name = reads.has(message.method) ? message.method : 'other';
      const command = message.params?.command_key ?? message.params?.command;
      const device = name === 'device/execute' && deviceKeys.has(command);
      sockets.get(params.requestId)?.add(device ? name + '/' + command : name);
      if (message.method === 'thread/list') inventories++;
      if (message.method === 'thread/workspace/lookup') lookups++;
      if (message.method === 'thread/resume') resumes++;
      if (methods.has(message.method) && calls.length < detailLimit) {
        const row = {method:message.method, startMs:Date.now()-start};
        if (recoveryCases) {
          Object.assign(row, owners.get(params.requestId));
          if (['thread/resume','thread/read','thread/read/indexed'].includes(row.method) && typeof message.params?.threadId === 'string')
            row.caseNumber = recoveryCases.findIndex(item =>
              item.row === 'runtime-local-task-row-kcoder:local:' + message.params.threadId) + 1;
        }
        if (device) row.command = command;
        if (row.method === 'thread/list') row.exact = typeof message.params?.threadId === 'string';
        if (row.method === 'gateway/thread/exclusions') {
          row.candidates = message.params?.workspacePaths?.length;
          row.requestBytes = Buffer.byteLength(params.response.payloadData);
        }
        pending.set(key, row);
        calls.push(row);
      }
    } else if (pending.has(key) && !message.method) {
      const row = pending.get(key);
      pending.delete(key);
      row.endMs = Date.now()-start;
      row.failed = Boolean(message.error);
      if (recoveryCases && (row.method === 'thread/read/indexed' || row.method === 'thread/read'))
        row.readMessages = Array.isArray(message.result?.messages) && message.result.messages.length >= 2;
      if (recoveryCases && row.method === 'initialize' && !row.failed && sockets.has(params.requestId)) {
        // Gateway reuses the original Native initialize result for a broker.
        // Keep only local ordinals, independently of the process snapshots.
        const workspace = ordinal(workspaces, message.result?.cwd);
        const host = ordinal(hosts, message.result?.sessionId);
        if (workspace && host) {
          const owner = { workspace, host, channel:calls.indexOf(row) + 1 };
          owners.set(params.requestId, owner);
          Object.assign(row, owner);
        }
      }
      if (row.method === 'thread/list') {
        row.replyBytes = Buffer.byteLength(params.response.payloadData);
        if (Array.isArray(message.result?.threads)) row.rows = message.result.threads.length;
      }
      if (row.method === 'gateway/thread/exclusions') {
        row.replyBytes = Buffer.byteLength(params.response.payloadData);
        if (Array.isArray(message.result?.excluded)) row.excluded = message.result.excluded.length;
      }
    }
  }};
}

async function withStudio(options, body) {
  const { app, desktop, env, proxyPort, report, entry } = options;
  const observer = options.timings ? (await import('./group-rpc-observation.mjs')).createNativeHostPreparationObserver() : null;
  const nativeObserver = options.timings ? (await import('./group-rpc-observation.mjs')).createNativeHostPreparationObserver() : null;
  const start = Date.now();
  const timeline = options.measure ? timingProbe(start, options.extendedHistory, options.recoveryCases) : undefined;
  const receipt = { launches: report.desktop.length + 1 };
  report.desktop.push(receipt);
  const child = spawn(join(app, 'kcoder-studio.exe'), [
    '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--disable-quic',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:' + proxyPort, '--proxy-bypass-list=127.0.0.1',
  ], { cwd: app, env, windowsHide: !options.privateDialogs, stdio: ['ignore','pipe','pipe'] });
  const exit = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: -1 }));
  });
  let output = '', page, stderr = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      if (stream === child.stdout) observer?.push(chunk);
      if (stream === child.stderr && nativeObserver) {
        nativeObserver.push(chunk);
        stderr = (stderr + chunk).slice(-48000);
      }
      output = (output + chunk).slice(-12000);
    });
  }
  try {
    receipt.pid = child.pid;
    report.phase = 'owned-desktop-attach';
    const endpoint = await desktopEndpoint(join(desktop, 'DevToolsActivePort'), child, start + 42000);
    report.phase = 'owned-workbench';
    page = await attachWorkbench(endpoint, entry, start + 63000, timeline);
    await page.wait('desktop-sidebar');
    receipt.readyMs = Date.now() - start;
    await body(page, receipt, start);
    receipt.scenarioPassed = true;
  } catch (error) {
    receipt.phases = [...output.matchAll(/"phase":"([a-z0-9_]{1,60})"/g)].map(match => match[1]).slice(-24);
    if (page) {
      receipt.surfaces = await page.evaluate(() => ({
        rows:document.querySelectorAll('[data-testid^="runtime-local-task-row-"]').length,
        composer:!!document.querySelector('[data-testid="chat-message-input"]'),
        errors:document.querySelectorAll('[role="alert"]').length,
        dialogs:document.querySelectorAll('[role="dialog"]').length,
      })).catch(() => null);
    }
    throw error;
  } finally {
    if (timeline) receipt.openChannels = timeline.openChannels();
    if (page) {
      await bounded(page.quit().catch(() => null), 6500);
      page.close();
    }
    const closed = await bounded(exit, 28000);
    receipt.exitCode = closed?.code ?? null;
    if (timeline) receipt.calls = timeline.calls;
    if (observer) {
      const native = nativeObserver.snapshot();
      receipt.native = {
        startup:native.startup, preparation:native.preparation, providerClients:native.providerClients,
        captures:native.captures, rpc:native.gatewayRpc,
      };
      receipt.startup = observer.snapshot().desktopStartup.map(item => ({
        stage:item.stage, ms:item.at - start,
      }));
      const { gatewayStartupRecords } = createRequire(import.meta.url)('./windows-gateway-startup-records.cjs');
      receipt.gatewayMs = Object.fromEntries(gatewayStartupRecords(stderr)
        .filter(item => item.status === 'completed').map(item => [item.phase,item.elapsedMs]));
    }
    if (!closed && child.pid && child.exitCode === null) {
      receipt.forcedStop = true;
      child.kill();
      await bounded(exit, 6000);
    }
    if (receipt.scenarioPassed) assert.equal(receipt.exitCode, 0, 'normal desktop exit required');
  }
}

export function standaloneHistoryCases(manifest) {
  const cases = ['第一份中文报告', '另一个会话混合 Alpha', 'LONG TITLE FOR COLD PROFILE CHECK WITH SEVERAL WORDS'].map(
    (prompt, index) => ({ prompt, reply:'OWNED_COLD_RESULT_' + index }));
  if (manifest.idleRecovery === true) assert.ok(manifest.observeIdle === true && manifest.shortIdle === true &&
    manifest.measureFollowUp === true && manifest.multipleDirectories === true && !manifest.extendedHistory);
  const count = manifest.idleRecovery === true ? 9 :
    manifest.extendedHistory === true ? 24 : manifest.multipleDirectories === true ? 8 : 3;
  for (let i = cases.length; i < count; i++) {
    const identifier = count === 24 ? 'E' + String(i).padStart(2, '0') : String(i);
    cases.push({ prompt:'多项目独立资料 ' + identifier, reply:'OWNED_COLD_RESULT_' + identifier });
  }
  return cases;
}

// The helper outputs only this Job's verified Native image identities. Do not
// persist PIDs or process creation timestamps in the desktop measurement.
export function nativeImageSampler(count) {
  const instances = new Map();
  return () => {
    const lines = count(['identities']).trim().split(/\r?\n/);
    const total = lines.pop();
    assert.match(total, /^\d{1,3}$/);
    assert.ok(lines.length <= 128 && Number(total) === lines.length && new Set(lines).size === lines.length);
    const images = lines.map(identity => {
      assert.ok(/^[1-9]\d{0,9}:\d{16,20}$/.test(identity));
      if (!instances.has(identity)) {
        assert.ok(instances.size < 512);
        instances.set(identity, instances.size + 1);
      }
      return instances.get(identity);
    });
    return { nativeImages: images.length, images: images.sort((a,b) => a - b) };
  };
}

async function privateDesktopHelper(root, name, digest) {
  const owner = /^D:\\kcoder-installer-([0-9a-f-]{36})\\fixture$/i.exec(root)?.[1];
  assert.ok(owner);
  const authority = JSON.parse(await readFile(join(dirname(root), 'authority', 'actor.json'), 'utf8'));
  assert.equal(authority.root.toLowerCase(), dirname(root).toLowerCase());
  assert.equal(authority.username, 'kc_e2e_' + owner.slice(0, 8));
  assert.match(authority.sid, /^S-1-5-21-(?:[0-9]+-){3}[0-9]+$/);
  const helper = join(root, name);
  await verifyFile(helper, digest);
  const args = ['KCoderE2E_' + owner.replaceAll('-', ''), authority.sid];
  return extra => execFileSync(helper, [...args, ...extra], { cwd:root, windowsHide:true, timeout:9500,
    encoding:'utf8', stdio:['ignore','pipe','ignore'] });
}

async function observerConfirmation(root, manifest, report) {
  const run = await privateDesktopHelper(root, 'windows-owned-observer-close.exe', manifest.observerClose);
  run([]);
  return pid => {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    const birth = run([String(pid)]).trim();
    assert.match(birth, /^\d{16,20}$/);
    return () => {
      assert.equal(report.confirmation, undefined);
      report.confirmation = 'requested';
      try {
        run([String(pid),birth]);
        report.confirmation = 'sent';
      } catch (error) {
        report.confirmationExit = Number.isSafeInteger(error.status) ? error.status : null;
        const counts = String(error.stdout ?? '').trim();
        if (error.status === 6 && /^\d{1,4}( \d{1,4}){8}$/.test(counts))
          report.confirmationMatches = counts.split(' ').map(Number);
        throw error;
      }
    };
  };
}

export async function runWindowsStandaloneDesktop(root) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.KCODER_E2E_ORDINARY_ROOT, root);
  assert.equal(await realpath(root), root);
  assert.match(root, /^D:\\kcoder-installer-[a-f0-9-]{36}\\fixture$/i);
  const app = join(root, 'app'), resources = join(app, 'resources');
  const owned = JSON.parse(await readFile(join(root, 'actor-identity.json'), 'utf8'));
  assert.ok(owned.ordinary && !owned.elevated && !owned.isAdmin && owned.realOsProfile &&
    owned.profileEnvironmentMatches && owned.sessionId === 0);
  const manifest = JSON.parse(await readFile(join(root, 'case.json'), 'utf8'));
  const cases = standaloneHistoryCases(manifest);
  const images = manifest.imageClipboard === true;
  const windows = manifest.multipleWindows === true;
  if (windows) assert.ok(!images && !manifest.groupColdRestart && !manifest.measureFollowUp &&
    !manifest.matchingTitles && cases.length === 3);
  let shared;
  if (manifest.sharedWindowTurn === true) {
    assert.ok(windows);
    const { promise:hold, resolve:release } = Promise.withResolvers();
    shared = { prompt:'双窗口继续当前会话', partial:'OWNED_PARTIAL_', reply:'SHARED_COMPLETE', hold, release,
      navigate:manifest.switchObserverTask === true };
  }
  const measure = !images && manifest.measureFollowUp === true;
  const idle = manifest.observeIdle === true;
  const recovery = manifest.idleRecovery === true;
  if (idle) assert.ok(measure && !windows && cases.length === (recovery ? 9 : 8) && !process.env.KCODER_STUDIO_APP_SERVER_IDLE_MS);
  const interrupt = manifest.quitDuringTurn === true;
  if (interrupt) assert.ok(!windows && !measure && !images && !manifest.groupColdRestart && cases.length === 3);
  const unfinished = { prompt:'受控的未完成追问', partial:'OWNED_STREAM_BEFORE_QUIT', untilQuit:true };
  const continued = { prompt:'重新打开后明确发送一次', reply:'OWNED_RESUMED_AFTER_QUIT' };
  const follow = {prompt:'原会话继续', reply:'OWNED_FOLLOWUP_OK'};
  const report = { variant: windows ? 'windows-two-window-drafts' :
    images ? 'windows-owned-large-image-clipboard' : 'windows-standalone-desktop', passed:false,
    phase:'verify', posts:0, unexpectedRequests:0, desktop:[], checks:{} };
  let provider;
  const proxy = createServer((_req,res) => res.writeHead(403).end());
  proxy.on('connect', (_req, socket) => {
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  try {
    for (const [name, path] of Object.entries({ electron:join(app, 'kcoder-studio.exe'),
      native:join(resources,'bin','kcoder.exe'), asar:join(resources,'app.asar'),
      gateway:join(resources,'gateway','startup-modules.json'), renderer:join(resources,'renderer-dist','index.html') })) {
      await verifyFile(path,manifest[name]);
    }
    const entry = (await readFile(join(resources, 'renderer-dist','index.html'), 'utf8')).match(/<script[^>]*\bsrc="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(entry);
    report.checks.packagedIdentity = true;
    const group = manifest.groupColdRestart === true
      ? (await import('./windows-group-cold-restart.mjs')).createColdGroupFixture(report, {
        leaveRunning: manifest.groupExitWhileRunning === true,
      }) : null;
    if (group) {
      assert.ok(!images && !measure && manifest.observeStartup === true);
      report.variant = 'windows-group-cold-restart';
    }
    const scenario = images ? await (await import('./windows-image-clipboard-scenario.mjs'))
      .createWindowsImageClipboardScenario(root, manifest, report) : undefined;
    if (measure) report.modelAt = [];
    const extra = interrupt ? [unfinished,continued] : measure ? [follow] : shared ? [shared] : [];
    provider = group?.provider ?? scenario?.provider ?? fixtureProvider(report, [...cases,...extra]);
    const state = join(root,'state');
    await mkdir(state);
    execFileSync(join(process.env.SystemRoot, 'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-File',join(root,'windows-state-directory.ps1'),'-StateDirectory',state,'-RunRoot',root],
      {timeout:12000, windowsHide:true});
    const profile=join(state,'测试配置'),desktop=join(state,'桌面状态'),data=join(state,'网关数据');
    const tmp=join(state,'runtime'), workspace=join(state,'工作区 中文');
    await Promise.all([profile,desktop,data,tmp,workspace].map(path => mkdir(path)));
    const port=await listen(provider), proxyPort=await listen(proxy);
    const endpoint='http://127.0.0.1:'+port+'/v1';
    await writeFile(join(profile,'settings.json'),JSON.stringify(group ? group.settings(endpoint) : {
      active_provider:'owned', credential_store:'file', max_retries:0, auto_memory_enabled:false,
      providers:{owned:{api_format:'openai_chat_completions',authentication:{mode:'none'},endpoint,
        default_model:'owned',discover_models:false,no_proxy:true,context_window_tokens:128000,
        ...(images ? {capabilities:{text:true,tools:true,vision:true,reasoning:false,structured_output:true}} : {}),
        max_output_tokens:8192,output_headroom_tokens:8192}},
      session_memory:{enabled:false},
    }),{flag:'wx'});
    const env={...process.env, TEMP:tmp,TMP:tmp,KCODER_HOME:profile,KCODER_CONFIG_DIR:profile,
      KCODER_STUDIO_DESKTOP_USER_DATA_DIR:desktop,KCODER_STUDIO_DATA_DIR:data,KCODER_STUDIO_WORKSPACE:workspace,
      KCODER_STUDIO_HOST:'127.0.0.1',KCODER_STUDIO_PORT:'0',KCODER_STUDIO_RENDERER_MODE:'static',
      KCODER_STUDIO_DISABLE_LOCAL_MODELS:'1',KCODER_STUDIO_P2P:'0',KCODER_STUDIO_TRAINING_UPLOAD_URL:'disabled-for-test',
      KCODER_TRAINING_UPLOAD_URL:'disabled-for-test',ELECTRON_NO_ATTACH_CONSOLE:'1'};
    const timings = manifest.observeStartup === true;
    if (timings) env.KCODER_E2E_AUTH_OBSERVE = '1';
    const options = { app, desktop, env, proxyPort, report, entry, timings, measure:measure || images,
      extendedHistory: manifest.extendedHistory === true };
    if (group) {
      report.phase = 'trust-owned-group-workspace';
      execFileSync(join(resources, 'bin', 'kcoder.exe'), ['--cwd', workspace, 'trust', 'add', '--path', workspace],
        { env, cwd: workspace, windowsHide: true, timeout: 30000, stdio: 'ignore' });
      try {
        await group.exercise(workspace, body => withStudio(options, body), poll);
      } catch (error) {
        report.groupLine = error.stack?.match(/windows-group-cold-restart\.mjs:(\d+)/)?.[1];
        report.continuityLine = error.stack?.match(/group-pause-continuity\.mjs:(\d+)/)?.[1];
        throw error;
      }
      report.phase = 'verified';
      report.passed = true;
      return report;
    }
    if (scenario) {
      for (const attempt of [1, 2]) {
        await withStudio(options, async page => {
          await page.evaluate(() => {
            window.ownedPasteEvents = [];
            window.addEventListener('paste', event => {
              const editor = document.querySelector('[data-testid="chat-message-input"]');
              const observation = {
                editorTarget: editor?.contains(event.target),
                editorFocus: editor?.contains(document.activeElement),
                editable: editor?.isContentEditable,
                time: performance.now(),
              };
              window.ownedPasteEvents.push(observation);
              setTimeout(() => {
                observation.handled = event.defaultPrevented;
                observation.stillMounted = editor?.isConnected;
              }, 0);
            }, {capture: true});
          });
          try {
            await scenario.launch(page, attempt);
            if (attempt === 2) await page.screenshot(join(root,'image-diagnostic.png'));
          } catch (error) {
            await scenario.inspectFailure(page).catch(() => {});
            await page.screenshot(join(root,'image-diagnostic.png')).catch(() => {});
            throw error;
          } finally {
            report.desktop.at(-1).pasteEvents = await page.evaluate(() => window.ownedPasteEvents?.slice(0, 3)).catch(() => []);
          }
        });
      }
      assert.equal(report.posts, manifest.clipboardVariant === 'known-thread' ? 3 : 2);
      assert.equal(report.unexpectedRequests, 0);
      report.phase = 'verified';
      report.passed = true;
      return report;
    }
    await withStudio(options, async (page, receipt, launchedAt) => {
      receipt.submitted = 0;
      receipt.turnMs = [];
      receipt.sendStarts = [];
      for (const [index,item] of cases.entries()) {
        report.phase = 'create-' + index;
        let composer = page;
        if (windows && index === 1) {
          await page.click('new-chat-button');
          await page.fill(cases[2].prompt);
          report.phase = 'open-second-window';
          composer = await page.openAdditional();
        }
        try {
          if (composer !== page) {
            await composer.wait('desktop-sidebar');
            await composer.wait('chat-message-input');
            assert.equal(await composer.visibleCount('chat-message-input', cases[2].prompt), 0);
            report.phase = 'read-original-task-in-second-window';
            await composer.wait(cases[0].row);
            await composer.click(cases[0].row);
            await composer.wait('message-assistant', cases[0].reply);
            assert.equal(report.posts, 1);
            report.checks.reopenedInSecondWindow = true;
          }
          if (windows && index === 2) {
            report.phase = 'original-draft-preserved';
            await page.wait('chat-message-input', item.prompt);
            assert.equal(await page.visibleCount('message-assistant', cases[1].reply), 0);
            report.checks.draftsIsolated = true;
          } else {
            if (index) await composer.click('new-chat-button');
            await composer.fill(item.prompt);
          }
          const started = Date.now();
          receipt.sendStarts.push(started - launchedAt);
          report.phase = 'submit-' + index;
          await composer.click('send-message-button');
          await composer.wait('message-assistant',item.reply);
          receipt.turnMs.push(Date.now() - started);
          const task = await composer.taskId();
          assert.match(task, /^kcoder:local:[a-zA-Z0-9_-]+$/);
          item.row = 'runtime-local-task-row-' + task;
          await composer.wait(item.row);
          receipt.submitted++;
          assert.equal(report.posts, index+1);
          if (manifest.matchingTitles && index < 2) {
            report.phase = 'rename-' + index;
            item.title = '同名报告 现场复核';
            await page.rename(item.row, item.title);
          }
        } finally {
          if (composer !== page) {
            try { await composer.closeAdditional(); report.checks.secondaryClosed = true; }
            finally { composer.close(); }
          }
        }
      }
      assert.equal(new Set(cases.map(item=>item.row)).size,cases.length);
      if (measure) {
        report.phase = 'same-conversation';
        await page.fill(follow.prompt);
        const started = Date.now();
        receipt.sendStarts.push(started - launchedAt);
        await page.click('send-message-button');
        await page.wait('message-assistant',follow.reply);
        receipt.turnMs.push(Date.now() - started);
        assert.equal('runtime-local-task-row-' + await page.taskId(), cases.at(-1).row);
        assert.equal(report.posts, cases.length+1);
        receipt.requestStarts = report.modelAt.map(at => at - launchedAt);
        delete report.modelAt;
      }
      if (interrupt) {
        report.variant = 'windows-quit-during-stream';
        report.phase = 'open-stream-before-quit';
        await page.fill(unfinished.prompt);
        await page.click('send-message-button');
        await page.wait('message-assistant', unfinished.partial);
        assert.equal(report.posts, cases.length + 1);
        assert.equal(report.checks.originalStreamEnded, undefined);
        report.checks.quitWithActiveStream = true;
      }
      report.phase='first-exit';
    });
    if (interrupt) assert.equal(report.checks.originalStreamEnded, true);
    const prepareConfirmation = shared && !shared.navigate ? await observerConfirmation(root, manifest, report) : null;
    // Only the verified, invisible window station may render a native prompt.
    options.privateDialogs = !!prepareConfirmation;
    if (recovery) {
      options.recoveryCases = cases;
      options.env = { ...env, KCODER_STUDIO_APP_SERVER_IDLE_MS: '2800' };
      report.requestedIdleMs = 2800;
    }
    await withStudio(options, async (page, receipt, launchedAt) => {
      report.phase='cold-list';
      receipt.reopened = 0;
      receipt.openMs = [];
      receipt.openStarts = [];
      const listingStarted = Date.now();
      for (const item of cases) {
        await page.wait(item.row, item.title);
        assert.equal(await page.visibleCount(item.row),1);
      }
      receipt.waitForRowsMs = Date.now() - listingStarted;
      if (manifest.extendedHistory === true && measure) receipt.activity = [page.activity()];
      if (manifest.matchingTitles) report.checks.renamedRowsRestored = true;
      report.checks.allRowsBeforeOpening = true;
      const count = idle ? await privateDesktopHelper(root, 'windows-owned-native-count.exe', manifest.nativeCount) : null;
      const sample = recovery ? nativeImageSampler(count) : null;
      const snapshot = () => ({ atMs:Date.now()-launchedAt, ...sample(), ...page.activity() });
      if (sample) receipt.processSamples = [snapshot()];
      const reopen = async (item, index) => {
        report.phase='reopen-' + index;
        const started = Date.now();
        receipt.openStarts.push(started - launchedAt);
        await page.click(item.row);
        await page.wait('message-assistant',item.reply);
        if (measure && index === cases.length - 1) await page.wait('message-assistant',follow.reply);
        assert.equal(await page.visibleCount('message-user',item.prompt),1);
        assert.equal('runtime-local-task-row-' + await page.taskId(),item.row);
        receipt.reopened++;
        receipt.openMs.push(Date.now() - started);
        receipt.activity?.push(page.activity());
        if (sample) receipt.processSamples.push(snapshot());
      };
      for (const [index,item] of cases.entries()) {
        if (recovery && index === 8) break;
        await reopen(item, index);
      }
      if (interrupt) {
        report.phase = 'read-interrupted-turn';
        await page.wait('message-user', unfinished.prompt);
        assert.equal(report.posts, cases.length + 1);
        report.checks.recoveredOriginalMessage = true;
        report.phase = 'send-after-cold-reopen';
        await page.fill(continued.prompt);
        await page.click('send-message-button');
        await page.wait('message-assistant', continued.reply);
        assert.equal('runtime-local-task-row-' + await page.taskId(), cases.at(-1).row);
        assert.equal(await page.visibleCount('message-user', unfinished.prompt), 1);
        assert.equal(await page.visibleCount('message-user', continued.prompt), 1);
        report.checks.continuedOriginal = true;
      }
      if (idle) {
        report.phase = 'idle-sampling';
        const since = Date.now();
        receipt.idle = [];
        const intervals = manifest.shortIdle === true ? [0, 15000, 65000] : [0, 15000, 65000, 315000];
        for (const offset of intervals) {
          await delay(Math.max(0, since + offset - Date.now()));
          if (sample) receipt.idle.push({ elapsedMs:Date.now()-since, ...snapshot() });
          else {
            const value = count([]).trim();
            assert.match(value, /^\d{1,3}$/);
            receipt.idle.push({ elapsedMs:Date.now()-since, nativeImages:Number(value), ...page.activity() });
          }
          assert.equal(report.posts, cases.length + 1);
        }
        if (recovery) {
          await reopen(cases[8], 8);
          report.checks.ninthAfterIdle = true;
        }
        report.phase = 'idle-reopen';
        const started = Date.now();
        await page.click(cases[0].row);
        await page.wait('message-assistant', cases[0].reply);
        assert.equal(await page.visibleCount('message-user', cases[0].prompt), 1);
        assert.equal('runtime-local-task-row-' + await page.taskId(), cases[0].row);
        receipt.revisitMs = Date.now() - started;
        if (sample) {
          report.phase = 'idle-original-read';
          receipt.returnStartMs = started - launchedAt;
          await poll(() => page.recoveredFirst(receipt.returnStartMs), started + 25000, report.phase);
          receipt.returnReadMs = Date.now() - started;
          assert.equal(await page.visibleCount('message-user', cases[0].prompt), 1);
          assert.equal(await page.visibleCount('message-assistant', cases[0].reply), 1);
          assert.equal('runtime-local-task-row-' + await page.taskId(), cases[0].row);
          receipt.afterReturn = snapshot();
        }
        report.checks.idleReopened = true;
      }
      if (shared) {
        report.phase = 'verify-window-owner';
        shared.confirm = prepareConfirmation?.(receipt.pid);
        await observeSharedWindowTurn(page, cases.at(-1), shared, report);
      }
      report.phase='second-exit';
    });
    report.phase = 'verify-requests';
    assert.equal(report.posts,cases.length + extra.length);
    assert.equal(report.unexpectedRequests,0);
    report.checks.noResends = true;
    report.passed = true;
  } catch (error) {
    // Capture a bounded class without recording request bodies, paths or raw logs.
    report.failure = { code:/^[A-Z_0-9]+$/.test(error.code) ? error.code : 'FAILED',
      type:error.name, sourceLine:error.stack?.match(/ordinary-runner\.mjs:(\d+)/)?.[1] };
  } finally {
    await Promise.all([closeServer(proxy),provider && closeServer(provider)]);
  }
  return report;
}

if (process.platform === 'win32' && process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await runWindowsStandaloneDesktop(process.cwd()).catch(error => ({
    variant:'windows-standalone-desktop',passed:false,phase:'actor-setup',type:error.name,
    sourceLine:error.stack?.match(/ordinary-runner\.mjs:(\d+)/)?.[1],
  }));
  await writeFile(join(process.cwd(),'actor-result.json'),JSON.stringify(result),{flag:'wx'});
  process.exitCode = result.passed ? 0 : 1;
}
