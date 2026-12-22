import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { startChromium } from '../../harness/chromium.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { runE2E, waitFor } from '../../harness/run-context.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { startWorkflowModelFixture } from '../../harness/workflow-model.mjs';

function observeTaskViews(page) {
  let sequence = 0;
  const liveSockets = new Set();
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/rpc') return;
    const views = new Map();
    const pending = new Map();
    liveSockets.add(views);
    socket.on('framesent', event => {
      try {
        const request = JSON.parse(String(event.payload));
        if (['gateway/thread/attach', 'gateway/thread/detach'].includes(request.method)) {
          pending.set(request.id, request);
        }
      } catch { /* Only JSON-RPC view requests are observed. */ }
    });
    socket.on('framereceived', event => {
      try {
        const response = JSON.parse(String(event.payload));
        const request = pending.get(response.id);
        if (!request) return;
        pending.delete(response.id);
        if (response.error || typeof response.result?.changed !== 'boolean') return;
        const { threadId, viewId } = request.params;
        const key = JSON.stringify([threadId, viewId]);
        if (request.method === 'gateway/thread/attach') views.set(key, { threadId, sequence: ++sequence });
        else views.delete(key);
      } catch { /* Ignore frames outside the observed responses. */ }
    });
    socket.on('close', () => liveSockets.delete(views));
  });
  return {
    checkpoint: () => sequence,
    hasView: (threadId, after = 0) => [...liveSockets].some(views =>
      [...views.values()].some(view => view.threadId === threadId && view.sequence > after)),
  };
}

// QA: real browser/HTTP provider/tool/store/quickjs protocol; the deterministic
// fixture is not evidence of model planning quality. All state is run-owned.
await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: 'workflow-canvas-incremental-generation-publish-and-saved-version-reuse',
  tier: 'full-integration', modelPolicy: 'model-independent real tool and UI protocol with a gated loopback provider',
  retainSuccessLogs: true,
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, 'minimal');
  let releaseAgent;
  const agentGate = new Promise(resolve => { releaseAgent = resolve; });
  let releaseB;
  const gateB = new Promise(resolve => { releaseB = resolve; });
  const fixture = await startWorkflowModelFixture(context, { beforeAgentReply: id => id === 'A' ? agentGate : gateB });
  context.addCleanup('release live node gates', () => { releaseAgent(); releaseB(); });
  context.registerSecret('workflow-local-fixture');
  await context.writeStateJson('config/settings.json', {
    active_provider: 'workflow-ui', max_retries: 0, permission_mode: 'bypass', tools: { profile: 'full' },
    providers: { 'workflow-ui': { api_format: 'openai_chat_completions', endpoint: fixture.baseUrl,
      default_model: 'workflow-ui', context_window_tokens: 128000, max_output_tokens: 4096,
      output_headroom_tokens: 8192, request_timeout_secs: 60, no_proxy: true } },
  });
  await context.writeStateJson('config/credentials.json', { 'workflow-ui': { type: 'api', key: 'workflow-local-fixture' } });
  const gateway = await startGateway(context, { workspace, startTimeoutMs: 300_000,
    env: { KCODER_CONFIG_DIR: context.pathInState('config') } });
  const browser = await startChromium(context);
  const page = await browser.newPage({ viewport: { width: 1560, height: 1000 } });
  const pageViews = observeTaskViews(page);
  const openCanvas = async (view, canvasId = 'workflow-conversation-canvas') => {
    const canvas = view.getByTestId(canvasId);
    if (!await canvas.isVisible()) {
      const trigger = view.getByTestId('composer-status-trigger-workflows');
      await trigger.waitFor({ state: 'visible' });
      if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
      await view.getByTestId('workflow-card-open').click();
    }
    await canvas.waitFor({ state: 'visible' });
  };
  const restoredCanvasFits = async () => {
    await waitFor(async () => {
      const bounds = await page.getByTestId('workflow-canvas').boundingBox();
      const nodes = await Promise.all(['A','B'].map(id=>page.getByTestId(`workflow-node-${id}`).boundingBox()));
      return bounds && bounds.height >= 500 && nodes.every(node=>node && node.width >= 150 && node.x >= bounds.x && node.y >= bounds.y && node.x+node.width <= bounds.x+bounds.width+2 && node.y+node.height <= bounds.y+bounds.height+2);
    },10000,'restored readable canvas fills its pane and fits nodes');
  };
  let phase = 'open';
  try {
    await page.goto(gateway.baseUrl);
    await page.getByTestId('workflows-button').click();
    await page.getByTestId('workflow-workspace').waitFor();
    const workflowLibrary = page.getByTestId('workflow-library-panel');
    const emptyState = workflowLibrary.getByText('暂无工作流，可先新建草稿。', { exact: true });
    await emptyState.waitFor();
    const emptyStateText = await emptyState.innerText();
    const initialWorkflowCardCount = await workflowLibrary.locator('button[data-testid^="workflow-library-"]').count();
    assert.equal(initialWorkflowCardCount, 0,
      'the owned workspace workflow library starts empty');
    const createWorkflow = page.getByTestId('workflow-create');
    await createWorkflow.waitFor({ state: 'visible' });
    const createWorkflowDisabled = await createWorkflow.isDisabled();
    assert.equal(createWorkflowDisabled, false);
    await page.screenshot({ path: context.pathInArtifacts('workflow-empty-library.png') });
    await createWorkflow.click();
    await page.getByTestId('composer-workflow-mode').waitFor();
    await waitFor(async () => await page.getByTestId('composer-workflow-mode').getAttribute('aria-pressed') === 'true',10000,'workflow intent from library');
    const newWorkflowRoute = new URL(page.url());
    assert.equal(newWorkflowRoute.pathname, '/');
    assert.equal(newWorkflowRoute.searchParams.get('workflow'), 'new');
    assert.equal(newWorkflowRoute.searchParams.has('taskId'), false,
      'empty-library create opens a new workflow composer route, not a saved task');
    const routeEvidence = {
      pathname: newWorkflowRoute.pathname,
      workflow: newWorkflowRoute.searchParams.get('workflow'),
      hasTaskId: newWorkflowRoute.searchParams.has('taskId'),
    };
    await page.getByTestId('projects-create-button').click();
    await page.getByTestId('project-create-local-option').click();
    const picker = page.getByTestId('standalone-folder-project-dialog');
    const folderInput = picker.getByTestId('device-folder-path-input');
    await folderInput.fill(workspace);
    const folderTarget = await folderInput.inputValue();
    assert.equal(folderTarget, workspace, 'the create route targets this RunContext workspace');
    await folderInput.press('Enter');
    await page.waitForTimeout(300);
    await picker.getByTestId('confirm-device-folder-picker-button').click();
    await page.getByTestId('local-project-create-name-input').fill('Workflow UI project');
    await page.getByTestId('confirm-local-project-create-button').click();
    await page.getByTestId('local-project-create-dialog').waitFor({state:'detached'});
    await page.getByTestId('project-item-button').filter({ hasText: 'Workflow UI project' }).waitFor();
    await context.writeArtifactJson('b18-empty-workflow-route.json', {
      emptyStateText,
      initialWorkflowCardCount,
      createWorkflowVisible: true,
      createWorkflowDisabled,
      route: routeEvidence,
      folderTarget,
      runContextWorkspace: workspace,
      createdLocalProjectVisible: true,
      phase: 'B18 assertions passed before the workflow generation lifecycle',
    });
    const mode = page.getByTestId('composer-workflow-mode');
    await mode.waitFor();
    assert.equal(await mode.getAttribute('aria-pressed'),'true','choosing a project must preserve workflow intent');
    const editor = page.getByTestId('chat-message-input');
    await editor.click(); await page.keyboard.insertText('Build A, then B depending on A.');
    phase = 'generate-first-node';
    await page.getByTestId('send-message-button').click();
    await Promise.race([fixture.firstNode, new Promise((_, reject) => { const timeout = setTimeout(() => reject(new Error('No first-node protocol receipt')), 30000); timeout.unref(); })]);
    await openCanvas(page);
    await page.getByTestId('workflow-node-A').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByTestId('workflow-conversation-canvas').waitFor();
    await page.getByTestId('message-user').filter({hasText:'Build A, then B depending on A.'}).waitFor();
    assert.equal(await page.getByTestId('workflow-node-B').count(), 0);
    // Only the built-in draft tool has run while the second node is gated.
    // Inspect names in this fixture only. Never open a captured project snapshot.
    const artifacts = await readdir(context.stateDir, { recursive: true });
    assert.equal(artifacts.some(name => /(?:^|[\\/])turn-file-captures[\\/][^\\/]+\.json$/.test(name)),
      false, 'Editing the workflow library should not snapshot workspace files');
    phase = 'generation-view-recovery';
    const originalTaskUrl = page.url();
    const originalTaskId = new URL(originalTaskUrl).searchParams.get('taskId');
    assert.ok(originalTaskId, 'Generation must have an original persistent task');
    const originalThread = /^kcoder:local:([^:]+)$/.exec(originalTaskId);
    assert.ok(originalThread, 'The original task must belong to the local Native fixture');
    const peer = await browser.newPage({ viewport: { width: 1560, height: 1000 } });
    const peerViews = observeTaskViews(peer);
    try {
      await peer.goto(originalTaskUrl);
      await openCanvas(peer);
      await peer.getByTestId('workflow-node-A').waitFor({ timeout: 20000 });
      await page.goto(`${gateway.baseUrl}/workflows`);
      await page.waitForTimeout(4200);
      const previousViews = pageViews.checkpoint();
      await page.goto(originalTaskUrl);
      await openCanvas(page);
      await page.getByTestId('workflow-node-A').waitFor({ timeout: 20000 });
      assert.equal(new URL(page.url()).searchParams.get('taskId'), originalTaskId);
      assert.equal(fixture.observations.filter(item => item.kind === 'agent').length, 0);
      await page.screenshot({ path: context.pathInArtifacts('generation-after-view-handoff.png') });
      // Let the restored view establish its existing attachment before the peer leaves.
      await waitFor(() => pageViews.hasView(originalThread[1], previousViews) && peerViews.hasView(originalThread[1]),
        10000, 'both real conversation views attached');
    } finally { await peer.close(); }
    await page.screenshot({ path: context.pathInArtifacts('first-node-before-second.png') });
    fixture.releaseSecondNode();
    phase = 'second-node';
    await page.getByTestId('workflow-node-B').waitFor({ state: 'visible', timeout: 30000 });
    await waitFor(async () => await page.getByTestId('workflow-edge').count() === 1, 10000, 'dependency edge');
    await page.getByTestId('workflow-fit').click();
    const bounds = await page.getByTestId('workflow-canvas').boundingBox();
    for (const id of ['A', 'B']) {
      const node = await page.getByTestId(`workflow-node-${id}`).boundingBox();
      assert.ok(node && bounds && node.x >= bounds.x && node.y >= bounds.y && node.x + node.width <= bounds.x + bounds.width + 2 && node.y + node.height <= bounds.y + bounds.height + 2);
    }
    await page.getByTestId('message-assistant').filter({hasText:'WORKFLOW_GENERATION_DONE'}).waitFor({ timeout: 15000 });
    await page.reload();
    await openCanvas(page);
    await page.getByTestId('workflow-node-B').waitFor();
    await restoredCanvasFits();
    phase = 'preserve-node-edits-across-panels';
    await page.getByTestId('workflow-conversation-canvas').getByTestId('workflow-node-A').click();
    const titleEditor=page.getByTestId('workflow-node-title');
    const originalTitle=await titleEditor.inputValue();
    await titleEditor.fill('Unsaved local title');
    await waitFor(async()=>await page.getByTestId('workflow-conversation-canvas').getByTestId('workflow-canvas-close').isDisabled(),5000,'dirty editor guard');
    await page.getByTestId('toggle-right-workspace-panel-button').click();
    await page.getByTestId('workflow-conversation-canvas').waitFor({state:'hidden'});
    await page.getByTestId('toggle-right-workspace-panel-button').click();
    await titleEditor.waitFor({state:'visible'});
    assert.equal(await titleEditor.inputValue(),'Unsaved local title');
    await page.getByTestId('workflow-node-discard').click();
    assert.equal(await titleEditor.inputValue(),originalTitle);
    await waitFor(async()=>await page.getByTestId('workflow-conversation-publish').isEnabled(),5000,'node edits restored');
    phase = 'publish';
    await page.getByTestId('workflow-conversation-publish').click();
    await waitFor(async () => (await page.getByTestId('workflow-conversation-canvas').innerText()).includes('v1'), 10000, 'published version');
    assert.equal(fixture.observations.filter(item => item.kind === 'agent').length, 0, 'generation and publication cannot execute nodes');
    await page.screenshot({ path: context.pathInArtifacts('published-canvas.png') });
    const generatedConversationUrl = page.url();
    await page.goto(`${gateway.baseUrl}/settings`);
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('appearance-mode-dark').click();
    assert.equal(await page.getByTestId('appearance-reduce-motion-toggle').count(), 0);
    await page.goto(generatedConversationUrl);
    await openCanvas(page);
    await page.getByTestId('workflow-node-B').waitFor();
    await restoredCanvasFits();
    await page.screenshot({path:context.pathInArtifacts('conversation-canvas-dark.png')});

    phase = 'reuse-from-conversation-card';
    const workflowStatusTrigger = page.getByTestId('composer-status-trigger-workflows');
    await workflowStatusTrigger.waitFor({ state: 'visible' });
    if (await workflowStatusTrigger.getAttribute('aria-expanded') !== 'true')
      await workflowStatusTrigger.click();
    await page.getByTestId('workflow-card-use').click();
    await waitFor(async () => (await page.getByTestId('chat-message-input').innerText()).includes('definition_id'), 10000, 'saved reference prefilled');
    assert.equal(fixture.observations.filter(item => item.kind === 'agent').length, 0, 'opening a reusable workflow cannot execute it');
    const authoringTaskId = new URL(generatedConversationUrl).searchParams.get('taskId');
    assert.ok(authoringTaskId, 'the authoring task has a durable identity');
    await page.getByTestId('send-message-button').click();
    await waitFor(() => {
      const executionTaskId = new URL(page.url()).searchParams.get('taskId');
      return executionTaskId && executionTaskId !== authoringTaskId;
    }, 15000, 'the saved version starts from a distinct ordinary task');
    await openCanvas(page, 'workflow-execution-canvas');
    await page.getByTestId('workflow-current-A').waitFor({timeout:15000});
    assert.equal(await page.getByTestId('workflow-node-A').getAttribute('aria-pressed'),'true');
    const spinner = page.getByTestId('workflow-running-spinner');
    for (const reducedMotion of ['no-preference','reduce']) {
      await page.emulateMedia({reducedMotion});
      assert.equal(await spinner.evaluate(el=>getComputedStyle(el).animationDuration),'1s','system preference cannot suppress default Studio animation');
      const initial = await spinner.evaluate(el=>getComputedStyle(el).transform);
      await waitFor(async()=>await spinner.evaluate(el=>getComputedStyle(el).transform)!==initial,5000,`spinner animates with ${reducedMotion}`);
    }
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.screenshot({path:context.pathInArtifacts('live-current-node.png')});
    releaseAgent();
    await page.getByTestId('workflow-current-B').waitFor({timeout:15000});
    await waitFor(async()=>await page.getByTestId('workflow-node-B').getAttribute('aria-pressed')==='true',5000,'follow B');
    assert.equal(await page.getByTestId('workflow-node-A').getAttribute('data-run-status'),'completed');
    const runId = await waitFor(()=>fixture.observations.find(item=>item.kind==='run-reference')?.runId,10000,'run reference');
    await waitFor(() => fixture.observations.filter(item => item.kind === 'agent' && item.node === 'B').length === 1,
      15000, 'first B request reached the provider before interruption');
    await page.getByTestId('pause-response-button').click();
    await waitFor(async()=>await page.getByTestId('workflow-node-B').getAttribute('data-run-status')==='cancelled',15000,'interrupted node persisted');
    await page.reload();
    await openCanvas(page, 'workflow-execution-canvas');
    await waitFor(async()=>await page.getByTestId('workflow-node-B').getAttribute('data-run-status')==='cancelled',15000,'reload restores interrupted node');
    assert.equal(await page.getByTestId('workflow-node-A').getAttribute('data-run-status'),'completed');
    await page.getByTestId('chat-message-input').fill('Resume workflow '+JSON.stringify({resume:runId}));
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('workflow-current-B').waitFor({timeout:15000});
    await waitFor(async()=>await page.getByTestId('workflow-node-B').getAttribute('aria-pressed')==='true',5000,'resume follows interrupted B');
    assert.equal(await page.getByTestId('workflow-node-A').getAttribute('data-run-status'),'completed');
    await page.screenshot({path:context.pathInArtifacts('resumed-current-node.png')});
    await waitFor(() => fixture.observations.filter(item => item.kind === 'agent' && item.node === 'B').length === 2,
      15000, 'resumed B request reached the provider');
    releaseB();
    await waitFor(async () => await page.getByTestId('workflow-node-B').getAttribute('data-run-status') === 'completed',
      30000, 'resumed original run completed');
    await page.getByTestId('message-assistant').filter({ hasText: 'WORKFLOW_REUSE_DONE' }).waitFor({ timeout: 45000 });
    await waitFor(() => fixture.observations.filter(item => item.kind === 'agent').length >= 2, 10000, 'actual node agents');
    assert.equal(fixture.observations.filter(item => item.kind === 'error').length, 0, JSON.stringify(fixture.observations));
    assert.equal(fixture.observations.filter(item => item.kind === 'agent' && item.node === 'A').length, 1);
    assert.equal(fixture.observations.filter(item => item.kind === 'agent' && item.node === 'B').length, 2);
    assert.ok(fixture.observations.some(item => item.kind === 'saved-run' && item.version === 1));
    phase = 'execution-canvas';
    const executionCanvas = page.getByTestId('workflow-execution-canvas');
    await executionCanvas.waitFor();
    await executionCanvas.getByTestId('workflow-fit').click();
    await executionCanvas.getByTestId('workflow-node-A').click();
    await executionCanvas.getByTestId('workflow-node-output').click();
    await executionCanvas.locator('pre').filter({hasText:'WF_NODE_A_RESULT'}).waitFor();
    assert.equal(await executionCanvas.getByTestId('workflow-conversation-publish').count(),0);
    await executionCanvas.getByRole('status').filter({hasText:'执行完成'}).waitFor({timeout:10000});
    await page.screenshot({path:context.pathInArtifacts('conversation-run-canvas.png')});
    phase = 'narrow-conversation-canvas';
    await page.setViewportSize({width:820,height:900});
    await executionCanvas.getByTestId('workflow-canvas-close').click();
    await executionCanvas.waitFor({state:'hidden'});
    await page.getByTestId('chat-message-input').click();
    await page.keyboard.insertText('Keep narrow draft.');
    await openCanvas(page, 'workflow-execution-canvas');
    await page.screenshot({path:context.pathInArtifacts('narrow-run-canvas.png')});
    await executionCanvas.getByTestId('workflow-canvas-close').click();
    await executionCanvas.waitFor({state:'hidden'});
    await page.getByTestId('chat-message-input').waitFor({state:'visible'});
    await waitFor(()=>page.getByTestId('workflow-card-open').evaluate(element=>document.activeElement===element),5000,'canvas return focus');
    assert.ok((await page.getByTestId('chat-message-input').innerText()).includes('Keep narrow draft.'));
    await page.setViewportSize({width:1560,height:1000});
    phase = 'reuse-in-existing-conversation';
    const existingUrl = page.url();
    const existingEditor = page.getByTestId('chat-message-input');
    await existingEditor.click(); await page.keyboard.insertText('Keep this requirement.');
    await page.getByTestId('workflow-reuse-open').click();
    const reuse = page.getByTestId('workflow-reuse-picker');
    await reuse.getByRole('button', {name:/Build A, then B depending on A/}).click();
    await page.getByTestId('workflow-reuse-version').click();
    await page.getByRole('listbox').getByRole('option', {name:/^v1/}).click();
    await page.getByTestId('workflow-reuse-insert').click();
    await waitFor(async () => (await existingEditor.innerText()).includes('definition_id'),10000,'inserted saved workflow');
    assert.ok((await existingEditor.innerText()).includes('Keep this requirement.'));
    assert.equal(page.url(),existingUrl,'reuse must stay in the existing conversation');
    assert.equal(fixture.observations.filter(item => item.kind==='agent').length,3,'inserting cannot execute');
    await page.screenshot({path:context.pathInArtifacts('reuse-existing-conversation.png')});
    await page.getByTestId('send-message-button').click();
    await waitFor(() => fixture.observations.filter(item => item.kind==='agent').length === 5,30000,'second execution in existing thread');
    await waitFor(async () => await page.getByTestId('message-assistant').filter({hasText:'WORKFLOW_REUSE_DONE'}).count() >= 2,15000,'second workflow result');
    assert.equal(page.url(),existingUrl,'sending reuse cannot create a new conversation');
    phase = 'run-observability';
    await page.getByTestId('workflows-button').click();
    await page.locator('button[data-testid^="workflow-library-"]').filter({hasText:'Build A, then B depending on A.'}).click();
    await page.getByTestId('workflow-run-history-toggle').click();
    await page.getByTestId('workflow-run-history').getByText('执行完成', {exact:true}).first().waitFor({timeout:15000});
    await page.getByTestId('workflow-run-history').getByRole('button', {name:'查看输出'}).first().click();
    await page.getByTestId('workflow-run-history').getByText('WF_NODE_A_RESULT', {exact:true}).waitFor();
    await page.getByTestId('workflow-history-dialog-close').click();
    phase = 'immutable-version-and-portability';
    await page.getByTestId('workflow-advanced-toggle').click();
    await page.getByTestId('workflow-management-toggle').click();
    const actions = page.getByTestId('workflow-library-actions');
    await actions.getByRole('combobox').selectOption('1');
    await page.getByTestId('workflow-settings-dialog-close').click();
    await page.getByTestId('workflow-workspace').getByTestId('workflow-node-A').waitFor();
    assert.equal(await page.getByTestId('workflow-add-node').isDisabled(), true);
    await page.getByTestId('workflow-workspace').getByTestId('workflow-node-A').click();
    assert.equal(await page.getByTestId('workflow-workspace').getByTestId('workflow-node-editor').count(), 0);
    await page.getByTestId('workflow-advanced-toggle').click();
    await page.getByTestId('workflow-management-toggle').click();
    await actions.getByRole('button', {name:'导出', exact:true}).waitFor({state:'visible'});
    const [download] = await Promise.all([page.waitForEvent('download'), actions.getByRole('button', {name:'导出', exact:true}).click()]);
    const exported = context.pathInState('exported-workflow.json');
    await download.saveAs(exported);
    await page.getByTestId('workflow-settings-dialog-close').click();
    await page.getByTestId('workflow-import-file').setInputFiles(exported);
    await page.getByTestId('workflow-workspace').getByTestId('workflow-node-A').waitFor();
    await waitFor(async () => (await page.getByTestId('workflow-revision').getAttribute('title')) === 'r1',10000,'imported independent draft');
    assert.equal(await page.getByTestId('workflow-run').isDisabled(),true,'import never republishes a historical version');
    phase = 'pan-and-delete';
    const canvas = page.getByTestId('workflow-workspace').getByTestId('workflow-canvas');
    const panBounds = await canvas.boundingBox();
    for (let i = 0; i < 5; i++) {
      await page.mouse.move(panBounds.x + 10, panBounds.y + panBounds.height - 15);
      await page.mouse.down();
      await page.mouse.move(panBounds.x + 100, panBounds.y + panBounds.height - 45, { steps: 8 });
      await page.mouse.up();
    }
    assert.equal(await canvas.isVisible(), true);
    const beforeDelete = await page.locator('button[data-testid^="workflow-library-"]').count();
    await page.getByTestId('workflow-advanced-toggle').click();
    await page.getByTestId('workflow-management-toggle').click();
    await page.getByTestId('workflow-delete').click();
    await page.getByTestId('workflow-delete-cancel').click();
    assert.equal(await page.locator('button[data-testid^="workflow-library-"]').count(), beforeDelete);
    await page.getByTestId('workflow-delete').click();
    await page.getByTestId('workflow-delete-confirm').click();
    await page.getByTestId('workflow-delete-dialog').waitFor({state:'hidden'});
    await waitFor(async () => await page.locator('button[data-testid^="workflow-library-"]').count() === beforeDelete - 1, 10000, 'deleted workflow removed');
    await page.reload();
    await page.getByTestId('workflow-import-file').waitFor({state:'attached'});
    await waitFor(async () => await page.locator('button[data-testid^="workflow-library-"]').count() === beforeDelete - 1, 10000, 'deleted workflow stays removed after reload');
    phase = 'semantic-node-colors';
    const portable = JSON.parse(await readFile(exported,'utf8'));
    const kinds = ['input','agent','template','condition','switch','merge','loop','output'];
    const configs = {input:{pointer:'/input'},agent:{},template:{template:'{{/input}}'},condition:{condition:{op:'exists',pointer:'/input'}},switch:{switch:{cases:[{label:'primary',condition:{op:'exists',pointer:'/input'}}],default:'fallback'}},merge:{mergePolicy:'all'},loop:{loop:{mode:'repeat',maxIterations:3}},output:{pointer:'/input'}};
    portable.title = 'Eight semantic node types';
    portable.nodes = kinds.map((kind,index)=>({id:kind,kind,title:kind,prompt:'Palette fixture',agentType:'general',maxTurns:5,dependsOn:index?[kinds[index-1]]:[],position:{x:index%3*260,y:Math.floor(index/3)*155},allowedWritePaths:[],acceptanceCriteria:[],expectedArtifacts:[],config:configs[kind]}));
    await context.writeStateJson('palette-workflow.json',portable);
    await page.getByTestId('workflow-import-file').setInputFiles(context.pathInState('palette-workflow.json'));
    await page.getByTestId('workflow-workspace').getByTestId('workflow-node-output').waitFor();
    await page.getByTestId('workflow-workspace').getByTestId('workflow-fit').click();
    await page.getByTestId('workflow-workspace').getByTestId('workflow-canvas').screenshot({path:context.pathInArtifacts('eight-node-types-dark.png')});
    await page.getByTestId('workflow-workspace').getByTestId('workflow-node-switch').click();
    await page.getByTestId('workflow-switch-fields').waitFor();
    await page.getByTestId('workflow-predicate-operator').selectOption('all');
    await page.getByTestId('workflow-switch-add-route').click();
    await page.getByTestId('workflow-switch-default').fill('unmatched');
    await page.getByTestId('workflow-node-save').click();
    await page.getByTestId('workflow-node-save').waitFor({state:'visible'});
    await page.goto(`${gateway.baseUrl}/settings`);
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('appearance-mode-light').click();
    await page.goto(`${gateway.baseUrl}/workflows`);
    await page.getByRole('button',{name:/Eight semantic node types/}).click();
    await page.getByTestId('workflow-workspace').getByTestId('workflow-node-output').waitFor();
    await page.getByTestId('workflow-workspace').getByTestId('workflow-fit').click();
    await page.getByTestId('workflow-workspace').getByTestId('workflow-canvas').screenshot({path:context.pathInArtifacts('eight-node-types-light.png')});
    await context.writeArtifactJson('workflow-observations.json', fixture.observations);
    return { incrementalNodes: true, canvasStayedOpen: true, publishedWithoutExecution: true, savedVersionReused: 1 };
  } catch (error) {
    const body = (await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')).slice(0, 12000);
    await context.writeArtifactJson('failure.json', { phase, error: String(error), observations: fixture.observations, body });
    await page.screenshot({ path: context.pathInArtifacts('failure.png') }).catch(() => {});
    throw error;
  }
});
