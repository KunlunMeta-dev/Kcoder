import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostExitObservation,hostExitSettings } from './windows-host-exit-recovery.mjs';

function setup(){
  const report={phase:'original',checks:{},posts:0,unexpectedRequests:0};
  const probe=createHostExitObservation(report);
  const frame=(requestId,payload,sent=true)=>probe.event({
    method:sent?'Network.webSocketFrameSent':'Network.webSocketFrameReceived',
    params:{requestId,response:{opcode:1,payloadData:JSON.stringify({id:1,...payload})}},
  });
  return {probe,report,frame};
}

test('observed source and recovery identities are isolated per socket and absent from receipts',()=>{
  const {probe,report,frame}=setup();
  frame('private-first',{method:'turn/start',params:{clientMessageId:'private-id-1',threadId:'private-thread'}});
  frame('private-second',{method:'thread/resume',params:{threadId:'private-thread'}});
  frame('private-second',{result:{thread:{id:'private-thread',cwd:'private-location'},
    interruptedTurnRecoveryV1:{reason:'hostExit',turnId:'private-turn',attemptId:'private-attempt'}}},false);
  frame('private-first',{result:{turn:{id:'private-turn'}}},false);
  assert.equal(probe.entries[0].turn,probe.entries[1].recovery.turnId);
  assert.equal(probe.entries[0].thread,probe.entries[1].thread);
  assert.ok(report.operations[1].hostExit);
  assert.ok(!JSON.stringify(report).includes('private'));
  assert.ok(probe.valid());
});

test('a duplicate pending identity or oversized frame makes the observation incomplete',()=>{
  for(const oversized of [true,false]){
    const {probe,frame}=setup();
    frame('pending',{method:'turn/start'});
    frame('pending',oversized?{method:'thread/read/indexed',body:'x'.repeat(1024*1024)}:{method:'turn/start'});
    assert.equal(probe.valid(),false);
  }
});

test('the isolated fixture grants just one relative write and no shell tools',()=>{
  const settings=hostExitSettings();
  assert.deepEqual(settings.allowed_tools,['write']);
  assert.deepEqual(settings.permission_rules,[{tool:'write',input_pattern:'file_path=owned-verified-exit.txt',action:'allow'}]);
  settings.allowed_tools.push('other');
  assert.deepEqual(hostExitSettings().allowed_tools,['write']);
});
