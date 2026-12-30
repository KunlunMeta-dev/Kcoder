import assert from 'node:assert/strict';
import test from 'node:test';
import { windowsInstallerFixtureParent, validateWindowsInstallerInputs, validateWindowsInstallerDirectoryTrust, validateWindowsInstallerUiResult, validateWindowsInstallerUpgradeMode, validateWindowsInstallerUpgradeResult } from './windows-installer-lifecycle.mjs';
import { suiteEnvironmentNames } from './runner-options.mjs';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { validateWindowsStorageOnlyResult } from './windows-installer-lifecycle.mjs';

test('storage installer handoff reads UTF-8 JSON independently of the Windows code page', () => {
 for (const name of ['windows-installer-user.ps1', 'windows-installer-session.ps1', 'windows-interactive-task.ps1',
   'windows-storage-native-dialog.ps1', 'windows-storage-owned-volume.ps1']) {
  const source=readFileSync(new URL(name,import.meta.url),'utf8');
  const reads=[...source.matchAll(/\bGet-Content\b([^|\r\n]*?)\|\s*ConvertFrom-Json\b/g)];
  assert.ok(reads.length>0,`${name} must retain its actual JSON handoff reads`);
  for(const read of reads)assert.match(read[1],/-Encoding\s+UTF8\b/i,`${name}: UTF-8 paths must not be decoded with the ANSI code page`);
 }
});

test('OS profile qualification and storage modes never require a personal baseline', async () => {
 const qualification={target:'owned-windows',profileQualificationOnly:true};
 assert.doesNotThrow(()=>validateWindowsInstallerInputs(qualification));
 assert.doesNotThrow(()=>validateWindowsInstallerInputs({...qualification,interactiveSession:5}));
 for(const interactiveSession of [0,-1,1.5,'5',NaN])assert.throws(()=>validateWindowsInstallerInputs({...qualification,interactiveSession}),/Explicit interactive session/);
 assert.throws(()=>validateWindowsInstallerInputs({interactiveSession:5}),/owned storage\/profile lane/);
 assert.equal(windowsInstallerFixtureParent(qualification),'C:\\ProgramData');
 for(const patch of [{installation:'C:\\Users\\personal\\AppData\\Local\\Programs\\Studio'},{installer:'/owned/setup.exe'},{storageOnly:true},{profileQualificationOnly:'1'}])
  assert.throws(()=>validateWindowsInstallerInputs({...qualification,...patch}));
 const {verifyWindowsInstallerMechanism}=await import('./windows-installer-lifecycle.mjs');
 await assert.rejects(verifyWindowsInstallerMechanism({}, {target:'owned-windows',storageOnly:true,installer:'/owned/setup.exe',node:'C:\\node.exe',probeSupervisor:'/owned/supervisor.exe'}),/externally pinned package/);
});

test('storage-only receipts require the same ordinary profile and real cold retention without model turns', () => {
 const sid='S-1-5-21-1-2-3-1008',commit='a'.repeat(40),sha='b'.repeat(64);
 const first={passed:true,actualInstalledElectron:true,actualNativeDialog:true,choice:'custom',modelCalls:0,observedTurnStarts:0,normalExit:{code:0,signal:null},releaseCommit:commit,buildIdentity:{build_commit:commit,build_dirty:false,executable_sha256:sha},selection:{dataRoot:'C:\\owned\\data',cacheRoot:'C:\\owned\\cache',revision:1}};
 const result={passed:true,verificationScope:'installed_storage_first_launch_and_same_version_replacement',modelCalls:0,personalBaselineRead:false,versionUpgrade:false,supervision:{helperClosed:true,exitAuthority:'original-supervisor-job-empty'},
  steps:['profileQualification','inspect','install','storageUI','install','storageRetained','storageRelocate','storageRelocatedRead','uninstall'].map(action=>({action,sid,isAdmin:false,ok:true,...(action==='profileQualification'?{profile:{realOsProfile:true,environmentOverridden:false,userInteractive:true}}:{})})),
  firstLaunch:first,cold:{...structuredClone(first),actualNativeDialog:false,exactSelectionRetained:true,localStorageRetained:true},
  relocation:{passed:true,operationId:'original-operation',originalWritersGone:true,oneShotGone:true,actualRestartObserved:true,restartedNormalQuit:true,sourceRetained:true,identityPreserved:true,observedTurnStarts:0},
  relocatedRead:{passed:true,observedTurnStarts:0,relocationRestored:{operationId:'original-operation',modelConfigurationRetained:true,logicalIdentityRetained:true,originalOriginRetained:true,persistentCookieRetained:true,actualUnsentDraftRetained:true,sourceRetained:true,actualNativeNewDirectoryWrite:true,historyRecordsRead:3,historicalAttachmentSha256:sha}}};
 const options={choice:'custom',expectedCommit:commit,expectedCliSha256:sha};
 assert.doesNotThrow(()=>validateWindowsStorageOnlyResult(result,options));
 const cached=structuredClone(result),nativeCommit='c'.repeat(40);
 for(const value of [cached.firstLaunch,cached.cold])value.buildIdentity.build_commit=nativeCommit;
 assert.doesNotThrow(()=>validateWindowsStorageOnlyResult(cached,{...options,expectedNativeCommit:nativeCommit}));
 assert.throws(()=>validateWindowsStorageOnlyResult(cached,options));
 cached.cold.releaseCommit=nativeCommit;
 assert.throws(()=>validateWindowsStorageOnlyResult(cached,{...options,expectedNativeCommit:nativeCommit}));
 const volumeOptions={...options,crossVolume:true};
 assert.throws(()=>validateWindowsStorageOnlyResult(result,volumeOptions),'An explicit cross-volume request cannot accept a same-volume receipt');
 const cross=structuredClone(result);cross.relocation.crossVolume=true;cross.relocatedRead.relocationRestored.crossVolume=true;
 cross.volume={passed:true,jobClosed:true,detached:{attached:false},selection:{qaSid:sid}};
 assert.doesNotThrow(()=>validateWindowsStorageOnlyResult(cross,volumeOptions));
 for(const mutate of [value=>{value.relocation.crossVolume=false},value=>{value.relocatedRead.relocationRestored.crossVolume=false},value=>{value.volume.passed=false},value=>{value.volume.jobClosed=false},value=>{value.volume.detached.attached=true},value=>{value.volume.selection.qaSid='peer'}]){
  const changed=structuredClone(cross);mutate(changed);assert.throws(()=>validateWindowsStorageOnlyResult(changed,volumeOptions));
 }
 for(const mutate of [value=>{value.steps[3].sid='peer'},value=>{value.steps[0].profile.environmentOverridden=true},value=>{value.steps[0].profile.userInteractive=false},value=>{delete value.steps[0].profile.userInteractive},value=>{value.cold.observedTurnStarts=1},value=>{value.cold.exactSelectionRetained=false},value=>{value.cold.buildIdentity.build_dirty=true},value=>{value.personalBaselineRead=true},value=>{value.versionUpgrade=true},value=>{value.supervision.helperClosed=false},value=>{value.relocation.oneShotGone=false},value=>{value.relocatedRead.relocationRestored.operationId='replacement-id'},value=>{value.relocatedRead.relocationRestored.persistentCookieRetained=false}]){
  const changed=structuredClone(result);mutate(changed);assert.throws(()=>validateWindowsStorageOnlyResult(changed,options));
 }
});
test('installation lifecycle requires an explicit Windows host and a personal read-only baseline',()=>{
 const good={target:'fixture@10.0.0.1',installation:'C:\\Users\\fixture\\AppData\\Local\\Programs\\kcoder-studio',installer:'/owned/old.exe'};
 assert.doesNotThrow(()=>validateWindowsInstallerInputs(good));
 for(const patch of [{target:'fixture@host;echo bad'},{installation:'C:\\Windows'},{installer:'/owned/app.asar'}])assert.throws(()=>validateWindowsInstallerInputs({...good,...patch}));
});
test('ordinary installed UI uses an owned common parent without traversing a personal AppData tree',()=>{
 assert.equal(windowsInstallerFixtureParent({exerciseUI:true}),'C:\\ProgramData');
 assert.equal(windowsInstallerFixtureParent({nativeComponents:true}),'C:\\ProgramData');
 assert.equal(windowsInstallerFixtureParent({minimalUninstallProbe:true}),'C:\\ProgramData');
 assert.equal(windowsInstallerFixtureParent({exerciseUI:true,probeVolume:'D'}),'D:\\');
 assert.equal(windowsInstallerFixtureParent({}),null);
 assert.throws(()=>windowsInstallerFixtureParent({probeVolume:'..'}));
});
test('a new installer cannot run without a frozen source commit and CLI digest',async()=>{
 const {verifyWindowsInstallerMechanism}=await import('./windows-installer-lifecycle.mjs');
 const options={target:'fixture@10.0.0.1',installation:'C:\\Users\\fixture\\AppData\\Local\\Programs\\kcoder-studio',installer:'/owned/old.exe',newInstaller:'/owned/new.exe',exerciseUI:true,node:'C:\\node.exe'};
 // Input rejection precedes reading package bytes, creating accounts or accepting secrets.
 await assert.rejects(verifyWindowsInstallerMechanism({},options),/frozen full source commit/);
 await assert.rejects(verifyWindowsInstallerMechanism({},{...options,expectedCommit:'d3b9e8876',expectedCliSha256:'a'.repeat(64)}),/frozen full source commit/);
 await assert.rejects(verifyWindowsInstallerMechanism({},{...options,expectedCommit:'a'.repeat(40),expectedCliSha256:'missing'}),/frozen full source commit/);
});

test('mechanism-only same-version upgrade is explicit and cannot claim UI or source certification',async()=>{
 const options={newInstaller:'/owned/new.exe',mechanismOnlyUpgrade:true};
 assert.equal(validateWindowsInstallerUpgradeMode(options),true);
 assert.equal(validateWindowsInstallerUpgradeMode({newInstaller:'/owned/new.exe',exerciseUI:true}),false);
 for(const patch of [{mechanismOnlyUpgrade:false},{mechanismOnlyUpgrade:'1'},{newInstaller:undefined},{newInstaller:'/owned/app.asar'},{exerciseUI:true},{smokeOnly:true},{directoryTrust:true}]){
  assert.throws(()=>validateWindowsInstallerUpgradeMode({...options,...patch}),/upgrade|Upgrade/);
 }
 const {verifyWindowsInstallerMechanism}=await import('./windows-installer-lifecycle.mjs');
 await assert.rejects(verifyWindowsInstallerMechanism({}, {target:'fixture@10.0.0.1',installation:'C:\\Users\\fixture\\AppData\\Local\\Programs\\kcoder-studio',installer:'/nonexistent/old.exe',...options}),{code:'ENOENT'});
});

test('mechanism-only receipt requires real old install, replacement and uninstall without a clean-build claim',()=>{
 const cliHash='b'.repeat(64);
 const install=label=>({action:'install',sid:'S-1-5-21-owned',installedCliVersion:'kcoder 1.0.0',installedResources:{'resources\\bin\\kcoder.exe':cliHash,'resources\\app.asar':label}});
 const result={passed:true,upgraded:true,mechanismOnly:true,verificationScope:'nsis_mechanism',directoryTrust:'not_requested',ui:[],buildIdentity:null,buildIdentityProbeOwner:'not_requested',steps:[{action:'inspect'},install('old'),install('new'),{action:'uninstall'}]};
 const options={mechanismOnlyUpgrade:true,oldSha256:'a'.repeat(64),newSha256:'c'.repeat(64),expectedCliSha256:cliHash};
 assert.doesNotThrow(()=>validateWindowsInstallerUpgradeResult(result,options));
 // Identical installer bytes can also exercise actual same-version replacement.
 const same=structuredClone(result);same.steps[2].installedResources={...same.steps[1].installedResources};
 assert.doesNotThrow(()=>validateWindowsInstallerUpgradeResult(same,{...options,newSha256:options.oldSha256}));
 for(const change of [value=>{value.steps.splice(2,1)},value=>{value.steps[2].sid='foreign'},value=>{value.ui=[{label:'fake'}]},value=>{value.verificationScope='installed_ui'},value=>{value.buildIdentity={build_dirty:false}},value=>{value.buildIdentityProbeOwner='ui-profile-owner'},value=>{value.steps[2].installedResources['resources\\bin\\kcoder.exe']='d'.repeat(64)}]){
  const changed=structuredClone(result);change(changed);assert.throws(()=>validateWindowsInstallerUpgradeResult(changed,options));
 }
 const full={...structuredClone(result),mechanismOnly:false,buildIdentity:{build_commit:'e'.repeat(40),build_dirty:false,executable_sha256:cliHash}};
 assert.doesNotThrow(()=>validateWindowsInstallerUpgradeResult(full,{...options,mechanismOnlyUpgrade:false,expectedCommit:'e'.repeat(40)}));
 full.buildIdentity.build_dirty=true;
 assert.throws(()=>validateWindowsInstallerUpgradeResult(full,{...options,mechanismOnlyUpgrade:false,expectedCommit:'e'.repeat(40)}),/frozen clean build/);
});

test('session keeps explicit mechanism replacement outside the installed UI branch',()=>{
 const session=readFileSync(new URL('./windows-installer-session.ps1',import.meta.url),'utf8');
 const replacement=session.indexOf("if($request.mechanismOnlyUpgrade){Run-OwnedUserAction 'install'");
 assert.ok(replacement>session.indexOf("Run-OwnedUserAction 'install' (Join-Path $RunRoot 'old.exe')"));
 assert.ok(replacement<session.indexOf('if($request.exerciseUI) {'));
 assert.ok(session.indexOf("Run-OwnedUserAction 'uninstall'",replacement)>replacement);
 const user=readFileSync(new URL('./windows-installer-user.ps1',import.meta.url),'utf8');
 assert.ok(user.includes("if($buildIdentity.build_dirty -ne $false){throw 'Installed CLI was built from a dirty source tree'}"));
 const suite=readFileSync(new URL('../../integration/gateway/windows-installer-lifecycle.integration.mjs',import.meta.url),'utf8');
 assert.match(suite, /mechanismOnlyUpgrade:\s*(?:process\.)?env\.KCODER_E2E_WINDOWS_INSTALLER_MECHANISM_UPGRADE\s*===\s*'1'/);
});

test('extra directory trust is opt-in only for the original full upgrade lifecycle',()=>{
 const full={exerciseUI:true,newInstaller:'/owned/new.exe'};
 assert.equal(validateWindowsInstallerDirectoryTrust(full),false);
 assert.equal(validateWindowsInstallerDirectoryTrust({...full,directoryTrust:true}),true);
 for(const patch of [{exerciseUI:false},{smokeOnly:true},{newInstaller:undefined},{directoryTrust:'1'}]){
  assert.throws(()=>validateWindowsInstallerDirectoryTrust({...full,directoryTrust:true,...patch}),/Directory trust/);
 }
 const flag='KCODER_E2E_WINDOWS_INSTALLER_DIRECTORY_TRUST';
 assert.ok(suiteEnvironmentNames('../integration/gateway/windows-installer-lifecycle.integration.mjs').includes(flag));
 for(const suite of ['../integration/gateway/windows-migration.integration.mjs','../integration/gateway/windows-cross-host-source.integration.mjs','suites/browser/migration.e2e.mjs'])assert.equal(suiteEnvironmentNames(suite).includes(flag),false);
});

test('core upgrade results retain both restoration stages without claiming directory trust',()=>{
 const core={passed:true,actualInstalledResources:true,historyRestored:true,modelBodyRetained:true,themeRetained:true,targetRetained:true,pluginRetained:true,pluginHookExecuted:true,directoryTrust:'not_requested'};
 const result={steps:[{action:'install',sid:'ordinary'}],directoryTrust:'not_requested',ui:[{label:'seed',sid:'ordinary',isAdmin:false,result:{passed:true,directoryTrust:'not_requested'}},...['restored','restarted'].map(label=>({label,sid:'ordinary',isAdmin:false,result:{...core}}))]};
 const options={exerciseUI:true};
 assert.doesNotThrow(()=>validateWindowsInstallerUiResult(result,options));
 for(const change of [
  value=>{value.directoryTrust='verified'},
  value=>{value.ui[1].result.directoryTrust='verified'},
  value=>{value.ui[1].result.windowsDirectoryTrustVerified=true},
  value=>{value.ui.pop()},
  value=>{value.ui[1].sid='peer'},
  value=>{value.ui[1].isAdmin=true},
  ...['actualInstalledResources','historyRestored','modelBodyRetained','themeRetained','targetRetained','pluginRetained','pluginHookExecuted'].map(fact=>value=>{value.ui[2].result[fact]=false}),
 ]){
  const changed=structuredClone(result);change(changed);
  assert.throws(()=>validateWindowsInstallerUiResult(changed,options));
 }
 const requested=structuredClone(result);requested.directoryTrust='verified';
 for(const item of requested.ui.slice(1)){item.result.directoryTrust='verified';item.result.windowsDirectoryTrustVerified=true}
 assert.doesNotThrow(()=>validateWindowsInstallerUiResult(requested,{exerciseUI:true,directoryTrust:true}));
 delete requested.ui[2].result.windowsDirectoryTrustVerified;
 assert.throws(()=>validateWindowsInstallerUiResult(requested,{exerciseUI:true,directoryTrust:true}));
});

test('existing smoke results keep their own smaller scope and never claim directory trust',()=>{
 const result={steps:[{action:'install',sid:'ordinary'}],directoryTrust:'not_requested',ui:['seed','restored'].map(label=>({label,sid:'ordinary',isAdmin:false,result:{passed:true,smokeOnly:true,directoryTrust:'not_requested'}}))};
 assert.doesNotThrow(()=>validateWindowsInstallerUiResult(result,{exerciseUI:true,smokeOnly:true}));
 assert.throws(()=>validateWindowsInstallerUiResult(result,{exerciseUI:true}));
});

test('installed probe arguments separate current capability checks from explicit directory trust',()=>{
 const source=readFileSync(new URL('./windows-studio-ui-probe.cjs',import.meta.url),'utf8');
 const end=source.indexOf('const lifecycleModelUrl');assert.ok(end>0);
 const flags=argv=>runInNewContext(source.slice(0,end)+'\n({lifecycleCurrentFeatures,lifecycleDirectoryTrust,lifecycleSmoke})',{
  require:createRequire(import.meta.url),process:{argv:['node','probe.cjs',...argv]},
 });
 const core=['--direct-install','--lifecycle-verify','--lifecycle-current-features'];
 assert.equal(flags(core).lifecycleCurrentFeatures,true);
 assert.equal(flags(core).lifecycleDirectoryTrust,false);
 assert.equal(flags([...core,'--lifecycle-directory-trust']).lifecycleDirectoryTrust,true);
 assert.equal(flags([...core,'--lifecycle-smoke']).lifecycleSmoke,true);
 for(const missing of core)assert.throws(()=>flags([...core.filter(flag=>flag!==missing),'--lifecycle-directory-trust']),/Directory trust/);
 assert.throws(()=>flags([...core,'--lifecycle-directory-trust','--lifecycle-smoke']),/Directory trust/);
});

test('actual Windows cleanup rejects a wrong owner and removes only owned readonly files', {
 skip: process.env.KCODER_E2E_WINDOWS_CLEANUP_PROBE !== '1',
}, async () => {
 const { randomUUID, randomBytes } = await import('node:crypto');
 const { readFile } = await import('node:fs/promises');
 const { runE2E } = await import('./run-context.mjs');
 const { windowsSshInvocation } = await import('./windows-ssh-auth.mjs');
 const target = process.env.KCODER_E2E_WINDOWS_SSH_TARGET;
 assert.match(target || '', /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+$/);
 const owner = randomUUID(), username = 'kc_e2e_' + randomBytes(4).toString('hex');
 const source = await readFile(new URL('./windows-installer-cleanup.ps1', import.meta.url), 'utf8');
 await runE2E(import.meta.url, { testId: 'windows-installer-owned-readonly-cleanup', tier: 'manual-live',
  modelPolicy: 'actual owned Windows temporary files only; no installer, account creation, personal data or model',
 }, async context => {
  const requests = new Map();
  const prepare = cleanupOnly => {
   const script = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$request=[Console]::In.ReadToEnd()|ConvertFrom-Json;$root=Join-Path ([IO.Path]::GetTempPath()) ('kcoder-installer-'+$request.owner);$cleanup=[ScriptBlock]::Create($request.source);if($request.cleanupOnly){if(Test-Path -LiteralPath $root){& $cleanup -RunRoot $root -Owner $request.owner -Username $request.username};exit};if(Test-Path -LiteralPath $root){throw 'Owned fixture collision'};if(Get-LocalUser -Name $request.username -ErrorAction SilentlyContinue){throw 'Fixture account name collision'};[void][IO.Directory]::CreateDirectory($root);[IO.File]::WriteAllText((Join-Path $root '.owner.json'),(@{owner=$request.owner;username=$request.username}|ConvertTo-Json -Compress));$file=Join-Path $root 'readonly-fixture.txt';[IO.File]::WriteAllText($file,'Owned readonly cleanup fixture');[IO.File]::SetAttributes($file,[IO.FileAttributes]::ReadOnly);$rejected=$false;try{& $cleanup -RunRoot $root -Owner ([Guid]::NewGuid().ToString()) -Username $request.username}catch{$rejected=$true};if(!$rejected -or !(Test-Path -LiteralPath $file)){throw 'Wrong owner changed fixture'};$result=& $cleanup -RunRoot $root -Owner $request.owner -Username $request.username;$facts=$result|ConvertFrom-Json;if(!$facts.cleaned -or $facts.readOnlyFilesCleared -ne 1 -or (Test-Path -LiteralPath $root)){throw 'Readonly cleanup incomplete'};@{wrongOwnerRejected=$true;readOnlyFilesCleared=$facts.readOnlyFilesCleared;directoryAbsent=$true;accountCreated=$false}|ConvertTo-Json -Compress`;
   const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, 'powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
   const input = JSON.stringify({ owner, username, source, cleanupOnly });
   return ownedStdinInvocation(context, windowsSshInvocation(context, 'ssh', args, target), input);
  };
  for (const cleanupOnly of [false, true]) requests.set(cleanupOnly, prepare(cleanupOnly));
  const execute = (cleanupOnly) => new Promise((resolve, reject) => {
   const spec = requests.get(cleanupOnly);
   const child = cleanupOnly
    ? context.spawnCleanupOwned('windows-readonly-cleanup-reconcile', spec.command, spec.args, { ...spec.options, stdin: 'pipe', signal: AbortSignal.timeout(30000) })
    : context.spawnOwned('windows-readonly-cleanup-probe', spec.command, spec.args, { ...spec.options, stdin: 'pipe', signal: AbortSignal.timeout(30000) });
   let stdout = '', stderr = '';
   child.stdout.on('data', bytes => { stdout += bytes; });
   child.stderr.on('data', bytes => { stderr += bytes; });
   child.once('error', reject);
   child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(Error(`Windows owned cleanup probe exited ${code}: ${context.redactText(stderr.slice(-4000))}`)));
   if (spec.input !== undefined) child.stdin.end(spec.input);
  });
  context.addCleanup('reconcile exact readonly fixture root', () => execute(true));
  const facts = JSON.parse(await execute(false));
  assert.deepEqual(facts, { wrongOwnerRejected: true, readOnlyFilesCleared: 1, directoryAbsent: true, accountCreated: false });
  await context.writeArtifactJson('windows-readonly-cleanup.json', facts);
  return facts;
 });
});


test('Windows component parent probe keeps explicit input scope before creating any account', async () => {
 const {verifyWindowsNativeComponents} = await import('./windows-installer-lifecycle.mjs');
 const owned = {target:'fixture@host', installation:'C:\\Users\\fixture\\AppData\\Local\\Programs\\kcoder-studio',
  probeCli:'/owned/cli.exe', probeSupervisor:'/owned/supervisor.exe', sdkArchive:'/owned/channel.zip', node:'C:\\node.exe'};
 for (const patch of [{exerciseUI:true}, {newInstaller:'/owned/setup.exe'}, {smokeOnly:true}, {minimalUninstallProbe:true}, {node:undefined}, {sdkArchive:undefined}])
  await assert.rejects(verifyWindowsNativeComponents({}, {...owned,...patch}), /Native component probe scope conflict|Upgrade requires/);
 const flags = suiteEnvironmentNames('../integration/gateway/windows-native-components.integration.mjs');
 for (const flag of ['KCODER_E2E_WINDOWS_NATIVE_COMPONENTS','KCODER_E2E_WINDOWS_NATIVE_CLI','KCODER_E2E_WINDOWS_NATIVE_SUPERVISOR','KCODER_E2E_WINDOWS_CHANNEL_SOURCE_ARCHIVE']) {
  assert.ok(flags.includes(flag));
  assert.equal(suiteEnvironmentNames('suites/gateway/auth.e2e.mjs').includes(flag),false);
 }
});

test('ordinary Chromium native acceptance cannot claim UI or use a peer/admin result',async()=>{
 const {validateWindowsBrowserProfileNativeResult}=await import('./windows-installer-lifecycle.mjs');
 const result={passed:true,verificationScope:'actual_native_windows_components',steps:[{action:'nativeComponents',sid:'original-owner',probe:{passed:true,verificationScope:'ordinary_windows_actual_chromium_native_profile_consumer',sid:'original-owner',isAdmin:false,summary:{passed:1,failed:0,ignored:0},modelCalls:0,studioUi:false,appServerCrash:false,nativeObservation:{defaultProductionProfile:true,chromiumDefaultKeyPolicy:true,passwordStoreOverride:false}}}]};
 assert.doesNotThrow(()=>validateWindowsBrowserProfileNativeResult(result));
 for(const patch of [{sid:'peer'},{isAdmin:true},{passed:false},{studioUi:true},{appServerCrash:true},{summary:{passed:1,failed:0,ignored:1}}]){
  const changed=structuredClone(result);Object.assign(changed.steps[0].probe,patch);
  assert.throws(()=>validateWindowsBrowserProfileNativeResult(changed));
 }
});


test('retired ordinary Office installer modes are rejected before host provisioning', async () => {
 const {validateWindowsInstallerOfficeMode,verifyWindowsInstallerMechanism}=await import('./windows-installer-lifecycle.mjs');
 assert.equal(validateWindowsInstallerOfficeMode({}),false);
 assert.equal(validateWindowsInstallerOfficeMode({officeNative:false}),false);
 for(const mode of ['officeNative','officeUpgradeOnly','officeFreshInstallOnly']) {
  const options={[mode]:true,exerciseUI:true,newInstaller:'/owned/final.exe'};
  assert.throws(()=>validateWindowsInstallerOfficeMode(options),/Office.*retired/);
  await assert.rejects(verifyWindowsInstallerMechanism({}, {...options,target:'fixture@10.0.0.1',
   installation:'C:\\Users\\fixture\\AppData\\Local\\Programs\\kcoder-studio',installer:'/owned/old.exe'}),/Office.*retired/);
 }
});

test('legacy Office result validation retains exact owner and completed byte receipts',async()=>{
 const {validateWindowsInstalledOfficeResult}=await import('./windows-installer-lifecycle.mjs');
 const office={passed:true,actualInstalledElectron:true,actualNativeOfficeGeneration:true,actualArtifactCollection:true,nativeDownloadStatus:'completed',nativeDialogInvoked:true,bytes:300000,sha256:'a'.repeat(64),attachmentChunkReads:[{offset:0,length:262144}],controlledProviderRequests:3,additionalDownloadProviderRequests:0,externalModelCalls:0,platformCalls:0,qualityClaim:false};
 const result={steps:[{action:'install',sid:'owned-user'},{action:'officeUI',sid:'owned-user'}],office:{result:office}};
 assert.doesNotThrow(()=>validateWindowsInstalledOfficeResult(result,true));
 for(const key of ['nativeDownloadStatus','actualInstalledElectron','nativeDialogInvoked','sha256','qualityClaim']){
  const bad=structuredClone(result);bad.office.result[key]=key==='nativeDownloadStatus'?'download_requested':key==='sha256'?'missing':key==='qualityClaim'?true:false;
  assert.throws(()=>validateWindowsInstalledOfficeResult(bad,true));
 }
 const foreign=structuredClone(result);foreign.steps[1].sid='peer';assert.throws(()=>validateWindowsInstalledOfficeResult(foreign,true));
});


test('serialized browser history seed owns its websocket without Node globals', async()=>{
 const source=readFileSync(new URL('./windows-studio-ui-probe.cjs',import.meta.url),'utf8');
 const start=source.indexOf('async function seedProjectHistory(');
 const end=source.indexOf('\n(async () => {',start);
 assert.ok(start>=0&&end>start);
 const sockets=[];
 class BrowserSocket extends EventTarget {
  constructor(){super();sockets.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
  send(text){const request=JSON.parse(text);const result=request.method==='plugin/install'?{plugin:{id:'owned-plugin'}}:{};
   queueMicrotask(()=>{const event=new Event('message');event.data=JSON.stringify({id:request.id,result});this.dispatchEvent(event);});}
  close(){this.dispatchEvent(new Event('close'));}
 }
 const result=await runInNewContext('('+source.slice(start,end)+')(undefined,false,"owned-plugin")',{
  URL,location:{href:'http://127.0.0.1:12345/',protocol:'http:'},
  document:{querySelector(){return {content:'synthetic-csrf'};}},WebSocket:BrowserSocket,setTimeout,clearTimeout,
 });
 assert.equal(result,'owned-plugin');assert.equal(sockets.length,1);
});

test('retained Windows target probe negotiates the selected target and retains only structured startup facts', async()=>{
 const source=readFileSync(new URL('./windows-studio-ui-probe.cjs',import.meta.url),'utf8');
 const start=source.indexOf('async function seedProjectHistory(');
 const end=source.indexOf('\n(async () => {',start);
 const probe='('+source.slice(start,end)+')(undefined,false,null,options)';
 const options={targetId:'retained-target',workspace:'D:/Owned Workspace'};
 for (const fails of [false,true]) {
  const methods=[];
  let closed=false;
  class BrowserSocket extends EventTarget {
   constructor(value){
    super();
    assert.equal(value.searchParams.get('server'),options.targetId);
    assert.equal(value.searchParams.get('workspace'),options.workspace);
    queueMicrotask(()=>this.dispatchEvent(new Event('open')));
   }
   send(text){
    const request=JSON.parse(text);
    methods.push(request.method);
    const response=fails?{id:request.id,error:{code:-32000,message:'raw detail',
      data:{startupDiagnostic:{code:'native_startup_failed',phase:'initialize',exitCode:1,raw:'private'}}}}:
      {id:request.id,result:request.method==='thread/list'?{threads:[],completeness:'complete'}:{}};
    queueMicrotask(()=>{const event=new Event('message');event.data=JSON.stringify(response);this.dispatchEvent(event);});
   }
   close(){closed=true;this.dispatchEvent(new Event('close'));}
  }
  const result=await runInNewContext(probe,{URL,options,
   location:{href:'http://127.0.0.1:12345/',protocol:'http:'},
   document:{querySelector(){return {content:'synthetic-csrf'};}},
   WebSocket:BrowserSocket,setTimeout,clearTimeout});
  assert.equal(result.readable,!fails);
  assert.equal(result.initialized,!fails);
  assert.equal(result.completeness,fails?undefined:'complete');
  assert.deepEqual(methods,fails?['initialize']:['initialize','thread/list']);
  assert.equal(closed,true);
  assert.deepEqual(result.startup?{...result.startup}:undefined,
   fails?{code:'native_startup_failed',phase:'initialize',exitCode:1}:undefined);
 }
});

test('installed Windows alias handover holds and releases the original conversation before switching', async () => {
 const source = readFileSync(new URL('./windows-studio-ui-probe.cjs', import.meta.url), 'utf8');
 const start = source.indexOf('async function verifyRetainedWorkspace(');
 const end = source.indexOf('\n(async () => {', start);
 assert.ok(start >= 0 && end > start);
 const script = `${source.slice(start, end)}\nseedProjectHistory('', false, null, options, verifyRetainedWorkspace)`;
 const origin = 'http://127.0.0.1:12345', workspace = 'D:/Owned Upgrade', threadId = 'original-session';

 async function run({ phase, sourceTargetId = 'local', targetId = 'upgrade-target', statuses, resumedId = threadId, detached = true }) {
  const operations = [], sockets = [];
  let attached = false;
  class BrowserSocket extends EventTarget {
   static CLOSED = 3;
   readyState = 0;
   constructor(url) {
    super();
    this.target = url.searchParams.get('server');
    assert.equal(url.searchParams.get('workspace'), workspace);
    assert.equal(url.searchParams.get('token'), 'owned-token');
    sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
   }
   send(text) {
    const { id, method, params } = JSON.parse(text);
    operations.push(`${this.target}:${method}`);
    let result, error;
    if (method === 'initialize') {
     if (phase === 'busy' && this.target === targetId) {
      assert.equal(attached, true);
      error = { data: { startupDiagnostic: { code: 'workspace_runtime_busy', phase: 'initialize', exitCode: 1, raw: 'private' } } };
     } else result = { capabilities: { experimental: { connectivityV1: true, integrationScopeV1: true } } };
    } else if (method === 'thread/list') {
     assert.equal(params.allowPartial, true);
     result = { threads: [{ id: threadId }], completeness: 'complete', issueCount: 0 };
    } else {
     assert.equal(params.threadId, threadId);
     if (method === 'thread/resume') result = { thread: { id: resumedId } };
     else if (method === 'gateway/thread/attach') { attached = true; result = { changed: true }; }
     else if (method === 'gateway/thread/detach') { attached = false; result = { changed: detached }; }
     else assert.fail(`Unexpected fixture RPC ${method}`);
    }
    const event = new Event('message'); event.data = JSON.stringify({ id, result, error });
    queueMicrotask(() => this.dispatchEvent(event));
   }
   close() {
    queueMicrotask(() => { this.readyState = BrowserSocket.CLOSED; this.dispatchEvent(new Event('close')); });
   }
  }
  const options = { origin, workspace, threadId, phase, sourceTargetId, targetId };
  const fetch = async (url, request) => {
   if (url === '/') return new Response('<meta name="kcoder-rpc-token" content="owned-token">', { headers: { 'content-type': 'text/html' } });
   assert.equal(url, '/api/startup/local-workspace-handover');
   assert.equal(request.method, 'POST');
   assert.deepEqual(JSON.parse(request.body), { sourceTargetId, destinationTargetId: targetId });
   assert.equal(attached, phase === 'busy');
   operations.push('handover');
   const status = statuses.shift();
   const state = { 409: 'busy', 200: 'ready', 503: 'unknown' }[status];
   return new Response(JSON.stringify({ status: state, destinationTargetId: targetId }), { status });
  };
  const result = await runInNewContext(script, { URL, AbortSignal, options, fetch, WebSocket: BrowserSocket, setTimeout, clearTimeout,
   location: new URL(phase === 'ready' ? '/api/servers' : '/', origin),
   document: { querySelector: () => phase === 'ready' ? null : { content: 'owned-token' } },
   DOMParser: class { parseFromString(html) { assert.match(html, /kcoder-rpc-token/); return { querySelector: () => ({ content: 'owned-token' }) }; } },
  }).finally(() => { assert.ok(sockets.every(ws => ws.readyState === BrowserSocket.CLOSED)); });
  return { result, operations };
 }

 const busy = await run({ phase: 'busy', statuses: [409] });
 assert.deepEqual(busy.operations, ['local:initialize', 'local:thread/list', 'local:thread/resume', 'local:gateway/thread/attach',
  'upgrade-target:initialize', 'handover', 'local:gateway/thread/detach']);
 assert.equal(busy.result.sourceAttached, true);
 assert.equal(busy.result.sourceDetached, true);
 assert.equal(busy.result.ownedSocketsClosed, true);
 assert.equal(busy.result.handover.state, 'busy');
 assert.deepEqual({ ...busy.result.destination.startup }, { code: 'workspace_runtime_busy', phase: 'initialize', exitCode: 1 });
 assert.equal((await run({ phase: 'busy', statuses: [409], detached: false })).result.sourceDetached, false);
 await assert.rejects(run({ phase: 'busy', statuses: [], resumedId: 'foreign-session' }), /did not resume the original session/);

 const moved = await run({ phase: 'ready', statuses: [409, 200] });
 assert.deepEqual(moved.operations, ['handover', 'handover', 'upgrade-target:initialize', 'upgrade-target:thread/list']);
 assert.equal(moved.result.destination.completeness, 'complete');
 assert.equal(moved.result.destination.originalHistoryListed, true);
 assert.equal(moved.result.ownedSocketsClosed, true);
 const restored = await run({ phase: 'ready', sourceTargetId: 'upgrade-target', targetId: 'local', statuses: [200] });
 assert.equal(restored.result.handover.destinationTargetId, 'local');
 assert.equal(restored.result.destination.originalHistoryListed, true);
 const unknown = await run({ phase: 'ready', statuses: [503] });
 assert.deepEqual(unknown.operations, ['handover']);
 assert.equal(unknown.result.handover.state, 'unknown');
 assert.equal(unknown.result.destination, null);
});

test('installer desktop rejects zero and wrong interactive sessions before owning resources', {skip:process.platform!=='win32'}, async()=>{
 const {runE2E,waitFor}=await import('./run-context.mjs');
 const {lstat,mkdtemp,realpath,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {fileURLToPath}=await import('node:url');
 await runE2E(import.meta.url,{testId:'windows-installer-desktop-session-guards',tier:'full-integration',
  modelPolicy:'Compile the existing C# owner and reject invalid sessions before creating a station, desktop, account or GUI.'},async context=>{
  // Keep the owned C# compiler path within the legacy CodeDOM path limit.
  const compilerBase=await realpath(tmpdir());
  const temporary=await mkdtemp(join(compilerBase,'kc-inst-'));
  const identity=await lstat(temporary,{bigint:true});
  context.addCleanup('remove owned installer compiler scratch',async()=>{
   const current=await lstat(temporary,{bigint:true});
   assert.ok(current.isDirectory()&&!current.isSymbolicLink()&&current.dev===identity.dev&&current.ino===identity.ino);
   assert.equal(await realpath(tmpdir()),compilerBase);
   await rm(temporary,{recursive:true});
  });
  const source=fileURLToPath(new URL('./windows-installer-desktop.cs',import.meta.url)).replaceAll("'","''");
  const script=`$ErrorActionPreference='Stop';Add-Type -Path '${source}';
$original=[KcoderInstallerDesktop].GetConstructor([type[]]@([string],[string],[string]))
$interactive=[KcoderInstallerDesktop].GetConstructor([type[]]@([string],[string],[string],[uint32]))
if($null -eq $original -or $null -eq $interactive){throw 'Installer constructor compatibility changed'}
$actual=[Diagnostics.Process]::GetCurrentProcess().SessionId;$wrong=1;if($actual -eq 1){$wrong=2}
foreach($case in @(@{session=0;type=[ArgumentOutOfRangeException]},@{session=$wrong;type=[InvalidOperationException]})){
 $rejected=$false
 try{[KcoderInstallerDesktop]::new('00000000-0000-4000-8000-000000000001','S-1-5-21-1-2-3-1001','S-1-5-21-1-2-3-1002',[uint32]$case.session)|Out-Null}
 catch{$errorValue=$_.Exception;while($errorValue.InnerException){$errorValue=$errorValue.InnerException};if(!$case.type.IsInstanceOfType($errorValue)){throw};$rejected=$true}
 if(!$rejected){throw 'Invalid interactive session was accepted'}
}
@{compiled=$true;originalConstructor=$true;zeroSessionRejected=$true;wrongSessionRejected=$true}|ConvertTo-Json -Compress`;
  const compiler=context.spawnOwned('installer-desktop-guard-compiler',
   join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
   ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
   {env:context.isolatedEnvironment({TEMP:temporary,TMP:temporary})});
  let output='',closed,spawnError;
  compiler.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
  compiler.once('error',error=>{spawnError=error;});
  compiler.once('close',(code,signal)=>{closed={code,signal};});
  const terminal=await waitFor(()=>{
   if(spawnError)throw spawnError;
   return closed;
  },60000,'owned PowerShell installer desktop validation',50,context.abortSignal);
  assert.deepEqual(terminal,{code:0,signal:null});
  const result=JSON.parse(output.trim());
  assert.deepEqual(result,{compiled:true,originalConstructor:true,zeroSessionRejected:true,wrongSessionRejected:true});
  return result;
 });
});
