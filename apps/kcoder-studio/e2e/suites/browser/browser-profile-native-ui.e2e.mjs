import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import {runE2E,requireExecutable,waitFor} from '../../harness/run-context.mjs';
import {startGateway} from '../../harness/gateway.mjs';
import {startChromium} from '../../harness/chromium.mjs';
import {startFixtureSite} from '../../harness/fixture-site.mjs';
import {materializeWorkspace} from '../../harness/workspace-fixture.mjs';
import {startMigrationNoInferenceFixture,assertNoMigrationInference} from '../../harness/migration-no-inference.mjs';
import {assertRendererBuildFresh} from '../../harness/renderer-build.mjs';
await assertRendererBuildFresh();
await runE2E(import.meta.url,{testId:'browser-account-native-ui-handoff',tier:'full-integration',modelPolicy:'model-independent actual authenticated UI/Gateway/Native Chromium account and handoff flow; no model or real website login'},async context=>{
 const binary=await requireExecutable(process.env.KCODER_E2E_KCODER_BIN,'explicit current Native');
 const digest=createHash('sha256').update(await readFile(binary)).digest('hex');assert.equal(digest,process.env.KCODER_E2E_KCODER_BIN_SHA256);assert.equal((await stat(binary)).nlink,1);
 const chromium=await requireExecutable(process.env.KCODER_E2E_CHROMIUM_BIN,'explicit installed Chromium');
 const noInference=await startMigrationNoInferenceFixture(context);
 const {path:workspace}=await materializeWorkspace(context,'minimal');
 const settings=await context.writeStateJson('profile/settings.json',{active_provider:'fixture',providers:{fixture:{api_format:'openai_chat_completions',authentication:{mode:'none'},endpoint:noInference.baseUrl,default_model:'not-called',context_window_tokens:128000,output_headroom_tokens:512,max_output_tokens:512,no_proxy:true}},max_tokens:512,max_retries:0,memory:{observer_mode:'disabled',structured_enabled:false,legacy_prompt_enabled:false},session_memory:{enabled:false}});
 const servers=await context.writeStateJson('servers.json',[{id:'local',label:'Owned browser accounts',transport:'local',command:binary,workspace,settingsFile:settings,profile:'fixture',chromiumBin:chromium,chromiumNoSandbox:process.env.KCODER_E2E_CHROMIUM_NO_SANDBOX==='1'}]);
 const continuity = process.env.KCODER_E2E_VARIANT_ID === 'profile-continuity';
 const site=await startFixtureSite(context,{title:'Owned browser profile target',marker:'PROFILE_NATIVE_UI',profileContinuity:continuity});
 const openGateway = label => startGateway(context,{label,workspace,serversFile:servers,kcoderBin:binary,auth:true,passEnv:['KCODER_TARGET_DIR'],env:{KCODER_CONFIG_DIR:context.pathInState('profile'),KCODER_TRAINING_MODE:'false'}});
 const gateway = await openGateway('gateway');
 const browser=await startChromium(context);const page=await browser.newPage({viewport:{width:1440,height:960}});context.addCleanup('close profile UI page',()=>page.close());
 const methods=[];const resizes=[];const errors=[];page.on('pageerror',error=>errors.push(error.message));page.on('websocket',socket=>socket.on('framesent',frame=>{try{const value=JSON.parse(String(frame.payload));if(String(value.method).startsWith('browser/')||String(value.method).startsWith('integrations/browserProfiles/'))methods.push(value.method);if(value.method==='browser/action'&&value.params?.action==='resize')resizes.push({width:value.params.width,height:value.params.height});}catch{}}));
 async function openPanel(gateway) {
  await page.goto(gateway.baseUrl,{waitUntil:'domcontentloaded'});await page.locator('input[name="token"]').fill(gateway.authToken);await Promise.all([page.waitForURL(url=>!url.pathname.startsWith('/login')),page.locator('button[type="submit"]').click()]);
  await page.getByTestId('desktop-sidebar').waitFor();
  await page.getByTestId('toggle-right-workspace-panel-button').click();await page.getByTestId('right-workspace-browser-option').click();
  await page.getByTestId('workspace-browser-panel').waitFor();
 }
 try {
  await openPanel(gateway);
  await page.getByRole('button',{name:'浏览器账户',exact:true}).click();const dialog=page.getByTestId('browser-account-dialog');await dialog.waitFor();
  await dialog.getByText('添加浏览器账户',{exact:true}).click();await dialog.getByLabel('名称',{exact:true}).fill('业务资料账户');await dialog.getByLabel('账户标签（可选）').fill('独立测试登录');await dialog.getByRole('button',{name:'保存账户',exact:true}).click();
  const account=dialog.getByTestId('browser-account-list').getByRole('button').filter({hasText:'业务资料账户'});await account.waitFor();assert.equal(methods.filter(value=>value==='browser/start').length,0,'saving metadata cannot start browser');await account.click();await dialog.waitFor({state:'hidden'});
  const address=page.getByTestId('workspace-browser-url-input');await address.fill(continuity ? site.url+'profile-board' : site.url);await address.press('Enter');
  const verifyTheme = async (load, expected) => {
    if (!continuity) return;
    await waitFor(() => site.themeLoads.length >= load, 20_000, 'profile board scripts and subresources', 50, context.abortSignal);
    assert.equal(site.themeLoads[load - 1], expected);
    await page.waitForFunction(returning => {
      const surface = document.querySelector('[data-testid="kcoder-remote-browser-surface"]');
      if (!surface?.complete || surface.dataset.frameReady !== 'true' || surface.naturalHeight < 60) return false;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(surface, 40, 40, 1, 1, 0, 0, 1, 1);
      const pixel = ctx.getImageData(0, 0, 1, 1).data;
      const expected = returning ? [34, 172, 85] : [46, 87, 202];
      return expected.every((value, i) => Math.abs(pixel[i] - value) < 20);
    }, expected === 'returning', { timeout: 15_000 });
  };
  await verifyTheme(1, 'fresh');
  await page.getByTestId('kcoder-remote-browser-surface').waitFor({state:'visible',timeout:30000});
  await page.waitForFunction(()=>{const surface=document.querySelector('[data-testid="kcoder-remote-browser-surface"]');return surface?.dataset.frameReady==='true'&&surface.complete&&surface.naturalWidth>0;});
  // Include the panel's existing 600ms post-open layout compensation in each observation.
  await page.waitForTimeout(750);const beforeHideResizes=resizes.length;const beforeHideSurface=await page.getByTestId('kcoder-remote-browser-surface').evaluate(node=>({rect:node.getBoundingClientRect().toJSON(),width:node.naturalWidth,height:node.naturalHeight}));
  await page.getByTestId('toggle-right-workspace-panel-button').click();await page.getByTestId('kcoder-remote-browser-surface').waitFor({state:'hidden'});await page.waitForTimeout(750);
  await context.writeArtifactJson('browser-hidden-viewport-observation.json',{beforeHideResizes,afterHideResizes:resizes.length,resizes});
  assert.equal(resizes.length,beforeHideResizes,'hiding the panel must not resize the live browser to placeholder bounds');
  await page.getByTestId('toggle-right-workspace-panel-button').click();await page.getByTestId('kcoder-remote-browser-surface').waitFor({state:'visible'});await page.waitForTimeout(750);
  await context.writeArtifactJson('browser-return-viewport-observation.json',{beforeHideResizes,afterReturnResizes:resizes.length,resizes,beforeHideSurface,afterReturnSurface:await page.getByTestId('kcoder-remote-browser-surface').evaluate(node=>({rect:node.getBoundingClientRect().toJSON(),width:node.naturalWidth,height:node.naturalHeight}))});
  assert.equal(resizes.length,beforeHideResizes,'returning to the same panel must preserve the live browser viewport');
  await page.waitForFunction(()=>{const surface=document.querySelector('[data-testid="kcoder-remote-browser-surface"]');return surface?.dataset.frameReady==='true'&&surface.complete&&surface.naturalWidth>0;});
  await page.getByTestId('workspace-browser-control-status').filter({hasText:'自动化控制'}).waitFor();
  await page.getByTestId('workspace-browser-handoff').click();await page.getByTestId('workspace-browser-control-status').filter({hasText:'你正在接管'}).waitFor();
  await page.getByTestId('workspace-browser-handoff').click();await page.getByTestId('workspace-browser-control-status').filter({hasText:'自动化控制'}).waitFor();
  assert.equal(methods.filter(value=>value==='browser/profile/handoff').length,2);
  await page.screenshot({path:context.pathInArtifacts('browser-profile-native-ui.png')});
  await page.getByRole('button',{name:'浏览器账户',exact:true}).click();await dialog.getByRole('button',{name:'临时会话',exact:true}).click();await dialog.waitFor({state:'hidden'});
  await page.getByTestId('kcoder-remote-browser-surface').waitFor({state:'visible'});assert.equal(await page.getByTestId('workspace-browser-handoff').count(),0);
  await page.waitForFunction(()=>{const surface=document.querySelector('[data-testid="kcoder-remote-browser-surface"]');return surface?.dataset.frameReady==='true'&&surface.complete&&surface.naturalWidth>0;});
  assert.equal(methods.filter(value=>value==='browser/close').length,1,'account switch confirms original browser close');
  if (continuity) {
    await verifyTheme(2, 'fresh');
    for (const [offset, named] of [true, false].entries()) {
      await page.getByRole('button',{name:'浏览器账户',exact:true}).click();
      await (named ? account : dialog.getByRole('button',{name:'临时会话',exact:true})).click();
      await dialog.waitFor({state:'hidden'});
      await verifyTheme(3 + offset, named ? 'returning' : 'fresh');
    }
    // Leave the named account closed before ending this instance. The next
    // client uses a new Gateway origin, browser session and Native process.
    await page.goto('about:blank');
    await context.stopOwned('gateway');
    const reopened = await openGateway('gateway-profile-reopened');
    await openPanel(reopened);
    await page.getByRole('button',{name:'浏览器账户',exact:true}).click();
    await account.click();
    await dialog.waitFor({state:'hidden'});
    await address.fill(site.url+'profile-board');
    await address.press('Enter');
    await verifyTheme(5, 'returning');
    await page.getByTestId('workspace-browser-handoff').waitFor();
    assert.deepEqual(site.themeLoads, ['fresh','fresh','returning','fresh','returning']);
    const launches = methods.filter(value=>value==='browser/start').length;
    const closes = methods.filter(value=>value==='browser/close').length;
    assert.equal(launches, 5);
    assert.equal(closes, 3);
    await context.writeArtifactJson('profile-themes.json', {
      launches, closes, gatewayRestarts:1, state:site.themeLoads, required:['stylesheet','module','svg','iframe','fetch','cookie','localStorage','decodedPixels'],
    });
  }
  const traffic=assertNoMigrationInference(noInference.requests,'browser account UI creates no model task');assert.deepEqual(errors,[]);
  await context.writeArtifactJson('browser-profile-native-ui-evidence.json',{nativeSha256:digest,methods,resizes,hiddenAndReturnExtraResizes:0,modelInferenceRequests:traffic.inferenceRequests,normalPrewarmRequests:traffic.connectivityRequests,explicitSaveNoLaunch:true,actualHandoffRoundTrip:true,explicitSwitch:true,profileFrameDecoded:true,temporaryFrameDecoded:true,websiteLogins:0});
  return {actualNativeUI:true,profileSelection:true,handoff:true,modelInferenceRequests:0,websiteLogins:0};
 }catch(error){await context.writeArtifactJson('failure-shape.json',{pathname:new URL(page.url()).pathname,methods,errors,surfaces:await page.locator('[data-testid=kcoder-remote-browser-surface]').evaluateAll(nodes=>nodes.map(node=>({style:node.getAttribute('style'),rect:node.getBoundingClientRect().toJSON(),connected:node.dataset.connection,frameReady:node.dataset.frameReady}))),overlays:await page.locator('[role=dialog],[aria-modal=true],[data-embedded-browser-occlusion]').evaluateAll(nodes=>nodes.map(node=>({tag:node.tagName,role:node.getAttribute('role'),hidden:node.getAttribute('aria-hidden'),rect:node.getBoundingClientRect().toJSON()}))),testIds:await page.locator('[data-testid]').evaluateAll(nodes=>[...new Set(nodes.map(node=>node.getAttribute('data-testid')))])});await page.screenshot({path:context.pathInArtifacts('failure.png'),mask:[page.locator('input[name="token"]')]}).catch(()=>{});throw error;}
});
