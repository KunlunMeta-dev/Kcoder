import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerStdioClient, waitForStdioChildClose } from './app-server-stdio.mjs';
import { windowsToolWaitCases, verifyWindowsToolWaitEffects } from '../../integration/gateway/windows-tool-wait-combinations.mjs';
import { makeWindowsWorkspaceScale, untracedWindowsWorkspaceWrite, verifyWindowsWorkspaceScaleEffects } from './windows-workspace-scale-fixture.mjs';

const root=process.cwd(), state=join(root,'state');
let workspace=join(state,'workspace');
const profile=join(state,'profile'), scratch=join(state,'tmp');
const binary=join(root,'app','resources','bin','kcoder.exe');
const supervisor=join(root,'app','resources','bin','kcoder-process-supervisor.exe');
const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const cases=windowsToolWaitCases(workspace);
let modelRequestBudget=cases.length*2;
const fileChangedHookPath='/owned-file-changed';
const report={variant:'windows-tool-wait-combinations',passed:false,cases:[],requests:0,unexpectedRequests:0,processes:[]};
const pin=value=>createHash('sha256').update(value).digest('hex');
const span=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?Number((b-a).toFixed(3)):null;
let active,client,child,closing,provider,environment,stage='setup';
const rpc=async (method,params={})=>{
  const value=await client.request(method,params,16000);
  if(value.error) throw Object.assign(Error('RPC error'),{rpcMethod:method,rpcCode:value.error.code});
  return value.result;
};
async function waitFor(predicate,timeoutMs,reason){
  const end=performance.now()+timeoutMs;
  do { const value=await predicate(); if(value)return value; await delay(25); }
  while(performance.now()<end);
  throw Object.assign(Error('Fixture observation missing'),{reason});
}
async function server(){
  const service=createServer(async(req,res)=>{
    if(req.method==='HEAD'){res.writeHead(204).end();return;}
    if(req.method==='GET'&&req.url==='/v1/models'){
      res.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[{"id":"owned-windows-tools","object":"model"}]}');return;
    }
    try{
      if(report.fileChangedHooks&&req.method==='POST'&&req.url===fileChangedHookPath){
        assert.ok(active?.sample.action==='write');
        let body='';
        for await(const bytes of req){
          body+=bytes.toString();
          assert.ok(body.length<=32*1024);
        }
        const expectedFile=Object.keys(active.sample.written)[0];
        assert.ok(JSON.stringify(JSON.parse(body)).includes(expectedFile));
        report.fileChangedHooks.push(active.sample.id);
        res.writeHead(200,{'Content-Type':'application/json'}).end('{}');
        return;
      }
      assert.ok(active&&req.method==='POST'&&req.url==='/v1/chat/completions');
      report.requests++;
      assert.ok(report.requests<=modelRequestBudget);
      const parts=[];
      let size=0;
      for await(const bytes of req){
        size+=bytes.length;
        assert.ok(size<1024*1024);
        parts.push(bytes);
      }
      const body=JSON.parse(Buffer.concat(parts));
      assert.equal(body.model,'owned-windows-tools');
      const index=active.providerStage++;
      assert.ok(index<=1);
      let delta;
      if(index===0){
        active.modelOfferAt=performance.now();
        const names=(body.tools??[]).map(tool=>tool.function?.name).filter(Boolean);
        delta={role:'assistant',tool_calls:active.sample.calls.map((call,index)=>{
          const name=names.find(entry=>entry.toLowerCase()===call.tool);
          assert.ok(name,'Tool omitted from provided schema');
          return {index,id:active.ids[index],type:'function',function:{name,arguments:JSON.stringify(call.args)}};
        })};
      }else{
        active.followUpAt=performance.now();
        const messages=active.ids.map(id=>body.messages?.findLast(item=>item.role==='tool'&&item.tool_call_id===id));
        assert.ok(messages.every(Boolean),'Owned tool receipt missing');
        active.toolReceipts=messages.length;
        active.sample.checkRead?.(messages[0],body.messages);
        for(let i=0;i<messages.length;i++){
          const witness=active.sample.calls[i].witness;
          if(witness) assert.ok(JSON.stringify(messages[i].content).includes(witness));
        }
        if(active.sample.decision==='decline') {
          active.denialSeen=JSON.stringify(messages.at(-1).content).toLowerCase().includes('permission denied');
        }
        if(active.sample.expectedToolError) {
          active.expectedErrorObserved=JSON.stringify(messages.at(-1).content).toLowerCase().includes(active.sample.expectedToolError);
          assert.ok(active.expectedErrorObserved);
        }
        delta={role:'assistant',content:'OWNED_MATRIX_DONE_'+active.sample.id};
      }
      const frame=(data,reason)=>'data: '+JSON.stringify({id:'owned-matrix-'+report.requests,object:'chat.completion.chunk',
        created:1,model:body.model,choices:[{index:0,delta:data,finish_reason:reason}]})+'\n\n';
      res.writeHead(200,{'Content-Type':'text/event-stream'}).end(frame(delta,null)+frame({},index===0?'tool_calls':'stop')+'data: [DONE]\n\n');
    }catch(error){
      report.unexpectedRequests++;
      report.providerDiagnostic={case:active?.sample.id??null,stage:active?.providerStage??null,line:Number(error?.stack?.match(/(?:ordinary-runner|windows-tool-wait-worker)\.mjs:(\d+):/)?.[1]??0)};
      if(!res.headersSent)res.writeHead(400);
      res.end();
    }
  });
  await new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
  return service;
}
function observe(candidate){
  let out='',err='';
  candidate.stdout.on('data',chunk=>{
    out+=chunk.toString();
    if(out.length>2*1024*1024)out='';
    const lines=out.split(/\r?\n/);
    out=lines.pop();
    if(!active)return;
    for(const line of lines)try{
      const frame=JSON.parse(line),event=frame.params?.event,item=frame.params?.item,now=performance.now();
      if(frame.method==='approval/request')active.approvalRequestedAt??=now;
      if(event?.type==='tool_execution_started'&&active.byId[event.id])active.byId[event.id].started=now;
      if(frame.method==='item/started'&&active.byId[item?.id])active.byId[item.id].created=now;
      if(frame.method==='item/completed'&&active.byId[item?.id]){
        Object.assign(active.byId[item.id],{ended:now,status:item.status,isError:item.isError??null});
      }
    }catch{}
  });
  candidate.stderr.on('data',chunk=>{
    err+=chunk.toString();
    const lines=err.split(/\r?\n/);
    err=lines.pop().slice(-512);
    if(!active)return;
    for(const line of lines){
      if(!line.includes('kcoder::tool_timing')||active.phases.length>=40)continue;
      const phase=line.match(/\bphase="?([a-z_]+)"?/)?.[1];
      const us=Number(line.match(/\bphase_us=(\d+)/)?.[1]);
      const tool=line.match(/\btool="?([A-Za-z0-9_]+)"?/)?.[1]?.toLowerCase();
      const snapshotStage=line.match(/\bsnapshot_stage="?(before|after)"?/)?.[1];
      const snapshotPhase=line.match(/\bsnapshot_phase="?([a-z_]+)"?/)?.[1];
      if(phase&&Number.isFinite(us))active.phases.push({phase,us,...(tool?{tool}:{}),
        ...(snapshotStage&&snapshotPhase?{snapshotStage,snapshotPhase}:{})});
      const queueUs=Number(line.match(/\bqueue_us=(\d+)/)?.[1]);
      const dispatchUs=Number(line.match(/\bdispatch_us=(\d+)/)?.[1]);
      if(tool&&Number.isFinite(queueUs)&&Number.isFinite(dispatchUs))active.dispatch.push({tool,queueUs,dispatchUs});
      if(line.includes('tool_call_runtime')){
        const elapsed=Number(line.match(/\belapsed_us=(\d+)/)?.[1]);
        const result=line.match(/\boutcome="?([a-z_]+)"?/)?.[1];
        if(tool&&Number.isFinite(elapsed))active.invocations.push({tool,elapsedUs:elapsed,outcome:result});
      }
    }
  });
}
async function open(tag){
  child=spawn(binary,['--cwd',workspace,'--tool-profile','full','app-server'],{cwd:workspace,env:environment,
    windowsHide:true,stdio:['pipe','pipe','pipe']});
  closing=waitForStdioChildClose(child,150000,'owned Native tool matrix');
  void closing.catch(()=>{});
  client=new AppServerStdioClient('owned Native tool matrix',child,{notificationHistoryLimit:500});
  observe(child);
  await rpc('initialize',{protocolVersion:'2026-07-27',clientInfo:{name:'owned-tool-wait-combinations',version:'1'},
    capabilities:{experimental:{turnReceiptsV1:true,turnFileCaptureV1:true,approvalToolCallIdentityV1:true}}});
  child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
  report.processes.push({tag});
}
async function close(){
  if(!child)return;
  const handle=child;
  child=undefined;
  if(handle.exitCode===null&&handle.signalCode===null)handle.stdin.end();
  try{ await Promise.race([closing,delay(12000,undefined,{ref:false}).then(()=>{throw Error('Owned close timed out');})]); }
  catch{
    report.forcedCleanup=true;
    if(handle.exitCode===null&&handle.signalCode===null)handle.kill('SIGKILL');
    await waitForStdioChildClose(handle,10000,'owned Native cleanup');
  }
  report.processes.at(-1).exitCode=handle.exitCode;
  report.processes.at(-1).signal=handle.signalCode;
  client.closeReader();
}
async function runCase(threadId,sample){
  stage=sample.id;
  const ids=sample.calls.map((_,index)=>'owned-'+sample.id+'-'+index);
  active={sample,ids,providerStage:0,byId:Object.fromEntries(ids.map(id=>[id,{}])),phases:[],invocations:[],dispatch:[]};
  const clientMessageId='owned-tool-matrix-'+sample.id;
  const start=performance.now();
  const admission=await rpc('turn/start',{threadId,clientMessageId,input:[{type:'text',text:'Owned case '+sample.id}]});
  const afterAdmission=performance.now();
  const turnId=admission.turn.id;
  if(sample.decision){
    const approval=await waitFor(()=>client.pendingServerRequests().find(frame=>frame.method==='approval/request'&&frame.params?.toolCallId===ids.at(-1)),12000,'approval-request');
    active.approvalObservedAt=performance.now();
    if(!sample.workspaceSize)await delay(180);
    active.approvalRespondedAt=performance.now();
    await client.respond(approval.id,{decision:sample.decision});
  }
  if(sample.interruptOn){
    await waitFor(()=>access(join(workspace,sample.interruptOn)).then(()=>true,()=>false),9300,'owned-pre-stop-effect');
    active.stopRequestedAt=performance.now();
    await rpc('turn/interrupt',{threadId,turnId});
  }
  const terminal=await client.waitForNotification(frame=>frame.method==='turn/completed'&&frame.params?.threadId===threadId&&frame.params?.turn?.id===turnId,34000,'owned tool case terminal');
  const finished=performance.now();
  const status=terminal.params.turn.status;
  const ack=await waitFor(async()=>{
    const receipt=(await rpc('turn/receipt/read',{threadId,clientMessageId})).receipt;
    return receipt?.turnId===turnId&&receipt.status===status?receipt:null;
  },3000,'turn-receipt-persistence');
  if(sample.workspaceSize&&sample.traceExpected!==false)await waitFor(()=>active.invocations.some(item=>item.tool===sample.calls[0].tool),3000,'tool-runtime-timing');
  if(report.variant==='windows-workspace-scale-timing'&&sample.action==='write'&&sample.traceExpected!==false) {
    await waitFor(()=>active.phases.some(item=>item.snapshotStage==='after'&&item.snapshotPhase==='finalize'),3000,'snapshot-finalize-timing');
  }
  const record={case:sample.id,clientMessageId,turnId,status,receiptStatus:ack?.status,
    ...(sample.workspaceSize?{workspaceSize:sample.workspaceSize,action:sample.action}:{}),
    ...(sample.traceExpected===false?{traceExpected:false}:{}),
    promptDecision:sample.decision??null,approvalWaitMs:span(active.approvalObservedAt,active.approvalRespondedAt),
    modelReceiptFollowUp:active.toolReceipts??0,expectedToolError:active.expectedErrorObserved??null,
    offeredModelCalls:active.providerStage,submitToAcceptedMs:span(start,afterAdmission),turnMs:span(start,finished),
    stopToTerminalMs:span(active.stopRequestedAt,finished),capture:terminal.params.fileChangesCapture?.state??null,
    timing:active.phases,actualInvocations:active.invocations,nativeDispatch:active.dispatch,
    requestToModelOfferMs:span(start,active.modelOfferAt),followUpToTerminalMs:span(active.followUpAt,finished),
    denialSeen:active.denialSeen??null,tools:sample.calls.map((call,index)=>{
      const timestamps=active.byId[ids[index]];
      return {tool:call.tool,queueBeforeDispatchMs:span(timestamps.created,timestamps.started),
        modelOfferToDispatchMs:span(active.modelOfferAt,timestamps.started),
        dispatchThroughToolReceiptMs:span(timestamps.started,timestamps.ended),
        approvalResponseToToolReceiptMs:call.tool==='powershell'?span(active.approvalRespondedAt,timestamps.ended):null,
        endedBeforeCompletion:Boolean(timestamps.ended),dispatchObserved:Boolean(timestamps.started),
        status:timestamps.status??null,isError:timestamps.isError??null};
    })};
  report.cases.push(record);
  assert.equal(ack?.turnId,turnId);
  assert.equal(ack?.status,status);
  assert.equal(status,sample.interruptOn?'interrupted':'completed');
  assert.equal(client.pendingServerRequests().length,0);
  if(sample.decision)assert.ok(record.approvalWaitMs>=(sample.workspaceSize?0:150));
  else assert.equal(active.approvalRequestedAt,undefined);
  if(!sample.interruptOn){
    assert.equal(record.offeredModelCalls,2);
    assert.equal(record.modelReceiptFollowUp,sample.calls.length);
  }
  if(sample.decision==='decline'){
    assert.equal(record.tools.at(-1).status,'failed');
    assert.equal(record.denialSeen,true);
    assert.ok(!record.actualInvocations.some(item=>item.tool==='powershell'));
  }
  if(sample.interruptOn)assert.equal(record.offeredModelCalls,1);
  if(sample.expectedToolError)assert.equal(record.expectedToolError,true);
  if(sample.workspaceSize&&sample.traceExpected!==false)assert.ok(record.actualInvocations.some(item=>item.tool===sample.calls[0].tool&&item.outcome==='succeeded'));
  if(sample.traceExpected===false) {
    assert.equal(record.capture,'changed');
    assert.deepEqual(record.timing,[]);
    assert.deepEqual(record.actualInvocations,[]);
    assert.equal(record.tools[0].status,'completed');
  }
  active=undefined;
}

async function runLegacyMatrix(){
  await open('initial');
  const {thread}=await rpc('thread/start',{cwd:workspace});
  for(const sample of cases)await runCase(thread.id,sample);
  stage='reopen';
  const modelCount=report.requests;
  await close();
  await open('readback');
  const rejoined=await rpc('thread/resume',{threadId:thread.id});
  assert.equal(rejoined.thread.id,thread.id);
  for(const row of report.cases){
    const reread=(await rpc('turn/receipt/read',{threadId:thread.id,clientMessageId:row.clientMessageId})).receipt;
    assert.equal(reread?.turnId,row.turnId);
    assert.equal(reread?.status,row.status);
  }
  const history=JSON.stringify(await rpc('thread/read',{threadId:thread.id,includeTurns:true}));
  assert.ok(history.includes('Owned case read-after-stop'));
  assert.ok(history.includes('OWNED_MATRIX_DONE_read-after-stop'));
  await delay(6200);
  report.effects=await verifyWindowsToolWaitEffects(workspace,cases);
  assert.equal(report.requests,modelCount);
  report.sameReceiptsAfterNativeRestart=true;
  report.noModelReplay=true;
}

async function runWorkspaceScale(git, observeFileChanged) {
  stage='workspace-scale-preparation';
  const prepared=await makeWindowsWorkspaceScale({state,git,env:environment,profile});
  const inspectSnapshotStages=report.variant==='windows-workspace-scale-timing';
  const shortSamples=observeFileChanged||inspectSnapshotStages;
  const workspaces=shortSamples?prepared.map(scope=>({...scope,
    cases:scope.cases.filter(sample=>sample.action==='write').concat(scope.cases.slice(0,3))})):prepared;
  modelRequestBudget=workspaces.reduce((total,scope)=>total+scope.cases.length*2,inspectSnapshotStages?2:0);
  report.preparedWorkspaceSizes=workspaces.map(scope=>({size:scope.name,trackedFiles:scope.tracked,worktreeBytes:scope.bytes,preparationMs:scope.preparationMs}));
  report.workspaces=[];
  for(const scope of workspaces){
    workspace=scope.workspace;
    const summary={size:scope.name,trackedFiles:scope.tracked,worktreeBytes:scope.bytes,preparationMs:scope.preparationMs};
    report.workspaces.push(summary);
    stage=`${scope.name}-initialize`;
    const start=performance.now();
    await open(scope.name);
    summary.initializeMs=span(start,performance.now());
    // Each repeat gets an original thread so the Skill case loads instructions rather than reusing activation.
    for(const sample of scope.cases){
      stage=`${sample.id}-thread`;
      const {thread}=await rpc('thread/start',{cwd:workspace});
      await runCase(thread.id,sample);
    }
    stage=`${scope.name}-verify`;
    summary.effects=await verifyWindowsWorkspaceScaleEffects(scope);
    await close();
  }
  if(observeFileChanged){
    const writes=report.cases.filter(entry=>entry.action==='write');
    assert.deepEqual(report.fileChangedHooks,[...new Set(writes.map(entry=>entry.case))]);
    for(const entry of writes){
      assert.ok(entry.timing.some(item=>item.phase==='shell_snapshot_before'));
      assert.ok(entry.timing.some(item=>item.phase==='shell_snapshot_after'));
    }
  }
  if(inspectSnapshotStages) {
    for(const entry of report.cases){
      const stages=entry.timing.filter(item=>item.snapshotStage);
      if(entry.action==='write'){
        for(const name of ['before','after'])for(const phase of ['capture_total','input_inventory',
          'input_open','input_copy','git_tree','verify_inventory','verify_revisions']){
          assert.ok(stages.some(item=>item.snapshotStage===name&&item.snapshotPhase===phase));
        }
      }else assert.deepEqual(stages,[]);
    }
    stage='snapshot-timing-disabled';
    workspace=workspaces[0].workspace;
    environment.RUST_LOG='off';
    await open('timing-disabled');
    const {thread}=await rpc('thread/start',{cwd:workspace});
    const untraced=untracedWindowsWorkspaceWrite(workspaces[0].name);
    await runCase(thread.id,untraced);
    report.timingDisabledEffects=await verifyWindowsWorkspaceScaleEffects({workspace,cases:[untraced]});
    await close();
  }
  assert.equal(report.requests,modelRequestBudget);
}
try{
  assert.equal(process.platform,'win32');
  assert.equal(process.env.KCODER_E2E_ORDINARY_ROOT,root);
  assert.match(root,/^D:\\kcoder-installer-[a-f0-9-]{36}\\fixture$/i);
  const settings=JSON.parse(await readFile(join(root,'case.json'),'utf8'));
  const documentRead=settings.variant==='windows-document-read';
  const observeFileChanged=settings.variant==='windows-workspace-scale-hook';
  const scale=settings.variant==='windows-workspace-scale'||settings.variant==='windows-workspace-scale-timing'||observeFileChanged;
  if(scale||documentRead)report.variant=settings.variant;
  if(observeFileChanged)report.fileChangedHooks=[];
  assert.equal(pin(await readFile(binary)),settings.nativeSha256);
  assert.equal(pin(await readFile(supervisor)),settings.candidateSupervisorSha256);
  report.nativeSha256=settings.nativeSha256;
  const who=execFileSync(join(process.env.SystemRoot,'System32','whoami.exe'),['/groups','/fo','csv','/nh'],
    {encoding:'utf8',windowsHide:true,timeout:10000});
  report.ordinary=who.includes('"S-1-16-8192"');
  assert.ok(report.ordinary);
  await mkdir(state);
  execFileSync(ps,['-NoProfile','-NonInteractive','-File',join(root,'windows-state-directory.ps1'),'-StateDirectory',state,'-RunRoot',root],
    {windowsHide:true,timeout:12000});
  await Promise.all((scale?[profile,scratch]:[workspace,profile,scratch]).map(path=>mkdir(path)));
  if(!scale&&!documentRead){
    await writeFile(join(workspace,'source.txt'),'OWNED_SOURCE_TEXT\n',{flag:'wx'});
    await writeFile(join(workspace,'source-decline.txt'),'OWNED_DECLINE_SOURCE\n',{flag:'wx'});
    await writeFile(join(workspace,'source-allow.txt'),'OWNED_ALLOW_SOURCE\n',{flag:'wx'});
  }
  await writeFile(join(profile,'empty.gitconfig'),'[core]\n  autocrlf = false\n',{flag:'wx'});
  provider=await server();
  const endpoint='http://127.0.0.1:'+provider.address().port+'/v1';
  const git=join('C:\\Program Files','Git','cmd','git.exe');
  environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(SystemRoot|WINDIR|COMP?SPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|USERNAME|PROGRAMFILES)$/i.test(key)));
  Object.assign(environment,{PATH:[join('C:\\Program Files','Git','cmd'),join(process.env.SystemRoot,'System32')].join(delimiter),
    KCODER_HOME:profile,KCODER_CONFIG_DIR:profile,KCODER_STUDIO_DATA_DIR:profile,KCODER_CACHE_DIR:join(profile,'cache'),
    KCODER_PROCESS_SUPERVISOR_BIN:supervisor,KCODER_TRAINING_MODE:'false',KCODER_TRAINING_UPLOAD_URL:'disabled-for-test',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(profile,'empty.gitconfig'),RUST_LOG:'kcoder::tool_timing=debug',
    RUST_MIN_STACK:'16777216',TEMP:scratch,TMP:scratch,HOME:process.env.USERPROFILE,NO_PROXY:'127.0.0.1,localhost'});
  if(scale){
    const gitTemplate=join(scratch,'empty-git-template');
    await mkdir(gitTemplate);
    Object.assign(environment,{GIT_TEMPLATE_DIR:gitTemplate,GIT_TERMINAL_PROMPT:'0'});
  }
  await writeFile(join(profile,'settings.json'),JSON.stringify({active_provider:'owned',history_enabled:true,max_retries:0,
    permission_mode:'ask',permission_rules:[{tool:'read',action:'allow'},{tool:'glob',action:'allow'},...(scale?[{tool:'skill',action:'allow'}]:[])],session_memory:{enabled:false},auto_memory_enabled:false,auto_tool_memory_enabled:false,turn_file_changes:{enabled:true},
    ...(observeFileChanged?{hooks:{FileChanged:[{hooks:[{type:'http',url:'http://127.0.0.1:'+provider.address().port+fileChangedHookPath,timeout:5}]}]}}:{}),
    providers:{owned:{api_format:'openai_chat_completions',authentication:{mode:'none'},endpoint,no_proxy:true,discover_models:false,
      ...(documentRead?{capabilities:{text:true,tools:true,vision:true,reasoning:false,structured_output:true}}:{}),
      default_model:'owned-windows-tools',context_window_tokens:128000,max_output_tokens:8192,output_headroom_tokens:8192}}}),{flag:'wx'});
  if(documentRead){
    stage='document-preparation';
    const { windowsDocumentReadCases }=await import('./windows-document-read-fixture.mjs');
    const samples=await windowsDocumentReadCases({root,workspace,report});
    modelRequestBudget=samples.length*2;
    await open('document-read');
    for(const sample of samples){
      const {thread}=await rpc('thread/start',{cwd:workspace});
      await runCase(thread.id,sample);
    }
    stage='document-verification';
    assert.equal(report.requests,modelRequestBudget);
    for(const row of report.cases){
      const tool=row.tools[0];
      assert.equal(tool.status,row.case==='pdf-over'?'failed':'completed');
      assert.equal(tool.endedBeforeCompletion,true);
    }
    assert.ok(samples.every(sample=>report.readEvidence[sample.id]?.passed));
  }else if(scale){
    await runWorkspaceScale(git,observeFileChanged);
  }else{
    await runLegacyMatrix();
  }
  report.passed=true;
}catch(error){
  report.pendingApprovalCount=client?.pendingServerRequests()?.length??0;
  report.activeFailure=active&&{providerStage:active.providerStage,offeredTools:active.sample.calls.map(call=>call.tool), observedApproval:active.approvalRequestedAt!==undefined,toolReceipts:active.toolReceipts??0};
  report.failure={stage,name:error?.name,reason:error?.reason??null,rpcMethod:error?.rpcMethod??null,rpcCode:error?.rpcCode??null,
    timedOut:typeof error?.message==='string'&&/timed out|timeout/i.test(error.message),
    line:Number(error?.stack?.match(/(?:ordinary-runner|windows-tool-wait-worker|windows-tool-wait-combinations)\.mjs:(\d+):/)?.[1]??0)};
}finally{
  try{await close();}catch{report.closeUnconfirmed=true;}
  if(provider?.listening){provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
  report.passed&&=!report.closeUnconfirmed&&!report.forcedCleanup&&report.unexpectedRequests===0;
  await writeFile(join(root,'actor-result.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  process.exitCode=report.passed?0:1;
}
