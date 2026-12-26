import test from 'node:test';import assert from 'node:assert/strict';import {createRequire} from 'node:module';
const {gatewayStartupRecords}=createRequire(import.meta.url)('./windows-gateway-startup-records.cjs');
test('capability rejection keeps its exact gate and strips private or unknown reasons',()=>{
 const {capabilityUnavailableRecord,runtimeLifecycleRecords}=createRequire(import.meta.url)('./windows-gateway-startup-records.cjs');
 const group={event:'native_capability_unavailable',capability:'groupChatSetupV1',stage:'group_setup',reason:'GROUP_CHAT_WORKSPACE_UNTRUSTED'};
 const scope={event:group.event,capability:'integrationScopeV1',stage:'native_scope_capture',reason:'NATIVE_IDENTITY_CAPTURE_FAILED'};
 assert.deepEqual(capabilityUnavailableRecord({...group,path:'synthetic-private',error:'synthetic-secret'}),group);
 const digest='a'.repeat(64);
 assert.deepEqual(capabilityUnavailableRecord({...scope,reasonSha256:[digest],osError:5,raw:'synthetic-private'}),{...scope,reasonSha256:[digest],osError:5});
 for(const override of [{reason:'synthetic-secret'},{capability:'synthetic-private'},{stage:'native_scope_capture'},{event:'other'}])
  assert.equal(capabilityUnavailableRecord({...group,...override}),null);
 for(const override of [{reasonSha256:['synthetic-secret']},{reasonSha256:Array(7).fill(digest)},{osError:'synthetic-private'},{osError:2**40}])
  assert.deepEqual(capabilityUnavailableRecord({...scope,...override}),scope);
 assert.deepEqual(runtimeLifecycleRecords('[gateway] '+JSON.stringify(group)),[group]);
});
test('model admission diagnosis preserves only matching fixed stages and bounded hashes',()=>{
 const {capabilityUnavailableRecord}=createRequire(import.meta.url)('./windows-gateway-startup-records.cjs');
 const row={event:'native_capability_unavailable',capability:'groupChatRuntimeV1',stage:'provider',reason:'GROUP_CHAT_MODEL_CREDENTIAL_UNAVAILABLE'};
 const reasonSha256=['b'.repeat(64)];
 assert.deepEqual(capabilityUnavailableRecord({...row,reasonSha256,apiKey:'synthetic-private-key',provider:'synthetic-private-profile'}),{...row,reasonSha256});
 assert.equal(capabilityUnavailableRecord({...row,stage:'admission'}),null);
 assert.equal(capabilityUnavailableRecord({...row,reason:'synthetic-private-error'}),null);
 assert.deepEqual(capabilityUnavailableRecord({...row,reasonSha256:['synthetic-private-error']}),row);
 assert.deepEqual(capabilityUnavailableRecord({...row,reasonSha256:Array(7).fill(reasonSha256[0])}),row);
 assert.equal(capabilityUnavailableRecord({...row,stage:'__proto__'}),null);
});
test('runtime lifecycle evidence strips arbitrary fields and rejects unknown vocabulary',()=>{
 const {runtimeLifecycleRecords}=createRequire(import.meta.url)('./windows-gateway-startup-records.cjs');
 const row={event:'gateway_rpc_observed',method:'thread/start',stage:'forwarded',elapsedMs:2,password:'synthetic-secret',params:{text:'synthetic-private-body'}};
 const raw=[row,{...row,method:'synthetic-private-body'},{...row,stage:'synthetic-secret'},{...row,elapsedMs:-1}]
  .map(value=>'[gateway] [app-server] '+JSON.stringify(value)).join('\n');
 assert.deepEqual(runtimeLifecycleRecords(raw),[{event:row.event,method:row.method,stage:row.stage,elapsedMs:2}]);
 assert.equal(JSON.stringify(runtimeLifecycleRecords(raw)).includes('synthetic-'),false);
 assert.equal(runtimeLifecycleRecords(Array.from({length:300},()=>JSON.stringify(row)).join('\n')).length,256);
 const split=JSON.stringify(row).replace('forwarded','for[gateway] [app-server] warded');
 assert.deepEqual(runtimeLifecycleRecords(split),runtimeLifecycleRecords(JSON.stringify(row)));
});
test('Windows Gateway timings retain fixed metadata only, never original payloads',()=>{
 const raw='[gateway] '+JSON.stringify({event:'gateway-startup',phase:'office_resources',status:'completed',elapsedMs:21000,privateValue:'must not retain'})+'\nnot-json\n'+JSON.stringify({event:'gateway-startup',phase:'unknown-private-label',status:'started',elapsedMs:0});
 assert.deepEqual(gatewayStartupRecords(raw),[{phase:'office_resources',status:'completed',elapsedMs:21000}]);
});

test('Windows startup receipts preserve overlapping guard, module and login timings', () => {
 const phases=['device_guard_spawn','device_guard_ready','module_imports','desktop_login'];
 const records=phases.map((phase,elapsedMs)=>({phase,status:'completed',elapsedMs}));
 const raw=records.map(record=>'[gateway] '+JSON.stringify({event:'gateway-startup',...record,path:'synthetic-private-input'})).join('\n');
 assert.deepEqual(gatewayStartupRecords(raw),records);
});


test('desktop session cookie evidence neither reads nor serializes cookie values', () => {
 const {desktopSessionCookieMetadata}=createRequire(import.meta.url)('./windows-gateway-startup-records.cjs');
 const cookie={name:'kcoder_studio_session',domain:'127.0.0.1',path:'/',httpOnly:true,
  secure:false,session:true,sameSite:'Strict',expires:-1};
 Object.defineProperty(cookie,'value',{get(){throw Error('Secret value must not be read');},enumerable:true});
 const result=desktopSessionCookieMetadata([cookie,{name:'other',value:'unrelated-secret'}]);
 assert.deepEqual(result,{present:true,count:1,metadata:[{domain:'127.0.0.1',path:'/',httpOnly:true,
  secure:false,session:true,sameSite:'Strict',expires:null}]});
 assert.equal(JSON.stringify(result).includes('value'),false);
 assert.equal(JSON.stringify(result).includes('unrelated-secret'),false);
 assert.deepEqual(desktopSessionCookieMetadata([]),{present:false,count:0,metadata:[]});
});
