import { exerciseUnifiedCodeSchedule } from './automation-unified-code-cycle.mjs';
import { openScheduledTaskRecords } from '../../harness/automation-navigation.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runE2E, repoRoot } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { startChromium } from '../../harness/chromium.mjs';
import { openPageGatewayRpc, closeRpcAndWait } from '../../harness/rpc.mjs';
import { startMigrationNoInferenceFixture, assertNoMigrationInference } from '../../harness/migration-no-inference.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
await assertRendererBuildFresh();
await runE2E(import.meta.url, { testId:process.env.KCODER_E2E_AUTOMATION_UNIFIED_CODE_ONLY==='1'?'unified-native-scheduled-code-saved-v1-draft-inbox':'personal-period-budget-preview-and-existing-subscription', tier:'full-integration',
  retainSuccessEvidence:true,retainSuccessLogs:true,
  modelPolicy:'model-independent real browser and native profile; no model request is permitted' }, async context => {
  if(process.env.KCODER_E2E_AUTOMATION_UNIFIED_CODE_ONLY==='1')return exerciseUnifiedCodeSchedule(context);
  const noInference=await startMigrationNoInferenceFixture(context);const requests=noInference.requests;
  const {path:workspace}=await materializeWorkspace(context,'minimal');
  const settingsFile=await context.writeStateJson('profile/settings.json',{active_provider:'fixture',providers:{fixture:{api_format:'openai_chat_completions',authentication:{mode:'none'},endpoint:noInference.baseUrl,default_model:'never-called',context_window_tokens:128000,output_headroom_tokens:512,max_output_tokens:512,no_proxy:true}},max_tokens:512,max_retries:0,
    integrations:{knowledge:{business_automation_enabled:true}},memory:{observer_mode:'disabled',structured_enabled:false,legacy_prompt_enabled:false},session_memory:{enabled:false}});
  const binary=process.env.KCODER_E2E_KCODER_BIN||resolve(repoRoot,'target/debug/kcoder');
  const validation=context.spawnOwned('period-settings-validation',binary,['--cwd',workspace,'--settings-file',settingsFile,'config','validate'],{env:{KCODER_CONFIG_DIR:context.pathInState('profile')}});
  const [validationCode]=await once(validation,'exit');assert.equal(validationCode,0,'the actual loader must validate this isolated profile before starting the browser');
  const serversFile=await context.writeStateJson('servers.json',[{id:'local',label:'Owned period budget',transport:'local',command:binary,workspace,settingsFile,profile:'fixture'}]);
  const gateway=await startGateway(context,{workspace,serversFile,kcoderBin:binary,auth:true,env:{KCODER_CONFIG_DIR:context.pathInState('profile'),KCODER_TRAINING_MODE:'false'}});
  const chromium=await startChromium(context);const page=await chromium.newPage({viewport:{width:1280,height:900}});
  const deletionCalls = [];
  page.on('websocket', socket => {
    const outstanding = new Map();
    socket.on('framesent', ({ payload }) => {
      try {
        const message = JSON.parse(payload);
        for (let value = message, depth = 0; value && depth < 4; value = value.params, depth++) {
          if (value.method !== 'integrations/automation/removeSubscription') continue;
          const call = { expectedRevision: value.params?.expectedRevision };
          deletionCalls.push(call);
          outstanding.set(message.id, call);
        }
      } catch { /* Ignore non-RPC frames. */ }
    });
    socket.on('framereceived', ({ payload }) => {
      try {
        const message = JSON.parse(payload);
        const call = outstanding.get(message.id);
        if (!call) return;
        outstanding.delete(message.id);
        call.status = message.result?.status;
        call.code = message.result?.error?.code ?? message.error?.data?.code ?? message.error?.code;
      } catch { /* Ignore non-RPC frames. */ }
    });
  });
  try {
    await page.goto(gateway.baseUrl,{waitUntil:'domcontentloaded'});await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([page.waitForURL(url=>!url.pathname.startsWith('/login')),page.locator('button[type="submit"]').click()]);
    const connectObserver = async label => {
      const connection = await openPageGatewayRpc(context, page, gateway, label);
      const initialized = await connection.request('initialize', {
        protocolVersion: '2026-07-27', clientInfo: { name: 'owned-period-ui', version: '1' },
        capabilities: { experimental: { integrationScopeV1: true, automationTemplatesV1: true, automationPeriodBudgetsV1: true, workflowCanvasV1: true } },
      });
      assert.equal(initialized.capabilities.experimental.automationPeriodBudgetsV1, true);
      return connection;
    };
    let rpc = await connectObserver('close owned period control RPC');
    const created=await rpc.request('workflow/create',{title:'Owned budget Code workflow'});
    const defined = await rpc.request('workflow/update', {
      id: created.id, expectedRevision: created.revision, title: created.title,
      inputSchema: { type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'integer', default: 7 } } },
    });
    const changed=await rpc.request('workflow/upsertNode',{id:created.id,expectedRevision:defined.revision,node:{id:'calculate',title:'Deterministic Code',kind:'code',config:{code:{source:'return {verified:true,total:input.value*2};',timeoutMs:500}}}});
    const saved=await rpc.request('workflow/save',{id:created.id,expectedRevision:changed.revision});assert.equal(saved.savedVersion,1);

    await page.getByTestId('automations-button').click();
    await page.getByTestId('automation-tab-settings').click();
    await page.getByTestId('scheduled-task-kind').selectOption('workflow');
    const choice = page.getByTestId('scheduled-workflow-choice');
    const selected = JSON.stringify([saved.id, 1]);
    await choice.locator(`option[value='${selected}']`).waitFor({ state: 'attached' });
    await choice.selectOption(selected);
    const panel = page.getByTestId('scheduled-tasks-panel');
    let scope=await rpc.request('integrations/scope/read',{});
    const read=async method=>{const result=await rpc.request(`integrations/automation/${method}`,{contractVersion:'parallel-v1',requestId:randomUUID(),scope,timeoutMs:10000,payload:{}});assert.equal(result.status,'completed');return result.result.page.items;};
    const invoke=async(method,payload,revision)=>{const result=await rpc.request(`integrations/automation/${method}`,{contractVersion:'parallel-v1',requestId:randomUUID(),scope,timeoutMs:10000,payload,...(revision===undefined?{}:{operationId:randomUUID(),expectedRevision:String(revision)})});assert.equal(result.status,'completed',`${method}: ${result.error?.code}`);return result.result;};
    const noBudgetControls=async()=>{for(const id of ['subscription-tokens','subscription-runtime','period-budget-enabled','period-budget-calls','period-budget-seconds','period-budget-tokens','period-budget-observation','existing-period-budget'])assert.equal(await page.getByTestId(id).count(),0,`${id} must not be exposed by the scheduled-task UI`);};
    assert.equal((await read('listSubscriptions')).length,0);
    await panel.getByTestId('automation-title').fill('Owned explicit period budget');
    await panel.getByTestId('automation-kind').click();
    await panel.getByTestId('automation-kind-interval').click();
    await panel.getByTestId('automation-interval').fill('3600');
    await noBudgetControls();
    await page.waitForFunction(() => /\d{1,2}:\d{2}/.test(document.querySelector('[data-testid="automation-preview"]')?.textContent ?? ''));
    await noBudgetControls();
    assert.equal((await read('listSubscriptions')).length,0,'preview cannot create a subscription');assert.equal((await read('listAutomationRuns')).length,0);
    await closeRpcAndWait(rpc, 'close control RPC before scheduling can restart the runtime');
    await panel.getByTestId('automation-confirm').check();
    await panel.getByTestId('automation-create').click();
    const row=page.getByTestId('subscription-row').filter({hasText:'Owned explicit period budget'});await row.waitFor();
    rpc = await connectObserver('close owned period control RPC after scheduling');
    scope = await rpc.request('integrations/scope/read', {});
    const createdSubscription=(await read('listSubscriptions'))[0];
    assert.equal(createdSubscription.draft.maximumTokens,1000000);assert.equal(createdSubscription.draft.maximumRuntimeSeconds,300);
    assert.ok(createdSubscription.draft.periodBudget==null,'normal UI creation does not invent a period budget');
    // Public API compatibility preparation only: preserve the legacy persisted
    // period contract without reintroducing its removed configuration controls.
    const budgetedDraft={...createdSubscription.draft,periodBudget:{windowSeconds:3600,maximumTokens:5000,maximumModelCalls:8}};
    const preview=await invoke('previewSubscription',{draft:budgetedDraft,consentRef:'owned-legacy-period-preview'});
    assert.equal(preview.periodBudget.configuration.maximumModelCalls,8);
    const original=(await invoke('saveSubscription',{draft:budgetedDraft,consentRef:randomUUID()},createdSubscription.revision)).subscription;
    assert.equal(original.draft.id,createdSubscription.draft.id);assert.equal(original.draft.periodBudget.maximumModelCalls,8);
    const usageBefore=await invoke('previewSubscription',{draft:original.draft,consentRef:'owned-original-usage-preview'});
    const reducedDraft={...original.draft,periodBudget:{...original.draft.periodBudget,maximumModelCalls:6}};
    const reducedPreview=await invoke('previewSubscription',{draft:reducedDraft,consentRef:'owned-reduced-period-preview'});
    assert.equal(reducedPreview.periodBudget.configuration.maximumModelCalls,6);
    const current=(await invoke('saveSubscription',{draft:reducedDraft,consentRef:randomUUID()},original.revision)).subscription;
    const usageAfter=await invoke('previewSubscription',{draft:current.draft,consentRef:'owned-current-usage-preview'});
    assert.equal(current.draft.id,original.draft.id);assert.equal(current.revision,original.revision+1);assert.equal(current.draft.periodBudget.maximumModelCalls,6);
    assert.deepEqual(current.draft.inputs,{value:7});assert.equal(current.draft.workflowId,saved.id);
    assert.equal(current.draft.periodBudget.windowSeconds,original.draft.periodBudget.windowSeconds,'the original period window is retained');
    for(const key of ['chargedTokens','chargedModelCalls','activeTasks','activeCalls','unknownCostReservations'])assert.equal(usageAfter.periodBudget[key],usageBefore.periodBudget[key],`${key} is not reset by updating the original contract`);
    assert.equal((await read('listAutomationRuns')).length,0,'saving this future schedule must not execute');
    await openScheduledTaskRecords(page);await row.waitFor();await noBudgetControls();
    assert.deepEqual((await read('listSubscriptions'))[0],current,'opening records must not rewrite the old period contract or usage');
    await context.writeArtifactJson('legacy-period-api-compatibility.json',{createdSubscription,original,current,usageBefore:usageBefore.periodBudget,usageAfter:usageAfter.periodBudget,apiOnly:true,uiHasNoBudgetControls:true});
    await context.writeArtifactJson('model-denial-requests.json',{requests});const traffic=assertNoMigrationInference(requests);
    await page.bringToFront();await page.screenshot({path:context.pathInArtifacts('period-budget-desktop.png'),timeout:10000});
    await page.setViewportSize({width:480,height:760});assert.equal(new URL(page.url()).pathname,'/automations');await page.getByTestId('automation-tab-history').click();await row.waitFor();await noBudgetControls();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),'the budget-free task management remains usable at narrow width');
    assert.deepEqual((await read('listSubscriptions'))[0],current,'narrow UI does not change the original persisted configuration');
    await page.screenshot({path:context.pathInArtifacts('period-budget-narrow.png'),timeout:10000});
    // The observer changed the subscription outside this renderer. Refresh its list before confirming a revision-bound deletion.
    const subscriptions = page.getByTestId('business-subscriptions');
    await subscriptions.getByTestId('knowledge-refresh').first().click();
    await subscriptions.locator('[aria-busy="false"]').getByTestId('subscription-row')
      .filter({ hasText: current.draft.title }).waitFor();
    await row.getByTestId('subscription-remove-open').click();
    await page.getByTestId('subscription-remove-dialog').waitFor();
    await page.getByTestId('subscription-remove-dialog-close').click();
    assert.equal((await read('listSubscriptions'))[0].revision,current.revision,'closing confirmation preserves the exact current subscription');
    assert.equal(deletionCalls.length,0,'closing confirmation sends no removal request');
    await row.getByTestId('subscription-remove-open').click();
    await page.getByTestId('subscription-remove-dialog-confirm').click();
    await row.waitFor({state:'detached'});
    assert.deepEqual(deletionCalls,[{expectedRevision:String(current.revision),status:'completed',code:undefined}]);
    await context.writeArtifactJson('subscription-removal-wire.json',{nativeRevision:current.revision,deletionCalls});
    assert.equal((await read('listSubscriptions')).length,0,'confirmed deletion reaches the actual native store');
    assert.equal((await read('listAutomationRuns')).length,0,'deleting future triggers does not create or rewrite run history');
    assert.equal((await rpc.request('workflow/read',{id:saved.id})).id,saved.id,'the original workflow remains available');
    assertNoMigrationInference(requests);
    return {fixtureOnly:true,explicitPreviewAndSave:true,sameOriginalSubscription:current.draft.id,revision:current.revision,periodBudget:current.draft.periodBudget,modelRequests:traffic.inferenceRequests,prewarmRequests:traffic.connectivityRequests,scheduledRuns:0,narrow:true,uiBudgetControlsAbsent:true,legacyPeriodContractViaPublicApi:true,originalUsagePreserved:true,explicitSubscriptionRemoval:true,confirmationCancelPreserves:true,originalWorkflowPreserved:true};
  } catch (error) {
    const alerts = await page.getByTestId('knowledge-operation-error').allTextContents();
    await context.writeArtifactJson('failure-shape.json', { pathname:new URL(page.url()).pathname, deniedRequests:requests, testIds:await page.locator('[data-testid]').evaluateAll(nodes=>[...new Set(nodes.map(node=>node.getAttribute('data-testid')))]), alerts, deletionCalls });
    throw error;
  } finally {await page.close();}
});
