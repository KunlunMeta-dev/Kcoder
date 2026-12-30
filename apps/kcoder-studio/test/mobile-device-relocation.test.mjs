import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, lstat, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMobileDeviceAuth, verifyMobileDeviceAuthRelocation, verifyMobileDeviceAuthRelocationSource } from '../src/mobile-device-auth.js';
import { localRetentionRoute } from '../src/retention-device-revocation.js';

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'kcoder-device-relocation-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source'),finalTarget=join(root,'target'),identity='original-gateway';
  const auth=createMobileDeviceAuth({directory:source,identity}),paired=await auth.pair('original-phone');
  const retired=await auth.pair('revoked-phone');
  await auth.registerRetentionRoute({deviceId:retired.deviceId,authorizationGeneration:retired.authorizationGeneration,
    route:localRetentionRoute({targetId:'original-target',targetFingerprint:'a'.repeat(64),workspacePath:'/external-project'})});
  await auth.revoke(retired.deviceId);
  const sessions=await auth.browserSessions();await sessions.save('browser-original-cookie-01234567890123456789',
    {browserAdmin:true,expiresAt:Number.MAX_SAFE_INTEGER,allowedServerIds:new Set(['original-target'])});
  const gateway=await auth.getConnectionIdentity();
  await cp(source,finalTarget,{recursive:true});await chmod(join(finalTarget,'mobile-device-auth'),0o700);
  return {source,finalTarget,auth,paired,gateway,options:{source,finalTarget,identity,operationId:'original-operation',validateOffline:()=>{}}};
}

test('pairing owner keeps the original key, browser sessions, authEpoch and pending revocations byte for byte',async t=>{
  const f=await fixture(t),ledger=join(f.source,'mobile-device-auth/devices.json'),before=await readFile(ledger);
  const result=await verifyMobileDeviceAuthRelocation(f.options);
  assert.equal(result.gatewayId,f.gateway.gatewayId);
  assert.deepEqual(await readFile(ledger),before);
  assert.deepEqual(await readFile(join(f.finalTarget,'mobile-device-auth/devices.json')),before);
  const restarted=createMobileDeviceAuth({directory:f.finalTarget,identity:f.options.identity});
  assert.equal((await restarted.inspectAccessAuthorization(f.paired.accessToken)).authorizationGeneration,f.paired.authorizationGeneration);
  assert.equal((await restarted.pendingRetentionRevocations()).length,1);
  const sessions=await restarted.browserSessions();assert.ok(await sessions.restore('browser-original-cookie-01234567890123456789'));
  assert.deepEqual(await verifyMobileDeviceAuthRelocation(f.options),result);
});

test('missing original key and changed login namespace are rejected without key creation or ledger rewrites',async t=>{
  const f=await fixture(t),path=join(f.finalTarget,'mobile-device-auth/.key'),ledger=await readFile(join(f.finalTarget,'mobile-device-auth/devices.json'));
  await assert.rejects(verifyMobileDeviceAuthRelocation({...f.options,identity:'different-gateway'}),{reason:'relocation_store_missing'});
  assert.deepEqual(await readFile(join(f.finalTarget,'mobile-device-auth/devices.json')),ledger);
  await unlink(path);
  await assert.rejects(verifyMobileDeviceAuthRelocation(f.options),{reason:'relocation_store_missing'});
  await assert.rejects(lstat(path),{code:'ENOENT'});
});

test('a revoked source after copying cannot be treated as a verified old target',async t=>{
  const f=await fixture(t);await f.auth.revoke(f.paired.deviceId);
  await assert.rejects(verifyMobileDeviceAuthRelocation(f.options),{reason:'relocation_content_changed'});
  await assert.rejects(verifyMobileDeviceAuthRelocation({...f.options,validateOffline:undefined}),{reason:'relocation_authority_required'});
});

test('the real compatibility mutex blocks conversion while another store owner holds it',{skip:process.platform==='win32'},async t=>{
  const f=await fixture(t),info=await lstat(join(f.source,'mobile-device-auth'));
  const prefix=createHash('sha256').update(`local-file:${info.dev}:${info.ino}`).digest('hex').slice(0,8);
  const locker=createServer(socket=>socket.destroy());
  await new Promise((done,reject)=>{locker.once('error',reject);locker.listen({host:'127.0.0.1',port:49152+parseInt(prefix,16)%16384,exclusive:true},done);});
  t.after(()=>new Promise(done=>locker.close(done)));
  await assert.rejects(verifyMobileDeviceAuthRelocation(f.options),error=>error.status===503);
});

test('source preflight rejects corrupt original ledgers before copying and never creates a key',async t=>{
  const f=await fixture(t),ledger=join(f.source,'mobile-device-auth/devices.json'),key=join(f.source,'mobile-device-auth/.key');
  const before=await readFile(ledger),info=await lstat(ledger,{bigint:true});
  assert.equal((await verifyMobileDeviceAuthRelocationSource(f.options)).gatewayId,f.gateway.gatewayId);
  assert.deepEqual(await readFile(ledger),before);assert.equal((await lstat(ledger,{bigint:true})).mtimeNs,info.mtimeNs);
  await writeFile(ledger,'{"version":999}\n');
  await assert.rejects(verifyMobileDeviceAuthRelocationSource(f.options));
  assert.equal(await readFile(ledger,'utf8'),'{"version":999}\n');
  await unlink(key);await assert.rejects(verifyMobileDeviceAuthRelocationSource(f.options));
  await assert.rejects(lstat(key),{code:'ENOENT'});
});
