import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { duplicateHistoryObserver, publishOwnedDuplicate } from './windows-duplicate-history.mjs';

const id = 'owns-1234-5678';
async function fixture(t) {
  const state = await mkdtemp(join(tmpdir(),'owned-history-'));
  t.after(() => rm(state,{ recursive:true, force:true }));
  const folder = join(state,'project');
  const workspace = join(state,'B');
  await mkdir(folder); await mkdir(workspace);
  return { state, folder, workspace, jsonl:join(folder,id+'.jsonl'), sidecar:join(folder,id,'state.json') };
}

test('legacy duplicate moves only once and both exact files remain in the private area', async t => {
  const { state, folder, workspace, jsonl, sidecar } = await fixture(t);
  const witness = await publishOwnedDuplicate(state,folder,id,workspace);
  const body = await readFile(jsonl,'utf8');
  assert.deepEqual(body.trim().split('\n').map(line => JSON.parse(line).session_id),[id,id]);
  assert.equal(JSON.parse(await readFile(sidecar,'utf8')).cwd,workspace);
  await witness.retire();
  await witness.verify();
  await assert.rejects(witness.retire());
  await assert.rejects(readFile(jsonl),{code:'ENOENT'});
  assert.equal(await readFile(join(state,'isolated-legacy-copy','witness-0'),'utf8'),body);
  await writeFile(jsonl,'another owner',{flag:'wx'});
  await assert.rejects(witness.verify());
});

test('both duplicates must match before either file is moved', async t => {
  const { state, folder, workspace, jsonl, sidecar } = await fixture(t);
  const witness = await publishOwnedDuplicate(state,folder,id,workspace);
  const body = await readFile(jsonl,'utf8');
  await writeFile(sidecar,'changed');
  await assert.rejects(witness.retire());
  assert.equal(await readFile(jsonl,'utf8'),body);
  assert.equal(await readFile(sidecar,'utf8'),'changed');
});

test('the helper rejects foreign roots, unexpected identities, links and existing history', async t => {
  const { state, folder, workspace, jsonl } = await fixture(t);
  await assert.rejects(publishOwnedDuplicate(state,folder,'../outside',workspace));
  await assert.rejects(publishOwnedDuplicate(state,tmpdir(),id,workspace));
  await symlink(folder,join(state,'alias'),'junction');
  await assert.rejects(publishOwnedDuplicate(state,join(state,'alias'),id,workspace));
  await writeFile(jsonl,'existing',{flag:'wx'});
  await assert.rejects(publishOwnedDuplicate(state,folder,id,workspace));
  assert.equal(await readFile(jsonl,'utf8'),'existing');
});

test('wire evidence assigns the actual workspace and thread without retaining addresses or body', () => {
  const sessions = [{cwd:'C:\\private\\A',threadId:id},{cwd:'C:\\private\\B',threadId:'xxxx-1234-yyyy'}];
  const observer = duplicateHistoryObserver(sessions);
  const frame = (socket,message,sent=true) => observer.onEvent({
    method:'Network.webSocketFrame' + (sent?'Sent':'Received'),
    params:{ requestId:socket,response:{opcode:1,payloadData:JSON.stringify({id:1,...message})}},
  });
  for(const [i,session] of sessions.entries()){
    const socket='private-socket-'+i;
    frame(socket,{method:'initialize'});
    frame(socket,{result:{cwd:session.cwd}},false);
    frame(socket,{method:'thread/resume',params:{threadId:id}});
    frame(socket,{result:{thread:{id,cwd:session.cwd,title:'private content'}}},false);
  }
  assert.ok(observer.current());
  assert.deepEqual(observer.wire.filter(r=>r.method==='thread/resume').map(row =>
    [row.task,row.workspace,row.restoredTask,row.restoredWorkspace]), [[1,1,1,1],[1,2,1,2]]);
  assert.ok(!JSON.stringify(observer.wire).includes(id));
  assert.ok(!JSON.stringify(observer.wire).includes('private'));
  for(let i=0;i<300;i++) frame('duplicate',{method:'thread/start'});
  assert.ok(!observer.current());
});
