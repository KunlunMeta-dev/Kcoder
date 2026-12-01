import test from 'node:test';
import assert from 'node:assert/strict';
import { windowsSshInvocation } from './windows-ssh-auth.mjs';
import { isAbsolute } from 'node:path';
test('Windows password auth is scoped, redacted and absent from argv', () => {
 const secrets=[];const context={registerSecret:value=>secrets.push(value),isolatedEnvironment:value=>value};
 const spec=windowsSshInvocation(context,'ssh',['-o','BatchMode=yes','user@host','whoami'],'user@host','fixture-secret');
 assert.equal(spec.command,'sshpass');assert.ok(spec.args.includes('BatchMode=no'));
 assert.ok(!JSON.stringify(spec.args).includes('fixture-secret'));assert.deepEqual(secrets,['fixture-secret']);
 assert.equal(spec.options.env.SSHPASS,'fixture-secret');
 const native=windowsSshInvocation(context,'ssh',['-o','BatchMode=yes','user@host'],'user@host',null);
 context.registerSecret=()=>{throw new Error('context is finishing');};
 context.isolatedEnvironment=()=>{throw new Error('context is finishing');};
 assert.equal(windowsSshInvocation(context,'ssh',['user@host','cleanup'],'user@host','fixture-secret').options.env.SSHPASS,'fixture-secret');
 assert.throws(()=>windowsSshInvocation(context,'ssh',['other@host'],'user@host','fixture-secret'),/explicit target/);
 assert.equal(process.platform==='win32'?isAbsolute(native.command):native.command==='ssh',true);
});

test('key authentication retains argv while using an absolute Windows OpenSSH executable', () => {
 for(const command of ['ssh','scp']){
  const args=command==='ssh'?['user@host','whoami']:['owned.txt','user@host:owned.txt'];
  const spec=windowsSshInvocation({isolatedEnvironment:env=>env},command,args,'user@host',null);
  assert.deepEqual(spec.args,args);
  if(process.platform==='win32')assert.equal(spec.options.env.ProgramData,process.env.ProgramData);
  else assert.deepEqual(spec.options,{});
  if(process.platform==='win32')assert.match(spec.command,new RegExp(`System32[\\\\/]OpenSSH[\\\\/]${command}\\.exe$`,'i'));
  else assert.equal(spec.command,command);
 }
});

test('operator SSH credentials are opt-in references without changing fixture data profiles', {
 skip: process.platform !== 'win32',
}, () => {
 const previous=process.env.KCODER_E2E_WINDOWS_SSH_OPERATOR_PROFILE;
 try{
  process.env.KCODER_E2E_WINDOWS_SSH_OPERATOR_PROFILE='1';
  const context={isolatedEnvironment:env=>env};
  const spec=windowsSshInvocation(context,'ssh',['owned@host'],'owned@host',null);
  assert.equal(spec.options.env.USERPROFILE,process.env.USERPROFILE);
  assert.equal(spec.options.env.HOME,process.env.USERPROFILE);
  context.isolatedEnvironment=()=>{throw Error('finishing');};
  assert.equal(windowsSshInvocation(context,'ssh',['owned@host'],'owned@host',null).options.env,spec.options.env);
 }finally{
  if(previous===undefined)delete process.env.KCODER_E2E_WINDOWS_SSH_OPERATOR_PROFILE;
  else process.env.KCODER_E2E_WINDOWS_SSH_OPERATOR_PROFILE=previous;
 }
});
