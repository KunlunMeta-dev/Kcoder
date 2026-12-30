// Isolated Windows desktop acceptance. The enclosing ordinary actor owns every
// process, file and endpoint and verifies the packaged binaries before entry.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerStdioClient, waitForStdioChildClose } from './app-server-stdio.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const plain = path => path?.replace(/^\\\\\?\\/, '').replaceAll('\\', '/');
const match = (left, right) => Boolean(left && right && plain(left) === plain(right));
const noEntry = path => lstat(path).then(() => false, error => {
  if (error.code === 'ENOENT') return true;
  throw error;
});
const idPattern = /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;
const original = { prompt:'窗口甲原始合成消息', reply:'QA_REPLY_ALPHA', label:'SYNTHETIC_ALPHA' };
const control = { prompt:'窗口乙控制合成消息', reply:'QA_REPLY_BRAVO', label:'SYNTHETIC_BRAVO' };
const duplicateText = 'QA_SYNTHETIC_DUPLICATE_B';
const duplicateReply = 'QA_LEGACY_ANSWER_B';
const follow = { prompt:'独立恢复后手动提交 ' + randomUUID(), reply:'QA_CONFIRMED_REPLY_A' };

async function directory(path) {
  const info = await lstat(path);
  assert.ok(info.isDirectory() && !info.isSymbolicLink() && match(await realpath(path), resolve(path)));
  return info;
}

async function fileIdentity(path) {
  const before = await lstat(path, {bigint:true});
  assert.ok(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n &&
    before.size > 0n && before.size <= 8n * 1024n * 1024n && match(await realpath(path), resolve(path)));
  const bytes = await readFile(path);
  const after = await lstat(path, {bigint:true});
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(after.size, BigInt(bytes.length));
  assert.equal(after.nlink, 1n);
  return { digest:sha(bytes), identity:before.dev + ':' + before.ino, bytes };
}

const digests = files => Promise.all(files.map(async file => (await fileIdentity(file)).digest));

async function locate(profile, item) {
  const projects = join(profile, 'projects');
  await directory(projects);
  const dirs = await readdir(projects, {withFileTypes:true});
  assert.ok(dirs.length <= 32);
  const found = [];
  for (const entry of dirs) {
    assert.ok(!entry.isSymbolicLink());
    if (!entry.isDirectory()) continue;
    const folder = join(projects,entry.name);
    await directory(folder);
    const history = join(folder,item.threadId+'.jsonl');
    if (await noEntry(history)) continue;
    for (const dir of [join(folder,item.threadId), join(folder,'client-sessions'),
      join(folder,'client-sessions',item.threadId)]) await directory(dir);
    const files = [history, join(folder,item.threadId,'state.json'),
      join(folder,'client-sessions',item.threadId,'thread-metadata.json')];
    const state = JSON.parse((await fileIdentity(files[1])).bytes.toString('utf8'));
    assert.ok(match(state.base_cwd ?? state.cwd,item.cwd));
    found.push({ folder, files });
  }
  assert.equal(found.length, 1);
  return found[0];
}

export async function publishOwnedDuplicate(state, folder, threadId, cwd) {
  assert.match(threadId, idPattern);
  const base = resolve(state);
  await directory(base);
  for (const target of [folder,cwd]) {
    const suffix = relative(base, resolve(target));
    assert.ok(suffix && !suffix.startsWith('..') && resolve(base,suffix) === resolve(target));
    let current = base;
    for (const part of suffix.split(sep)) {
      current = join(current,part);
      await directory(current);
    }
  }
  const sidecar = join(folder,threadId);
  const files = [join(folder,threadId+'.jsonl'),join(sidecar,'state.json')];
  assert.ok(await noEntry(files[0]) && await noEntry(sidecar));
  const body = [['user',duplicateText],['assistant',duplicateReply]].map(([role,text], index) =>
    JSON.stringify({session_id:threadId,timestamp_ms:Date.now()+index,uuid:randomUUID(),
      role,content:[{type:'text',text}]})).join('\n')+'\n';
  await mkdir(sidecar);
  await writeFile(files[1], JSON.stringify({schema_version:1,base_cwd:cwd,cwd}), {flag:'wx'});
  await writeFile(files[0], body, {flag:'wx'});
  const initial = await Promise.all(files.map(fileIdentity));
  const unchanged = async (file,index) => {
    const actual = await fileIdentity(file);
    return initial[index].digest === actual.digest && initial[index].identity === actual.identity;
  };
  const target = join(base,'isolated-legacy-copy');
  const moved = files.map((_,i) => join(target,'witness-'+i));
  let attempted = false;
  return {
    async retire() {
      assert.equal(attempted, false);
      attempted = true;
      await directory(folder);
      await directory(sidecar);
      for (const [index,file] of files.entries()) assert.ok(await unchanged(file,index));
      await mkdir(target);
      await directory(target);
      for (const [index,file] of files.entries()) {
        assert.ok(await noEntry(moved[index]) && await unchanged(file,index));
        await rename(file,moved[index]);
        assert.ok(await unchanged(moved[index],index));
      }
    },
    async verify() {
      assert.ok(attempted);
      for (const [index,file] of files.entries())
        assert.ok(await noEntry(file) && await unchanged(moved[index],index));
    },
  };
}

export function duplicateHistoryObserver(sessions) {
  const wire = [], sockets = new Map(), pending = new Map();
  const known = new Set(['initialize','thread/workspace/lookup','thread/list','thread/resume',
    'gateway/thread/attach','thread/read','thread/read/indexed','turn/start','thread/start']);
  const workspace = path => sessions.findIndex(item => match(path,item.cwd)) + 1;
  const task = threadId => sessions.findIndex(item => item.threadId === threadId) + 1;
  let overflow = false;
  const onEvent = ({method,params}) => {
    if (method === 'Network.webSocketClosed') { sockets.delete(params?.requestId); return; }
    const sent = method === 'Network.webSocketFrameSent';
    if ((!sent && method !== 'Network.webSocketFrameReceived') || params?.response?.opcode !== 1) return;
    const payload = params.response.payloadData;
    if (typeof payload !== 'string' || payload.length > 1024*1024 ||
        typeof params.requestId !== 'string' || params.requestId.length > 128) { overflow = true; return; }
    let frame;
    try { frame = JSON.parse(payload); } catch { overflow = true; return; }
    if (frame?.id == null) return;
    const key = JSON.stringify([params.requestId,frame.id]);
    if (sent) {
      if (!known.has(frame.method)) return;
      if (wire.length >= 256 || pending.has(key)) { overflow = true; return; }
      const record = {method:frame.method, workspace:sockets.get(params.requestId) ?? 0, task:task(frame.params?.threadId)};
      wire.push(record);
      pending.set(key,record);
      return;
    }
    const row = pending.get(key);
    if (!row || frame.method) return;
    pending.delete(key);
    row.failed = Boolean(frame.error);
    const result = frame.result;
    if (row.method === 'initialize') {
      row.workspace = workspace(result?.cwd);
      sockets.set(params.requestId,row.workspace);
    }
    if (row.method === 'thread/workspace/lookup' && Array.isArray(result?.candidates)) {
      row.matches = result.candidates.map(item => workspace(item.workspacePath)).sort();
      row.complete = result.completeness === 'complete' && result.issueCount === 0 && !result.nextCursor;
    }
    if (row.method === 'thread/list' && Array.isArray(result?.threads))
      row.matches = result.threads.filter(item => task(item.id) === 1).map(item => workspace(item.cwd));
    if (row.method === 'thread/resume') {
      row.restoredTask = task(result?.thread?.id);
      row.restoredWorkspace = workspace(result?.thread?.cwd);
    }
    if (['thread/read/indexed','thread/read'].includes(row.method)) {
      row.messages = Array.isArray(result?.messages) ? result.messages.length : null;
    }
  };
  return { onEvent, wire, current:() => !overflow };
}

export function duplicateHistoryCases() { return [original,control,follow].map(item => ({...item})); }

export async function exerciseWindowsDuplicateHistory({state,workspace,profile,binary,env,report,cases,desktop,poll}) {
  assert.ok(process.platform === 'win32' && process.env.KCODER_E2E_ORDINARY_ROOT === process.cwd());
  assert.equal(state,join(process.cwd(),'state'));
  assert.equal(dirname(profile),state);
  assert.equal(env.KCODER_CONFIG_DIR,profile);
  assert.equal(env.KCODER_HOME,profile);
  for (const path of [state,workspace,profile]) await directory(path);
  const [a,b,extra] = cases;
  const sessions = [a,b];
  report.nativeExits = [];
  async function server(cwd, action) {
    const child = spawn(binary,['--cwd',cwd,'app-server'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
    const client = new AppServerStdioClient('isolated-history',child,{defaultTimeoutMs:22000});
    const rpc = async (method,params) => {
      const response = await client.request(method,params);
      if (response.error) {
        report.rpcFailure = { method,code:Number.isInteger(response.error.code) ? response.error.code : null };
        throw Error('Owned Native request failed');
      }
      return response.result;
    };
    try {
      const init = await rpc('initialize',{protocolVersion:'2026-07-27',clientInfo:{name:'qa-history',version:'1'},
        capabilities:{experimental:{threadWorkspaceLookupV1:true,threadCreationReceiptsV1:true,
          studioWorkModesV1:true,threadListCompleteness:true,inlineWidgetsV1:true,threadStreamContextV1:true}}});
      assert.ok(match(init.cwd,cwd) && init.capabilities.experimental.threadWorkspaceLookupV1);
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'initialized'})+'\n');
      await action(rpc,client);
    } finally {
      child.stdin.end();
      const closed = await waitForStdioChildClose(child,16000,'isolated-history');
      report.nativeExits.push(closed.code);
      assert.equal(closed.code,0);
    }
  }

  for (const [index,session] of sessions.entries()) {
    report.phase = 'seed-' + (index+1);
    session.cwd = join(state,session.label);
    await mkdir(session.cwd);
    await server(session.cwd,async (rpc,client) => {
      const id = randomUUID();
      const {thread} = await rpc('thread/start',{cwd:session.cwd,studioWorkMode:'kcoder',clientRequestId:id});
      assert.match(thread.id,idPattern);
      session.threadId = thread.id;
      await rpc('thread/metadata/update',{threadId:thread.id,title:session.label+' QA'});
      const {turn} = await rpc('turn/start',{threadId:thread.id,input:[{type:'text',text:session.prompt}],clientMessageId:'owned-'+id});
      const event = await client.waitForNotification(e => e.method === 'turn/completed' && e.params.turnId === turn.id);
      assert.equal(event.params.turn.status,'completed');
    });
    assert.equal(report.posts,index+1);
  }
  assert.notEqual(a.threadId,b.threadId);
  report.phase = 'register';
  await server(workspace,async rpc => {
    for (const session of [b,a]) await rpc('runtime.workspaces.open',{deviceId:'local',runtime:'kcoder',
      workspacePath:session.cwd,label:session.label});
    const {items} = await rpc('runtime.workspaces.list',{deviceId:'local'});
    assert.ok(sessions.every(s => items.some(row => match(row.workspacePath,s.cwd))));
  });
  report.phase = 'publish-owned-copy';
  const [first,second] = await Promise.all(sessions.map(session => locate(profile,session)));
  assert.notEqual(first.folder,second.folder);
  const before = await digests([...first.files,...second.files]);
  const duplicate = await publishOwnedDuplicate(state,second.folder,a.threadId,b.cwd);
  report.checks.duplicateCreated = true;
  report.phase = 'independent-native-lookup';
  for (const session of sessions) {
    await server(session.cwd,async rpc => {
      const inventory = await rpc('thread/list',{limit:100,allowPartial:true});
      assert.equal(inventory.completeness,'complete');
      const hit = inventory.threads.filter(row => row.id === a.threadId);
      assert.equal(hit.length,1);
      assert.ok(match(hit[0].cwd,session.cwd));
      const result = await rpc('thread/workspace/lookup',{threadId:a.threadId,limit:64});
      assert.ok(result.completeness === 'complete' && result.issueCount === 0 && !result.nextCursor);
      assert.equal(result.candidates.length,2);
      assert.ok(sessions.every(s => result.candidates.some(row => match(row.workspacePath,s.cwd))));
    });
  }
  report.checks.bothNativeMatches = true;
  const observer = duplicateHistoryObserver(sessions);
  report.wire = observer.wire;
  const task = 'kcoder:local:'+a.threadId;
  await desktop(observer.onEvent,async page => {
    report.phase='project-rows';
    const check = async () => page.evaluate(({task,a,b,dupe,reply,labels}) => {
      const visible = id => [...document.querySelectorAll('[data-testid="'+CSS.escape(id)+'"]')].filter(n => n.getClientRects().length>0);
      const includes = (id,text) => visible(id).some(n=>n.innerText.includes(text));
      const owners = visible('runtime-local-task-row-'+task).map(row => {
        const label = row.closest('[data-testid="project-item"]')?.querySelector('[data-testid="project-item-button"]')?.innerText;
        return labels.findIndex(text=>label?.includes(text))+1;
      });
      const editor = visible('chat-message-input')[0];
      const retry = visible('chat-input-error-retry');
      const url = new URL(location.href);
      return { owners, retry:retry.length===1&&!retry[0].disabled, canType:editor?.isContentEditable === true,
        disabled:editor?.getAttribute('aria-disabled') === 'true', original:includes('message-user',a),
        control:includes('message-user',b), duplicate:includes('message-user',dupe)||includes('message-assistant',reply),
        conflict:visible('chat-input-error').some(n=>/两个工作目录|Two working directories/.test(n.innerText)),
        originalRoute:url.pathname==='/runtime-tasks' && url.searchParams.get('taskId')===task &&
          url.searchParams.get('deviceId')==='local' && !url.searchParams.has('workspacePath') };
    },{task,a:a.prompt,b:b.prompt,dupe:duplicateText,reply:duplicateReply,labels:sessions.map(s=>s.label)});
    async function expand() {
      return page.evaluate(labels => {
        const buttons = [...document.querySelectorAll('[data-testid="project-item-button"]')].filter(n=>n.getClientRects().length>0);
        const owned = labels.map(label=>buttons.filter(n=>n.innerText.includes(label)));
        if (owned.some(rows=>rows.length!==1)) return false;
        for (const [button] of owned) if (button.getAttribute('aria-expanded')==='false') button.click();
        return true;
      },sessions.map(s=>s.label));
    }
    await poll(expand,Date.now()+15000,'registered projects');
    await page.wait('runtime-local-task-row-kcoder:local:'+b.threadId);
    report.phase='ordinary-link';
    await page.evaluate(taskId => {
      if (location.hostname!=='127.0.0.1'||location.protocol!=='http:') throw Error('Unexpected owner');
      const url = new URL('/runtime-tasks',location.origin);
      url.searchParams.set('deviceId','local'); url.searchParams.set('taskId',taskId);
      history.pushState({},'',url.href); window.dispatchEvent(new PopStateEvent('popstate'));
    },task);
    report.phase='conflict-visible';
    await poll(async()=>{report.denied=await check();return report.denied.conflict && report.denied.retry;},
      Date.now()+18000,'conflict');
    await delay(550);
    report.denied=await check();
    assert.ok(report.denied.originalRoute && report.denied.disabled && !report.denied.canType &&
      !report.denied.original && !report.denied.control && !report.denied.duplicate &&
      report.denied.retry && report.denied.conflict);
    assert.ok(observer.current() && !observer.wire.some(row=>['thread/resume','gateway/thread/attach',
      'thread/read','thread/read/indexed','thread/start','turn/start'].includes(row.method)));
    assert.equal(report.posts,2);
    assert.deepEqual(await digests([...first.files,...second.files]),before);
    report.checks.deniedCleanly = true;
    report.phase='quarantine';
    await duplicate.retire();
    await duplicate.verify();
    report.checks.quarantined = true;
    const prior = observer.wire.length;
    report.retryBoundary=prior;
    report.phase='retry';
    await page.click('chat-input-error-retry');
    await poll(async()=>{
      report.restored=await check();
      return report.restored.original && !report.restored.duplicate && report.restored.canType &&
        !report.restored.retry && report.restored.originalRoute;
    },Date.now()+22000,'original transcript');
    const events = observer.wire.slice(prior);
    assert.ok(observer.current());
    assert.ok(events.some(row=>row.method==='thread/workspace/lookup' && row.complete &&
      row.matches?.length===1 && row.matches[0]===1));
    assert.ok(events.some(row=>row.method==='thread/resume' && row.task===1 &&
      row.restoredTask===1 && row.restoredWorkspace===1 && !row.failed));
    assert.ok(events.some(row=>row.method==='thread/read/indexed' && row.task===1 &&
      row.workspace===1 && row.messages>=2 && !row.failed));
    assert.ok(!events.some(row=>row.method==='turn/start'||row.method==='thread/start'));
    report.phase='verify-sidebar';
    await expand();
    await poll(async()=>{
      report.reconciled=await check();
      return report.reconciled.owners.length===1 && report.reconciled.owners[0]===1;
    },Date.now()+12000,'sidebar reconciliation');
    assert.equal(report.posts,2);
    report.checks.restoredA = true;
    report.phase='explicit-send';
    await page.fill(extra.prompt);
    await page.click('send-message-button');
    await page.wait('message-assistant',extra.reply);
    assert.equal(await page.visibleCount('message-user',extra.prompt),1);
    report.afterSend=await check();
    assert.ok(report.afterSend.originalRoute && report.afterSend.original && !report.afterSend.duplicate);
    assert.deepEqual(report.afterSend.owners,[1]);
    const turns = observer.wire.filter(row=>row.method==='turn/start');
    assert.ok(observer.current() && turns.length===1 && turns[0].workspace===1 &&
      turns[0].task===1 && turns[0].failed===false);
    report.checks.sentOnceToA = true;
  });
  report.phase='verify-files';
  assert.deepEqual(await digests(second.files),before.slice(3));
  assert.ok((await fileIdentity(first.files[0])).bytes.toString('utf8').includes(extra.prompt));
  assert.ok(!(await fileIdentity(second.files[0])).bytes.toString('utf8').includes(extra.prompt));
  await duplicate.verify();
  report.checks.controlsIntact = true;
  assert.equal(report.posts,3);
  assert.equal(report.unexpectedRequests,0);
  report.checks.noResends = true;
}
