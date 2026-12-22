// Exercise ordinary menu Quit between a completed write and the next model
// response. Never infer delivery from a cached conversation on reopen.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerStdioClient, waitForStdioChildClose } from './app-server-stdio.mjs';

const label='WINDOWS_RECOVERY_PROJECT';
const markerName='owned-verified-exit.txt';
const marker='WROTE_ONCE';
const prompt='主机退出恢复 原始任务';
const queued='稍后确认的排队消息';
const draft='只保留 不发送的草稿';
const pending='AWAITING_NEXT_RESPONSE';
const finished='CONFIRMED_RECOVERY_OK';
const queuedResult='EXPLICIT_QUEUE_OK';
const toolId='owned-write-before-quit';
const setting={ permission_mode:'accept_edits',allowed_tools:['write'],
  permission_rules:[{tool:'write',input_pattern:'file_path='+markerName,action:'allow'}] };
const same=(path,expected)=>typeof path==='string'&&path.replace(/^\\\\\?\\/,'')===expected;
const requestMethods=new Set(['thread/start','thread/resume','thread/read/indexed','turn/start','turn/interrupt']);

export const hostExitSettings = () => structuredClone(setting);

export function createHostExitObservation(report) {
  const requests=new Map(),entries=[];
  const { checks }=report;
  let overflow=false;
  const wire=report.operations=[];
  function event({method,params}) {
    const sending=method==='Network.webSocketFrameSent';
    if((!sending&&method!=='Network.webSocketFrameReceived')||params?.response?.opcode!==1)return;
    const data=params.response.payloadData;
    if(typeof data!=='string'||data.length>1048576){overflow=true;return;}
    let frame;
    try{frame=JSON.parse(data)}catch{overflow=true;return;}
    if(frame?.id==null)return;
    const key=JSON.stringify([params.requestId,frame.id]);
    if(sending){
      if(!requestMethods.has(frame.method))return;
      if(entries.length>=48||requests.has(key)){overflow=true;return;}
      const row={method:frame.method,phase:report.phase};
      const binding={row,thread:frame.params?.threadId,input:frame.params?.clientMessageId};
      entries.push(binding);requests.set(key,binding);wire.push(row);
    } else {
      const binding=requests.get(key);
      if(!binding||frame.method)return;
      requests.delete(key);
      const result=frame.result;
      binding.row.ok=!frame.error&&!!result;
      if(Number.isSafeInteger(frame.error?.code))binding.row.errorCode=frame.error.code;
      binding.thread??=result?.thread?.id;
      binding.cwd=result?.thread?.cwd;
      binding.turn=result?.turn?.id;
      binding.recovery=result?.interruptedTurnRecoveryV1;
      if(binding.recovery)binding.row.hostExit=binding.recovery.reason==='hostExit';
    }
  }
  const provider=createServer(async(req,res)=>{
    res.on('error',()=>res.destroy());
    if(req.method==='HEAD')return res.writeHead(204).end();
    const number=++report.posts;
    try{
      assert.equal(req.method,'POST');
      assert.equal(req.url,'/v1/chat/completions');
      assert.ok(number<=4);
      req.setEncoding('utf8');
      let raw='';
      for await(const chunk of req){raw+=chunk;assert.ok(raw.length<=1048576);}
      const payload=JSON.parse(raw);
      assert.equal(payload.model,'owned');
      const users=payload.messages.filter(m=>m.role==='user').map(m=>JSON.stringify(m.content));
      const last=users.at(-1);
      assert.ok(!users.some(u=>u.includes(draft)));
      assert.equal(users.filter(u=>u.includes(prompt)).length,1);
      const toolResult=payload.messages.filter(m=>m.role==='tool'&&m.tool_call_id===toolId);
      if(number===1) {
        assert.ok(last.includes(prompt));
        assert.ok(payload.tools.some(tool=>tool.function?.name==='write'));
      }else if(number===2||number===3){
        assert.equal(toolResult.length,1);
        assert.ok(JSON.stringify(toolResult[0].content).includes(markerName));
        if(number===2)checks.toolReturned=true;
        else {
          assert.equal(report.phase,'explicit-continue');
          assert.match(last,/Check the progress saved in this conversation|请先核对原会话已保存的进度/);
          assert.ok(!last.includes(queued));
          checks.previousToolRecovered=true;
        }
      }else{
        assert.equal(report.phase,'explicit-queue');
        assert.ok(last.includes(queued));
        assert.equal(users.filter(u=>u.includes(queued)).length,1);
        checks.queueReachedModel=true;
      }
      const base={id:'owned-'+number,model:payload.model,created:Math.floor(Date.now()/1000),object:'chat.completion.chunk'};
      const part=choice=>res.write('data: '+JSON.stringify({...base,choices:[{index:0,...choice}]})+'\n\n');
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
      if(number===1)part({delta:{role:'assistant',tool_calls:[{index:0,id:toolId,type:'function',
        function:{name:'write',arguments:JSON.stringify({file_path:markerName,content:marker})}}]},finish_reason:null});
      else part({delta:{role:'assistant',content:number===2?pending:number===3?finished:queuedResult},finish_reason:null});
      if(number===2){
        const timer=setTimeout(()=>res.destroy(),150000);
        res.once('close',()=>{clearTimeout(timer);checks.streamClosed=true;});
        return;
      }
      part({delta:{},finish_reason:number===1?'tool_calls':'stop'});
      res.end('data: [DONE]\n\n');
    }catch(error){
      report.unexpectedRequests++;
      report.providerFailure={number,line:error.stack?.match(/windows-host-exit-recovery\.mjs:(\d+)/)?.[1]};
      if(res.headersSent)res.destroy();else res.writeHead(400).end();
    }
  });
  return {provider,event,entries,valid:()=>!overflow};
}

async function registerProject(binary,workspace,project,env) {
  const child=spawn(binary,['--cwd',workspace,'app-server'],{cwd:workspace,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const client=new AppServerStdioClient('owned recovery project',child,{defaultTimeoutMs:20000});
  try {
    const reply=await client.request('initialize',{protocolVersion:'2026-07-27',clientInfo:{name:'owned-workspace',version:'1'},capabilities:{experimental:{}}});
    assert.ok(same(reply.result?.cwd,workspace));
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'initialized'})+'\n');
    const opened=await client.request('runtime.workspaces.open',{deviceId:'local',runtime:'kcoder',label,workspacePath:project});
    assert.ok(opened.result);
    const listed=await client.request('runtime.workspaces.list',{deviceId:'local'});
    assert.ok(listed.result.items.some(item=>same(item.workspacePath,project)));
  } finally {
    if(!child.stdin.destroyed)child.stdin.end();
    const closed=await waitForStdioChildClose(child,16000,'owned recovery project');
    assert.equal(closed.code,0);
  }
}

async function fileReceipt(path) {
  const info=await lstat(path,{bigint:true});
  assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1n&&same(await realpath(path),path));
  assert.ok(info.size<64n);
  assert.equal((await readFile(path,'utf8')).trim(),marker);
  return [info.dev,info.ino,info.size,info.mtimeNs,info.birthtimeNs];
}

async function queueState(page) {
  return page.evaluate(value=>{
    const matches=[];
    for(const key of Object.keys(localStorage)){
      if(!key.startsWith('kcoder.pending-inputs.v2:'))continue;
      try{
        const row=JSON.parse(localStorage.getItem(key)).row;
        if(row.content===value)matches.push({id:row.id,status:row.status});
      }catch{}
    }
    return matches;
  },queued);
}

export async function exerciseWindowsHostExit({state,workspace,binary,env,report,observation,desktop,poll}) {
  assert.equal(process.platform,'win32');
  assert.equal(state,join(process.cwd(),'state'));
  assert.equal(process.env.KCODER_E2E_ORDINARY_ROOT,process.cwd());
  assert.ok(report.checks.packagedIdentity&&report.checks.stationVerified);
  const project=join(state,'恢复项目 '+randomUUID().slice(0,6));
  const path=join(project,markerName);
  await mkdir(project);
  assert.ok(same(await realpath(project),project));
  report.phase='register-project';
  await registerProject(binary,workspace,project,env);
  report.checks.projectRegistered=true;
  let task,queueId,original,receipt,origin;
  const entries=method=>observation.entries.filter(op=>op.row.method===method);
  await desktop(async page=>{
    report.phase='new-conversation';
    origin=await page.evaluate(()=>location.origin);
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    await poll(async()=>page.evaluate(label=>[...document.querySelectorAll('[data-testid="project-item"]')]
      .filter(n=>n.querySelector('[data-testid="project-item-button"]')?.innerText.includes(label)).length===1,label),
      Date.now()+15000,'owned project');
    assert.ok(await page.evaluate(label=>{
      const rows=[...document.querySelectorAll('[data-testid="project-item"]')]
        .filter(n=>n.querySelector('[data-testid="project-item-button"]')?.innerText.includes(label));
      const buttons=rows[0]?.querySelectorAll('[data-testid="project-new-conversation-button"]');
      if(rows.length!==1||buttons?.length!==1||buttons[0].disabled)return false;
      buttons[0].click();return true;
    },label));
    await page.wait('chat-message-input');
    await delay(500);
    report.phase='original-send';
    await page.fill(prompt);await page.click('send-message-button');
    await poll(()=>{if(report.unexpectedRequests)throw Error('fixture failed');return report.posts===2;},Date.now()+30000,'saved tool result');
    assert.ok(report.checks.toolReturned);
    task=await page.taskId();
    assert.match(task,/^kcoder:local:[a-z0-9-]+$/);
    const started=entries('thread/start');
    assert.ok(started.length===1&&started[0].row.ok&&same(started[0].cwd,project));
    original=entries('turn/start')[0];
    assert.ok(original?.row.ok&&original.turn&&original.thread===started[0].thread&&'kcoder:local:'+original.thread===task);
    receipt=await fileReceipt(path);
    report.checks.oneOriginalWrite=true;
    report.phase='queue-and-draft';
    await page.fill(queued);await page.click('send-message-button');
    const queuedRow=await poll(async()=>{
      const found=await queueState(page);
      return found.length===1&&found[0].status==='queued'?found[0]:null;
    },Date.now()+10000,'queued input');
    queueId=queuedRow.id;
    assert.match(queueId,/^queued-runtime-pane-[a-z0-9-]+$/);
    await page.wait('conversation-queue-row-'+queueId,queued);
    await page.fill(draft);
    assert.equal(report.posts,2);
    assert.equal(entries('turn/start').length,1);
    report.checks.queueAndDraftBeforeQuit=true;
    report.phase='menu-quit';
  });
  assert.equal(report.desktop[0].exitCode,0);
  assert.equal(entries('turn/interrupt').length,0);
  assert.ok(report.checks.streamClosed);
  assert.deepEqual(await fileReceipt(path),receipt);
  report.checks.menuQuitWithoutStop=true;
  await desktop(async page=>{
    report.phase='reopen-original';
    assert.equal(await page.evaluate(()=>location.origin),origin);
    const start=Date.now();
    await page.evaluate(taskId=>{
      const url=new URL('/runtime-tasks',location.origin);
      url.searchParams.set('deviceId','local');url.searchParams.set('taskId',taskId);
      setTimeout(()=>location.assign(url.href),10);
    },task);
    await page.wait('conversation-queue-row-'+queueId,queued);
    report.queueVisibleMs=Date.now()-start;
    await page.wait('chat-message-input',draft);
    await page.wait('message-user',prompt);
    assert.equal(await page.taskId(),task);
    assert.equal(report.posts,2);
    const resume=entries('thread/resume').find(op=>op.row.ok&&op.thread===original.thread&&op.row.hostExit);
    assert.ok(resume?.recovery?.attemptId&&resume.recovery.turnId===original.turn);
    report.checks.hostExitSameTurn=true;
    report.phase='wait-for-continue';
    await poll(()=>page.evaluate(()=>{
      const el=document.querySelector('[data-testid="continue-interrupted-turn"]');
      return Boolean(el?.getClientRects().length&&!el.disabled);
    }),Date.now()+60000,'enabled continuation');
    report.enabledMs=Date.now()-start;
    assert.ok(observation.valid());
    assert.equal(report.posts,2);
    assert.equal(entries('turn/start').length,1);
    report.checks.noAutoSend=true;
    report.phase='explicit-continue';
    await page.click('continue-interrupted-turn');
    await page.wait('message-assistant',finished);
    assert.equal(report.posts,3);
    const continued=entries('turn/start')[1];
    assert.ok(continued?.row.ok&&continued.turn&&continued.turn!==original.turn&&continued.thread===original.thread);
    assert.equal(continued.input,'interrupted-recovery:'+resume.recovery.attemptId);
    assert.equal(await page.visibleCount('message-user',prompt),1);
    await page.wait('chat-message-input',draft);
    await page.wait('conversation-queue-row-'+queueId,queued);
    assert.deepEqual(await fileReceipt(path),receipt);
    report.checks.explicitRecovery=true;
    report.phase='explicit-queue';
    await page.click('resume-queue-button');
    await page.wait('message-assistant',queuedResult);
    await poll(async()=>!(await queueState(page)).length,Date.now()+12000,'queue settled');
    const turns=entries('turn/start');
    assert.ok(turns.length===3&&turns[2].row.ok&&turns[2].turn&&turns[2].thread===original.thread);
    assert.equal(turns[2].input,queueId);
    assert.equal(await page.visibleCount('conversation-queue-row-'+queueId),0);
    assert.equal(await page.visibleCount('message-user',queued),1);
    assert.equal(await page.visibleCount('message-user',prompt),1);
    assert.equal(await page.taskId(),task);
    await page.wait('chat-message-input',draft);
    assert.equal(report.posts,4);
    assert.equal(report.unexpectedRequests,0);
    assert.equal(entries('turn/interrupt').length,0);
    assert.ok(observation.valid());
    report.checks.explicitQueue=true;
    report.checks.draftPreserved=true;
  });
  assert.deepEqual(await fileReceipt(path),receipt);
  report.checks.noRepeatedWrite=true;
}
