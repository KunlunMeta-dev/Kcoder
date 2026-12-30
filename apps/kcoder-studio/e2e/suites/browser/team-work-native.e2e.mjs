import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, writeFile, readFile, realpath, appendFile } from 'node:fs/promises';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { modelToolName } from '../../harness/model-tool-names.mjs';
import { AppServerStdioClient, waitForStdioChildClose } from '../../harness/app-server-stdio.mjs';
import { login } from '../../harness/http.mjs';
import { closeRpcAndWait, gatewayRpcUrl, initializeRpc, openRpc } from '../../harness/rpc.mjs';
import { startTaskStudioClient } from '../../harness/task-studio-client.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';
import { repoRoot, requireExecutable, runE2E, waitFor } from '../../harness/run-context.mjs';
import { materializeWorkspace } from '../../harness/workspace-fixture.mjs';
import { prepareAssignment } from '../../harness/team-assignment.mjs';
import { teamSshTarget } from '../../harness/team-ssh-target.mjs';
import { teamGuestTarget } from '../../harness/team-guest-worker.mjs';
import { coordinationSteps } from '../../harness/team-coordination.mjs';
import { createMemberActivityCheck } from '../../harness/team-member-activity.mjs';
import { fillTeamProjectForm, verifyReopenedSuggestion } from '../../harness/team-project-form.mjs';
import { fourMemberCheck } from '../../harness/team-four-members.mjs';
import { reportControlCheck } from '../../harness/team-report-controls.mjs';
import { observeTeamNetwork, verifyReportRecovery } from '../../harness/team-report-recovery.mjs';
import { workspaceObservation, editPausedPlan, verifyDisconnectedRun, lostObservation, recheckHostedRun, verifyWorkspaceLifecycle, previewExecution, directoryStopCheck } from '../../harness/team-workspace-observation.mjs';
import { verifyIndependentGateway, unattendedApproval } from '../../harness/team-independent-gateway.mjs';
import { desktopScenarios, workspaceCheck } from '../../harness/team-project-scenarios.mjs';

const variant = process.env.KCODER_E2E_VARIANT_ID;
const sourceDesktop = desktopScenarios.has(variant);
const scenario = desktopScenarios.get(variant) ?? variant;
const lostSave = scenario === 'new-project-lost';
const recoveryProject = scenario === 'new-project-recovery';
const partialSave = scenario === 'new-project-partial';
const parallelProject = scenario === 'new-project-parallel';
const coordinate = scenario === 'workspace-coordination';
const partialDependency = scenario === 'workspace-partial-dependency';
const fourMembers = scenario === 'workspace-four' || scenario === 'workspace-four-en';
const independentWork = scenario === 'workspace-parallel' || coordinate || partialDependency;
const pausedWork = scenario === 'workspace-pause';
const disconnect = scenario === 'workspace-disconnect';
const approvalProbe = variant === 'workspace-independent-approval' ? unattendedApproval() : null;
const listStop = scenario === 'workspace-list-stop' ? directoryStopCheck() : null;
const lifecycleCheck = !!listStop || ['workspace-stop', 'workspace-two-windows'].includes(scenario);
const verification = workspaceCheck(scenario);
const chain = ['workspace-chain','workspace-steer','workspace-steer-recover'].includes(scenario);
const steer = chain && scenario !== 'workspace-chain';
const lostHandoff = scenario === 'workspace-steer-recover';
const workspaceProject = scenario === 'worker-assignment' || scenario === 'workspace-project' || scenario === 'workspace-from-report' ||
  independentWork || pausedWork || disconnect || lifecycleCheck || chain || fourMembers || !!verification;
const reportControls = reportControlCheck(scenario);
const observer = verification ?? reportControls ?? listStop;
const directProject = !!reportControls || scenario === 'new-project' || recoveryProject || lostSave || partialSave || parallelProject || workspaceProject;
const retainFlow = scenario === 'combined-kept';
const capacityFlow = scenario === 'capacity-local';
const peerFlow = scenario === 'worker-ssh';
const guestFlow = scenario === 'worker-guest';
const libraryFlow = scenario === 'library-scopes';
const feedbackFlow = scenario === 'feedback-case';
const combinedFlow = retainFlow || scenario === 'combined-branches';
const completeRoot = scenario === 'complete-root';
const siteEdited = scenario === 'site-edited';
const siteFlow = siteEdited || scenario === 'site-terminal';
const expertFlow = scenario === 'expert-version';
async function publishExpert(context, gateway, workspace) {
  const cookie = await login(gateway.baseUrl, gateway.authToken);
  context.registerSecret(cookie);
  const url = new URL(gatewayRpcUrl(gateway, 'local', 'cookie-auth'));
  url.searchParams.set('workspace', workspace);
  const rpc = await openRpc(url.href, { headers: { Cookie: cookie, Origin: gateway.baseUrl } });
  context.addCleanup('close team expert publisher', () => closeRpcAndWait(rpc));
  await initializeRpc(rpc, 'team-expert-publisher', {
    agentDefinitionsV1: true,
    agentDefinitionManagementV1: true,
    agentTurnConfigurationV1: true,
  });
  const scope = await rpc.request('agentDefinitions/scope/read');
  const publish = async (method, payload, expectedRevision) => {
    const reply = await rpc.request('integrations/assistant/' + method, {
      contractVersion: 'parallel-v1',
      scope,
      timeoutMs: 15000,
      payload,
      requestId: 'team-fixture-' + method,
      operationId: 'team-role-' + method,
      ...(expectedRevision !== undefined ? { expectedRevision: String(expectedRevision) } : {}),
    });
    assert.equal(reply.status, 'completed', reply.error?.code);
    return reply.result;
  };
  const definition = {
    schemaVersion: 1,
    id: 'personal.regression-review',
    scope: 'personal',
    title: '回归测试专家',
    description: '逐项梳理回归范围与可复现的检查步骤。',
    language: 'zh-CN',
    inputSchema: { type: 'object' },
    instructions: '依据复现记录核对重试和会话切换边界。',
    skills: [],
    modelSelection: { kind: 'inherit_current' },
    allowedTools: ['create_goal'],
    outputKinds: ['document'],
    acceptanceCriteria: ['列出需要人工核对的场景'],
    externalSend: 'deny',
  };
  const { draft } = await publish('saveDraft', { definition });
  const version = '1.0';
  const { saved } = await publish('saveVersion', { id: definition.id, version }, draft.revision);
  return { id: definition.id, version, definitionSha256: saved.definitionSha256 };
}
await assertRendererBuildFresh();
await runE2E(
  import.meta.url,
  {
    testId: 'team-work-native-project-review',
    tier: 'full-integration',
    modelPolicy:
      'Synthetic login acceptance example. Actual app-server, Gateway and headless renderer, with a deterministic loopback-only SSE model. No live inference, external agent or publishing.',
    retainSuccessEvidence: true,
  },
  async (context) => {
    const binary = await requireExecutable(
      process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder'),
      'current KCoder binary'
    );
    const { path: primary } = await materializeWorkspace(
      context,
      siteFlow || combinedFlow || feedbackFlow || verification?.git ? 'git-history' : 'minimal',
      { instanceId: 'team-ui' }
    );
    let workspace = primary;
    const reviewedTest = 'test/calculator.test.js';
    const git = async (root, ...args) => {
      const checked = await realpath(root);
      assert.ok(checked.startsWith((await realpath(context.runRoot)) + sep));
      return (
        await promisify(execFile)(
          '/usr/bin/git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=Team fixture',
            '-c',
            'user.email=fixture@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          {
            cwd: checked,
            timeout: 10000,
            env: {
              PATH: '/usr/bin:/bin',
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
            },
          }
        )
      ).stdout.trim();
    };
    const reviewer = feedbackFlow ? generateKeyPairSync('ed25519') : null;
    if (feedbackFlow) {
      await writeFile(
        resolve(workspace, 'login.ts'),
        'export function canApplyReply(request, active) {\n  return request.userId === active.userId;\n}\n'
      );
      await git(workspace, 'add', 'login.ts');
      await git(workspace, 'commit', '-qm', 'Add synthetic login implementation');
    }
    if (combinedFlow) {
      await appendFile(
        resolve(workspace, reviewedTest),
        `
import { existsSync, readFileSync } from 'node:fs'
test('two complementary changes require the same interface',()=>{
  if (existsSync('api.txt') && existsSync('web.txt'))
    assert.equal(readFileSync('api.txt','utf8'), readFileSync('web.txt','utf8'))
})
`
      );
      await git(workspace, 'commit', '-qam', 'test: verify interface compatibility');
    }
    // Use layout boxes after the web fonts and responsive grid have settled.
    // Styling, generated IDs and accessibility metadata are not icon geometry.
    const reviewGeometry = async (panel) => {
      const approval = panel.getByRole('button', { name: /^通过验收$|^Accept result$/ });
      await approval.waitFor({ state: 'visible', timeout: 6000 });
      const approvalBox = await approval.boundingBox();
      assert.ok(approvalBox);
      const metrics = await panel.evaluate((root, actionBottom) => {
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          if (!rect.width || !rect.height || !element.getClientRects().length) return false;
          const details = element.closest('details:not([open])');
          if (details && !details.querySelector(':scope > summary')?.contains(element)) return false;
          return element.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
            contentVisibilityAuto: true,
          });
        };
        const boxes = (selector) => [...root.querySelectorAll(selector)].filter(visible);
        const articles = boxes('article').map((a) => a.getBoundingClientRect());
        const heading = (pattern) =>
          boxes('h3')
            .find((el) => pattern.test(el.textContent))
            ?.getBoundingClientRect().top;
        const tasksTop = heading(/任务与结果|Tasks and results/);
        const progressTop = heading(/报告进度|Report progress/);
        const geometry = [
          'd',
          'cx',
          'cy',
          'r',
          'rx',
          'ry',
          'x',
          'y',
          'x1',
          'x2',
          'y1',
          'y2',
          'width',
          'height',
          'points',
          'transform',
          'href',
          'xlink:href',
        ];
        const shape = (node) => [
          node.localName,
          ...geometry
            .filter((key) => node.hasAttribute(key))
            .map((key) => [
              key,
              node
                .getAttribute(key)
                .trim()
                .replace(/[\s,]+/g, ' '),
            ]),
        ];
        const shapes = new Map();
        for (const [index, svg] of boxes('svg').entries()) {
          const paths = [...svg.querySelectorAll('path,circle,rect,line,polygon,polyline,ellipse,use,g')].map(
            shape
          );
          const signature = JSON.stringify(
            paths.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
          );
          const list = shapes.get(signature) ?? [];
          list.push({
            index,
            label: [...svg.classList].find((name) => name.startsWith('lucide-')) ?? svg.localName,
          });
          shapes.set(signature, list);
        }
        return {
          viewport: innerWidth,
          articleHeights: articles.map((r) => r.height),
          tasksTop,
          progressTop,
          finalBottom: articles.at(-1)?.bottom,
          actionBottom,
          heightDelta: Math.abs(articles[0]?.height - articles[1]?.height),
          headingDelta: Math.abs(tasksTop - progressTop),
          bottomDelta: Math.abs(articles.at(-1)?.bottom - actionBottom),
          visibleIcons: boxes('svg').length,
          distinctGeometries: shapes.size,
          duplicates: [...shapes.values()].filter((g) => g.length > 1),
        };
      }, approvalBox.y + approvalBox.height);
      await context.writeArtifactJson('overview-layout.json', metrics);
      assert.equal(metrics.viewport, 1440);
      assert.equal(metrics.articleHeights.length, 2);
      assert.ok(metrics.heightDelta <= 1, 'The two result cards match within one CSS pixel');
      assert.ok(metrics.headingDelta <= 1, 'The two section headings start within one CSS pixel');
      assert.ok(metrics.bottomDelta <= 1, 'Final result and approval control end within one CSS pixel');
      assert.ok(metrics.visibleIcons > 0);
      assert.deepEqual(
        metrics.duplicates,
        [],
        'Every visible icon in the overview panel has distinct geometry'
      );
      return metrics;
    };
    const projectTitle = verification ? verification.titles[0] : fourMembers ? '五项独立任务' : workspaceProject ? '贪吃蛇' : '登录流程验收';
    const titles = verification ? verification.titles : workspaceProject
      ? [projectTitle, '贪吃蛇的web开发', '贪吃蛇的测试']
      : [projectTitle, '梳理登录异常与复现步骤', '复核修复方案与回归范围'];
    const implementation = `<!doctype html><meta charset="utf-8"><title>Snake</title>
<canvas width="280" height="280"></canvas><output>0</output><script>
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d'),score=document.querySelector('output');
let snake=[[4,4],[3,4]],food=[5,4],done=false;
function paint(){ctx.fillStyle='#142521';ctx.fillRect(0,0,280,280);
for(const [x,y] of snake){ctx.fillStyle='#a4ed78';ctx.fillRect(x*20,y*20,19,19)}
ctx.fillStyle='#ff9955';ctx.fillRect(food[0]*20,food[1]*20,19,19)}
function step(dx,dy){if(done)return;const x=snake[0][0]+dx,y=snake[0][1]+dy;
if(x<0||y<0||x>=14||y>=14||snake.some(p=>p[0]===x&&p[1]===y)){done=true;score.value='Game over';return}
snake.unshift([x,y]);if(x===food[0]&&y===food[1]){score.value=String(snake.length-2);food=[8,8]}else snake.pop();paint()}
document.onkeydown=e=>{const d={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[e.key];if(d)step(...d)};paint();
</script>`;
    const testScript = `const html=require('node:fs').readFileSync('snake.html','utf8');
const assert=require('node:assert/strict');
assert.match(html,/<canvas/);assert.match(html,/document.onkeydown/);
assert.match(html,/snake.unshift/);assert.match(html,/Game over/);
console.log('SNAKE_TEST_OK');`;
    const completed = '测试会话已检查开发会话交付的网页。';
    const refill = fourMembers ? fourMemberCheck(context, workspace, scenario === 'workspace-four-en' ? 'en' : 'zh-CN') : null;
    if (refill) titles.splice(1, 2, ...refill.titles);
    const testTitle = titles[2];
    const designTitle='贪吃蛇游戏原型设计';
    if (chain) titles.splice(1,0,designTitle);
    if (independentWork) titles.splice(partialDependency ? 1 : 2, 0, '列出键盘交互检查点');
    const developmentTitle=titles[chain || partialDependency ? 2 : 1];
    let reachedTestWhileFirstActive=false;
    const arrived = new Set();
    let releaseMembers = !independentWork && !pausedWork && !disconnect && !lifecycleCheck;
    const dispatched = [];
    const createdMembers = [];
    const memberTiming = [];
    const memberBriefs = new Map();
    const observedRun = workspaceObservation({ titles, createdMembers, memberTiming, memberBriefs, dispatched });
    const communication = {};
    const activity = partialDependency || variant === 'workspace-project-desktop'
      ? createMemberActivityCheck(context) : null;
    let plan, developmentEnded = false;
    let releaseDesign=false,designStarted=false,steerObserved=false,receiptFaults=0;
    let actualChecks = 0;
    const reports = [
      '弱网重试时，旧请求的失败回包会覆盖新会话。复现步骤与触发条件已记录。',
      '建议先校验请求序号，再处理返回结果。回归范围包括连续重试、登录超时和切换账号。',
    ];
    const modelCalls = { createGoal: 0, acknowledge: 0, suggest: 0, report: 0, unknown: 0 };
    const independent = new Set();
    let releaseReports = false;
    if (parallelProject) {
      titles.splice(2, 1, '核对账号切换时的会话状态', '汇总两份分析，制定回归清单');
      reports.splice(1, 1, '切换账号后必须丢弃旧请求的返回结果，保留新账号的登录状态。',
        '回归清单包括弱网重试、登录超时和账号切换。逐项确认旧请求不会改变当前会话。');
    }
    const ids = ['owned-root', 'owned-reproduction', 'owned-review'];
    const model = await startApprovalModelFixture(context, {
      responseSteps: ({ body }) => {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const input = messages
          .filter((m) => m?.role === 'user')
          .map((m) => JSON.stringify(m.content))
          .join(' ');
        const text = (content) => [{ delta: { role: 'assistant', content } }, { finishReason: 'stop' }];
        if (workspaceProject && body.tools?.length &&
          (input.includes('本会话任务 · ') || input.includes('Your assignment · '))) {
          const system = JSON.stringify(messages.filter(m => m.role === 'system'));
          const brief = messages.filter(m => m.role === 'user').find(m =>
            /本会话任务 · |Your assignment · /.test(JSON.stringify(m.content)));
          const data = JSON.stringify(brief.content);
          const own = observedRun.observeModel(data, system, body, messages);
          const assigned=title=>input.includes('本会话任务 · '+title)||input.includes('Your assignment · '+title);
          const developer = assigned(developmentTitle);
          assert.ok(!input.includes(reports[0]) && !input.includes(reports[1]));
          const tool = (id, name, args) => [
            { delta: { role: 'assistant', tool_calls: [
              { index: 0, id, type: 'function', function: { name: modelToolName(name), arguments: JSON.stringify(args) } },
            ] }, finishReason: 'tool_calls' },
          ];
          const results = messages.filter(m => m.role === 'tool');
          if (approvalProbe && results.length) return approvalProbe.holdAfterDecision(results);
          if (verification) return verification.respond({ developer, assigned, input, tool, results, text, own });
          if (refill) return refill.respond(assigned, own, results, tool, text, body);
          if (chain && assigned(designTitle)) {
            designStarted=true;
            if (input.includes('快点结束')) steerObserved=true;
            if (!results.some(m => m.tool_call_id === 'owned_design')) {
              const steps=tool('owned_design','write',{file_path:'prototype.md',content:'Arrow keys move the snake.'});
              steps[0].ready=()=>releaseDesign;
              return steps;
            }
            return text('原型已写入 prototype.md。');
          }
          const keyboard = independentWork && assigned('列出键盘交互检查点');
          if (developer || keyboard) {
            if(chain) assert.ok(input.includes(designTitle) && input.includes(createdMembers[0]));
            assert.ok(!input.includes(testTitle), 'an upstream member must not receive the testing assignment');
            const id = developer ? 'owned_write' : 'owned_notes';
            if (coordinate) {
              arrived.add(id);
              const steps = coordinationSteps(communication, {
                developer, messages, results, tool,
                peer:memberBriefs.get(own)?.peers[0], released:()=>releaseMembers,
              });
              if (communication.failure) releaseMembers = true;
              if (steps && !communication.failure) return steps;
            }
            if (!results.some(m => m.tool_call_id === id)) {
              arrived.add(id);
              const steps = tool(id, 'write', developer
                ? { file_path: 'snake.html', content: implementation }
                : { file_path: 'keyboard.txt', content: 'ArrowRight ArrowUp' });
              steps[0].ready = () => releaseMembers && (!partialDependency || !keyboard || reachedTestWhileFirstActive);
              return steps;
            }
            const done = text(developer ? '开发会话已写入 snake.html。' : '已写入键盘交互检查点。');
            return developer && activity ? activity.next(results, tool, done) : done;
          }
          assert.ok(input.includes(testTitle) && input.includes(developmentTitle));
          assert.ok(input.includes(createdMembers[memberTiming.findIndex(m=>m.title===developmentTitle)]), 'test receives the actual developer conversation ID');
          if(partialDependency) {
            assert.ok(input.includes('列出键盘交互检查点') && /已在执行|Already running/.test(data));
            reachedTestWhileFirstActive=true;
          }
          if (independentWork) assert.ok(input.includes(titles[2]) && releaseMembers);
          if (!results.some(m => m.tool_call_id === 'owned_read'))
            return tool('owned_read', 'read', {file_path:'snake.html',format:'raw'});
          assert.match(JSON.stringify(results.find(m => m.tool_call_id === 'owned_read').content), /snake.unshift/);
          if (!results.some(m => m.tool_call_id === 'owned_test'))
            return tool('owned_test', 'write', { file_path: 'snake.test.cjs', content: testScript });
          const check = results.find(m => m.tool_call_id === 'owned_check');
          if (!check)
            return tool('owned_check', process.platform === 'win32' ? 'PowerShell' : 'bash', {
              command: 'node snake.test.cjs',
              timeout: 15000,
            });
          assert.match(JSON.stringify(check.content), /SNAKE_TEST_OK/);
          actualChecks++;
          return text(completed);
        }
        if (JSON.stringify(messages).includes('Propose only necessary dependency edges')) {
          assert.ok(!body.tools?.length);
          assert.ok(input.includes(projectTitle) && input.includes('step-1') && input.includes('step-2'));
          modelCalls.suggest++;
          return text('{"edges":[["step-1","step-2"]]}');
        }
        if (input.includes('priorReports')) {
          assert.ok(!body.tools?.length);
          const index = directProject ? titles.slice(1).findIndex(title => input.includes(title))
            : feedbackFlow ? modelCalls.report : input.includes('step-2') ? 1 : 0;
          if (parallelProject) {
            assert.ok(index >= 0);
            if (index < 2) {
              assert.ok(!releaseReports && !independent.has(index));
              independent.add(index);
            } else {
              assert.ok(releaseReports && reports.slice(0, 2).every(report => input.includes(report)));
            }
          }
          if (feedbackFlow) assert.doesNotMatch(input, /canApplyReply|private-fixture|弱网环境/);
          if (expertFlow) assert.equal(input.includes('依据复现记录核对重试和会话切换边界。'), index === 1);
          if (index === 1 && !parallelProject)
            assert.ok(input.includes(reports[0]), 'The second node receives the verified upstream report');
          modelCalls.report++;
          // Keep execution asynchronous so the running overview is mounted before
          // the native completion hint. The ordinary fallback poll remains armed.
          const release = performance.now() + 250;
          return [
            {
              ready: () => performance.now() >= release && (!parallelProject || releaseReports) &&
                (!reportControls || reportControls.ready(index)),
              delta: { role: 'assistant', content: reports[index] },
            },
            {
              finishReason: recoveryProject && index === 1 && modelCalls.report === 2 ? 'length' : 'stop',
              ...(capacityFlow && index === 0
                ? { usage: { prompt_tokens: 180, completion_tokens: 34, total_tokens: 214 } }
                : {}),
            },
          ];
        }
        const index = titles.findIndex((title) => input.includes(title));
        if (index >= 0 && messages.some((m) => m.role === 'tool' && m.tool_call_id === ids[index])) {
          modelCalls.acknowledge++;
          return text('已记录本次检查目标。');
        }
        if (index >= 0 && body.tools?.some((t) => t.function?.name === 'CreateGoal')) {
          modelCalls.createGoal++;
          return [
            {
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: ids[index],
                    type: 'function',
                    function: {
                      name: 'CreateGoal',
                      arguments: JSON.stringify({ objective: titles[index] }),
                    },
                  },
                ],
              },
            },
            { finishReason: 'tool_calls' },
          ];
        }
        interactions.unmappedCall = {
          selected: index,
          goals: body.tools?.some((t) => t.function?.name === 'CreateGoal') ?? false,
          toolCount: body.tools?.length ?? 0,
        };
        modelCalls.unknown++;
        return text('未识别的本机演示请求。');
      },
    });
    assert.equal(new URL(model.baseUrl).hostname, '127.0.0.1');
    await context.writeStateJson('profile/settings.json', {
      active_provider: 'fixture',
      model: 'fixture',
      permission_mode: approvalProbe ? 'ask' : 'bypass',
      ...verification?.permissions,
      max_retries: 0,
      history_enabled: true,
      goal_max_auto_continuations: 0,
      session_memory: { enabled: false },
      continuous_work: { dispatch_enabled: false },
      providers: {
        fixture: {
          api_format: 'openai_chat_completions',
          authentication: { mode: 'none' },
          endpoint: model.baseUrl,
          default_model: 'fixture',
          context_window_tokens: 128000,
          max_output_tokens: 4096,
          output_headroom_tokens: 8192,
          no_proxy: true,
          discover_models: false,
        },
      },
    });
    if (retainFlow) {
      // Create the integration checkout through the native registry before
      // the user opens the project there. No turns or approvals are seeded.
      // A local Git config fixture only. No fetch, forge read or publication.
      await git(primary, 'remote', 'add', 'origin', 'https://github.com/fixture/combined-check.git');
      const label = 'team-prepare-integration';
      const profile = context.pathInState('profile');
      await chmod(profile, 0o700);
      const child = context.spawnOwned(
        label,
        binary,
        [
          '--settings-file',
          resolve(profile, 'settings.json'),
          '--cwd',
          primary,
          'app-server',
          '--training-mode',
        ],
        {
          cwd: primary,
          stdin: 'pipe',
          env: {
            PATH: '/usr/bin:/bin',
            HOME: context.pathInState('home'),
            KCODER_CONFIG_DIR: profile,
            NO_PROXY: 'localhost,127.0.0.1',
            KCODER_TEAM_PILOT: '1',
            KCODER_TEAM_PILOT_PARENT: String(process.pid),
          },
        }
      );
      const client = new AppServerStdioClient(label, child, { defaultTimeoutMs: 15000 });
      try {
        const init = await client.request('initialize', {
          protocolVersion: '2026-07-27',
          clientInfo: { name: 'team-retain-seed', version: '1' },
          capabilities: { experimental: { teamWorkReadV1: true } },
        });
        assert.equal(init.error, undefined);
        const created = await client.request('runtime.worktrees.prepare', {
          deviceId: 'local',
          sourcePath: primary,
          branch: 'kcoder/integration/login',
          worktreeId: 'login-integration',
        });
        assert.equal(created.error, undefined);
        workspace = await realpath(created.result.path);
        assert.ok(workspace !== primary && workspace.startsWith((await realpath(context.runRoot)) + sep));
      } finally {
        child.stdin.end();
        await waitForStdioChildClose(child, 10000, label);
        client.closeReader();
        await context.stopOwned(label);
      }
    }
    await context.writeStateJson('profile/trusted-folders.json', {
      trusted: [...new Set([primary, workspace])],
      never: [],
    });
    const peer = guestFlow
      ? await teamGuestTarget(context, binary)
      : peerFlow || scenario === 'worker-assignment'
        ? await teamSshTarget(context, binary)
        : undefined;
    const assignment = scenario === 'worker-assignment' && await prepareAssignment(context, peer, workspace);
    const serversFile = await context.writeStateJson('servers.json', [
      { id: 'local', label: '本机演示工作区', transport: 'local', command: binary, workspace },
      ...(peer ? [peer.entry] : []),
    ]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const limits = capacityFlow
      ? {
          KCODER_TEAM_CAPACITY: JSON.stringify({
            account: { slots: 4, budget: 24 },
            project: { slots: 2, budget: 6 },
            machine: { slots: 3, budget: 12 },
            role: { slots: 1, budget: 8 },
          }),
          KCODER_TEAM_ROUTE_POLICY: JSON.stringify({
            version: 1,
            strategy: 'fixed',
            allowedRegions: ['loopback'],
            currency: 'USD',
            routes: [
              {
                provider: 'fixture',
                model: 'fixture',
                endpoint: model.baseUrl,
                region: 'loopback',
                privateInput: true,
                queueMs: 0,
                price: {
                  version: 'demo-1',
                  currency: 'USD',
                  inputMicrosPerMillion: 1000000,
                  outputMicrosPerMillion: 2000000,
                  observedAt: nowSeconds - 1,
                  validUntil: nowSeconds + 900,
                },
              },
            ],
          }),
        }
      : {};
    if (process.platform === 'linux') await chmod(context.pathInState('profile'), 0o700);
    const session = await startTaskStudioClient(context, {
      label: 'team-desktop',
      binary,
      workspace,
      serversFile,
      sourceDesktop,
      profile: context.pathInState('profile'),
      viewport: { width: 1440, height: 1080 },
      hostEnv: {
        ...(sourceDesktop && disconnect && { KCODER_STUDIO_DATA_DIR: context.pathInState('team-gateway') }),
        ...(!directProject && { KCODER_TEAM_PILOT: '1' }),
        ...(assignment && { KCODER_TEAM_ASSIGNMENT: '1' }),
        ...(siteFlow ? { KCODER_TEAM_SITE_PILOT: '1' } : {}),
        ...(retainFlow ? { KCODER_TEAM_RETAIN_PILOT: '1' } : {}),
        ...limits,
        ...peer?.gatewayEnv,
        ...(libraryFlow ? { KCODER_TEAM_LIBRARY_PILOT: '1' } : {}),
        ...(feedbackFlow
          ? {
              KCODER_TEAM_FEEDBACK_REVIEWER: JSON.stringify({
                id: 'reviewer-02',
                publicKey: reviewer.publicKey
                  .export({ format: 'der', type: 'spki' })
                  .subarray(-32)
                  .toString('hex'),
              }),
            }
          : {}),
        ...(combinedFlow
          ? {
              KCODER_TEAM_VERIFY_PILOT: '1',
              KCODER_TEAM_VERIFY_TEST: reviewedTest,
              KCODER_TEAM_VERIFY_NODE: process.execPath,
            }
          : {}),
        ...(!directProject && { KCODER_TEAM_WORKER_PILOT: '1', KCODER_TEAM_WORKER_BUDGET: '100' }),
        RUST_LOG: 'warn',
      },
    });
    const { page, origin } = session;
    const expert = expertFlow ? await publishExpert(context, session.gateway, workspace) : undefined;
    const counts = {}, errors = [], turns = [], teamReplies = [], network = [];
    const interactions = {
      host: session.host,
      tabSequence: [],
      costCancelFocused: false,
      costEscape: false,
      feedbackRetained: false,
    };
    const teamChanges = [];
    interactions.teamChanges = teamChanges;
    let step = 'login';
    page.on('pageerror', () => errors.push('BROWSER_ERROR'));
    const experience = observeTeamNetwork(page, origin, network);
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.origin === origin ? route.continue() : route.abort();
    });
    let saveInterrupted = false;
    let lostReview = false,
      resumedAfterLoss = false;
    let originalReviewRequest, lookupMethod, lookupRequest;
    const successfulResumes = new Map();
    const pendingReview = async () =>
      page.evaluate((expected) => {
        const keys = Object.keys(sessionStorage).filter((key) => key.startsWith('kcoder.team-pending.v1:'));
        if (!keys.length) return 'absent';
        if (keys.length !== 1) return 'unexpected';
        const entry = JSON.parse(sessionStorage.getItem(keys[0]));
        return Object.keys(entry).sort().join(',') === 'method,requestId' &&
          entry.method === 'team/review/record' &&
          entry.requestId === expected
          ? 'exact'
          : 'unexpected';
      }, originalReviewRequest);
    await page.routeWebSocket('**/rpc?**', (socket) => {
      const upstream = socket.connectToServer();
      const pending = new Map();
      const resuming = new Map();
      let start,
        negotiated = false;
      socket.onMessage((payload) => {
        const msg = JSON.parse(String(payload));
        observer?.observeClient?.(msg);
        if (workspaceProject && msg.method === 'team/plan/save') plan = msg.params;
        if (msg.method === 'team/run/start') verification?.observeLayout?.(msg.params.layout);
        if (workspaceProject && msg.method === 'team/work/create' && msg.params.workId.startsWith('team-node-')) {
          createdMembers.push(msg.params.threadId);
          memberTiming.push({ title: msg.params.title, developmentEnded });
        }
        if (workspaceProject && msg.method === 'turn/start')
          dispatched.push({threadId:msg.params.threadId,clientMessageId:msg.params.clientMessageId,developmentEnded});
        if (msg.method === 'team/start') {
          start = msg.params;
          interactions.confirmedExecutor = /^[0-9a-f]{64}$/.test(msg.params.executorToken || '');
        }
        if (expert && msg.method === 'team/plan/save') {
          const pin = msg.params.nodes[1].expert;
          interactions.exactExpert =
            pin?.id === expert.id &&
            pin.version === expert.version &&
            pin.definitionSha256 === expert.definitionSha256;
        }
        if (msg.method === 'team/plan/suggest') interactions.suggestedPriority = msg.params.nodes[0].priority;
        if (start && msg.method === 'team/read' && teamChanges.length) interactions.readAfterHint = true;
        if (msg.method === 'team/review/record') {
          originalReviewRequest = msg.params.requestId;
          interactions.approvedAction = msg.params.action;
          interactions.approvedResult = msg.params.resultId;
        }
        if (msg.method === 'team/operation/read') {
          lookupMethod = msg.params.method;
          lookupRequest = msg.params.requestId;
        }
        if (msg.method === 'thread/resume') resuming.set(msg.id, msg.params.threadId);
        upstream.send(payload);
        if (msg.method) {
          pending.set(msg.id, msg.method);
          counts[msg.method] = (counts[msg.method] ?? 0) + 1;
        }
      });
      upstream.onMessage((payload) => {
        const msg = JSON.parse(String(payload));
        const method = pending.get(msg.id);
        observer?.observeServer?.(msg, method);
        const lost = lostHandoff && lostObservation(observedRun.hosted, method, msg, createdMembers[0], receiptFaults);
        if (lost) {
          receiptFaults++;
          socket.send(JSON.stringify(lost));
          return;
        }
        if (workspaceProject) observedRun.observe(method, msg.result);
        if (workspaceProject && method === 'turn/receipt/read' && msg.result?.receipt &&
            msg.result.receipt.threadId === createdMembers[memberTiming.findIndex(m=>m.title===developmentTitle)] &&
            msg.result.receipt.status === 'completed') developmentEnded = true;
        if (method === 'initialize') {
          const caps = msg.result?.capabilities?.experimental;
          negotiated = caps?.teamWorkReadV1 === true && caps.teamWorkEventsV1 === true;
          if (caps?.teamWorkPolicyV1 === true) interactions.policyNegotiated = true;
        }
        if (method === 'team/plan/save' && msg.result?.graph && !interactions.savedPriority)
          interactions.savedPriority = msg.result.graph.nodes[0].priority;
        if (start && msg.method === 'team/changed') {
          const change = msg.params;
          const exact =
            Object.keys(change ?? {})
              .sort()
              .join(',') === 'graphId,graphRevision,threadId,workId' &&
            ['threadId', 'workId', 'graphId'].every((key) => change[key] === start[key]);
          teamChanges.push({
            negotiated,
            exact,
            revision: change?.graphRevision,
            scoped: msg.id === undefined && msg.collectionScope === 'team',
          });
        }
        if (method === 'thread/resume') {
          const owner = resuming.get(msg.id);
          resuming.delete(msg.id);
          if (owner && !msg.error) {
            successfulResumes.set(owner, (successfulResumes.get(owner) ?? 0) + 1);
            if (lostReview) resumedAfterLoss = true;
          }
        }
        if (msg.method === 'turn/completed') turns.push(msg.params.turn?.status);
        if (method?.startsWith('team/') || ['initialize', 'work/list', 'thread/start'].includes(method))
          teamReplies.push({
            method,
            code: msg.error?.code,
            read: msg.result?.capabilities?.experimental?.teamWorkReadV1,
            graphState: msg.result?.graph?.state,
            revision: msg.result?.graph?.graphRevision,
            operation: msg.result?.operation?.state,
            items: msg.result?.items?.length,
          });
        if (!saveInterrupted && ((lostSave && method === 'team/plan/save' && msg.result?.graph) ||
            (partialSave && method === 'team/work/create' && counts[method] === 1 && msg.result?.workId))) {
          saveInterrupted = true;
          socket.close({ code: 1011, reason: 'fixture lost project receipt' });
          upstream.close();
          return;
        }
        if (!directProject && !lostReview && method === 'team/review/record' && msg.result?.graph?.state === 'completed') {
          lostReview = true;
          socket.close({ code: 1011, reason: 'fixture interrupted delivery' });
          upstream.close();
          return;
        }
        socket.send(payload);
      });
    });
    const action = (method, params) =>
      page.evaluate(
        ({ method, params }) =>
          window.__KCODER_STUDIO_E2E__.invokeRuntimeCommand('local_executor_request', { method, params }),
        { method, params }
      );
    const board = page.getByTestId('team-work');
    const click = (name) => board.getByRole('button', { name }).click({ timeout: 12000 });
    const settle = async () => {
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
    };
    const theme = async (colorScheme) => {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.waitForFunction(
        (expected) => document.documentElement.dataset.theme === expected,
        colorScheme,
        { timeout: 6000 }
      );
      await settle();
    };
    const capture = async (name, focus = board) => {
      await focus.evaluate((el) =>
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
      );
      await page.mouse.move(2, 2);
      await settle();
      await page.screenshot({
        path: context.pathInArtifacts(name + '.png'),
        fullPage: true,
        animations: 'disabled',
      });
    };
    // Exercise the same popup that people use. A forced selectOption on the
    // transparent form control would bypass positioning, focus and disabled items.
    const pick = async (control, value, screenshot) => {
      await control.waitFor({ timeout: 6000 });
      await control.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await settle();
      const before = await control.inputValue();
      const popup = page.locator('[data-settings-select-popup][role=listbox]');
      if (screenshot || value === undefined) {
        await control.press('ArrowDown');
        await popup.waitFor({ timeout: 3500 });
        assert.equal(await control.getAttribute('aria-controls'), await popup.getAttribute('id'));
        await page.keyboard.press('End');
        assert.ok(await popup.evaluate((menu) => menu.contains(document.activeElement)));
        await page.keyboard.press('Escape');
        await popup.waitFor({ state: 'hidden', timeout: 3500 });
        assert.ok(await control.evaluate((el) => document.activeElement === el));
        assert.equal(await control.inputValue(), before);
      }
      await control.click({ timeout: 5000 });
      await popup.waitFor({ timeout: 3500 });
      await page.mouse.move(2, 2);
      await settle();
      const bounds = await popup.boundingBox();
      const viewport = page.viewportSize();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1);
      assert.ok(await popup.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (viewport.width < 768) {
        assert.ok((await control.boundingBox()).height >= 44);
        assert.ok(
          await popup
            .getByRole('option')
            .evaluateAll((items) => items.every((item) => item.getBoundingClientRect().height >= 44))
        );
      }
      const options = await control.evaluate((el) =>
        Array.from(el.options)
          .filter((option) => !option.hidden)
          .map((option) => ({
            value: option.value,
            disabled: option.disabled,
            selected: option.selected,
          }))
      );
      const items = popup.getByRole('option');
      assert.deepEqual(
        await items.evaluateAll((els) =>
          els.map((el) => ({
            value: el.dataset.value,
            disabled: el.disabled,
            selected: el.getAttribute('aria-selected') === 'true',
          }))
        ),
        options
      );
      if (screenshot)
        await page.screenshot({ path: context.pathInArtifacts(screenshot + '.png'), animations: 'disabled' });
      if (value === undefined) {
        await page.keyboard.press('Escape');
      } else {
        const index =
          typeof value === 'number' ? value : options.findIndex((option) => option.value === value);
        assert.ok(options[index] && !options[index].disabled);
        await items.nth(index).click({ timeout: 3500 });
        assert.equal(await control.inputValue(), options[index].value);
      }
      await popup.waitFor({ state: 'hidden', timeout: 3500 });
      assert.equal(await control.getAttribute('aria-expanded'), 'false');
    };
    const checkDecision = async (group) => {
      await settle();
      const box = await group.evaluate((element) => {
        const rect = (el) => {
          const { top, bottom, left, right } = el.getBoundingClientRect();
          return { top, bottom, left, right, center: (top + bottom) / 2 };
        };
        const title = rect(element.querySelector('h4'));
        const description = rect(element.querySelector('h4 + p'));
        const icon = rect(element.querySelector('svg'));
        const [cancel, confirm] = [...element.querySelectorAll('button')].slice(-2).map(rect);
        return {
          width: element.clientWidth,
          overflow: element.scrollWidth - element.clientWidth,
          copyCenter: (title.top + description.bottom) / 2,
          copyRight: Math.max(title.right, description.right),
          copyBottom: description.bottom,
          copyLines: Math.round(
            (description.bottom - description.top) /
              parseFloat(getComputedStyle(element.querySelector('h4 + p')).lineHeight)
          ),
          icon,
          cancel,
          confirm,
        };
      });
      assert.ok(box.overflow <= 1, 'the confirmation must fit its own card');
      if (box.width >= 740) {
        assert.ok(Math.abs(box.cancel.center - box.copyCenter) <= 1, 'actions beside the confirmation copy');
        assert.ok(Math.abs(box.confirm.center - box.copyCenter) <= 1, 'both actions on the same row');
        assert.ok(Math.abs(box.icon.center - box.copyCenter) <= 1, 'icon centered with the copy');
        assert.ok(box.copyRight < box.cancel.left && box.cancel.right < box.confirm.left);
      } else if (box.width < 500) {
        assert.ok(box.cancel.top > box.copyBottom && box.confirm.top > box.copyBottom);
        assert.ok(box.cancel.bottom - box.cancel.top >= 44 && box.confirm.bottom - box.confirm.top >= 44);
      }
      return box;
    };
    const tabs = {
      overview: /^概览$|^Overview$/,
      capacity: /^容量与费用$|^Capacity and cost$/,
      peer: /^协作主机$|^Worker host$/,
      integration: /^组合验收$|^Combined review$/,
      site: /^执行现场$|^Execution site$/,
      topology: /^本机校验试点$|^Local verification pilot$/,
      feedback: /^反馈复核$|^Feedback review$/,
      knowledge: libraryFlow ? /^知识库$|^Knowledge library$/ : /^项目知识$|^Project knowledge$/,
    };
    const tab = (key) => board.getByRole('tab', { name: tabs[key] });
    const expectPanel = async (key) => {
      const target = tab(key);
      await waitFor(
        async () => (await target.getAttribute('aria-selected')) === 'true',
        5000,
        key + ' selected',
        100,
        context.abortSignal
      );
      await board.getByRole('tabpanel').waitFor({ timeout: 5000 });
      assert.equal(await board.getByRole('tabpanel').count(), 1);
      assert.equal(await board.getByRole('tab', { selected: true }).count(), 1);
      assert.equal(await target.evaluate((el) => el.tabIndex), 0);
      interactions.tabSequence.push(key);
      return board.getByRole('tabpanel');
    };
    const openTab = async (key) => {
      const target = tab(key);
      await target.waitFor({ timeout: 6000 });
      if ((await target.getAttribute('aria-selected')) !== 'true') await target.click();
      return expectPanel(key);
    };
    const projectScreen = async (name, shell, target = board) => {
      await settle();
      const size = page.viewportSize();
      const height = Math.ceil((await target.boundingBox()).height + 170);
      // A nested workbench scrolls independently of the document. Keep its
      // width unchanged and fit the entire panel before capturing it.
      if (height > size.height) await page.setViewportSize({ ...size, height });
      try {
        await target.evaluate((el) =>
          el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        );
        await page.mouse.move(2, 2);
        await settle();
        if (shell) await capture(shell);
        await target.screenshot({ path: context.pathInArtifacts(name + '.png'), animations: 'disabled' });
      } finally {
        if (height > size.height) await page.setViewportSize(size);
      }
    };
    const selectRoot = async (root) => {
      const select = page.getByTestId('task-workspace-thread-select');
      const key = await waitFor(
        () =>
          select.evaluate(
            (el, id) =>
              Array.from(el.options).find((option) => {
                try {
                  return JSON.parse(option.value)[2] === id;
                } catch {
                  return false;
                }
              })?.value,
            root
          ),
        20000,
        'observed original Work',
        200,
        context.abortSignal
      );
      const quick = page.locator('details').filter({ has: select }).locator(':scope > summary');
      if (scenario === 'project-only' && ['open', 'narrow review'].includes(step)) {
        await settle();
        const list = page.getByTestId('task-board-list');
        const layout = await list.evaluate((parent) => {
          const rows = [...parent.querySelectorAll('[data-testid="task-board-list-row"]')];
          const headers = rows[0].previousElementSibling.querySelectorAll('span');
          return rows.map((row) => {
            const title = row.querySelector('button > span[title]').getBoundingClientRect();
            const status = row
              .querySelector('[data-testid="task-board-status-badge"]')
              .getBoundingClientRect();
            const actions = [...row.lastElementChild.querySelectorAll('button')].map((b) =>
              b.getBoundingClientRect()
            );
            return {
              width: Math.round(title.width),
              aligned:
                Math.abs(title.left - headers[0].getBoundingClientRect().left) <= 1 &&
                Math.abs(status.left - headers[1].getBoundingClientRect().left) <= 1,
              overflow: row.scrollWidth - row.clientWidth,
              touch: actions.every((r) => r.width >= 44 && r.height >= 44),
            };
          });
        });
        assert.equal(layout.length, 3);
        assert.ok(
          layout.every((row) => row.width >= 88 && row.aligned && row.overflow <= 1),
          JSON.stringify(layout)
        );
        if (page.viewportSize().width < 768) assert.ok(layout.every((row) => row.touch));
        if (page.viewportSize().width === 390) {
          const filter = list.getByRole('button', {
            name: /^(已回复，结果未确认|Replied, outcome unconfirmed)/,
          });
          const lines = await filter.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el.firstChild);
            return range.getClientRects().length;
          });
          const chinese = (await filter.innerText()).includes('已回复');
          assert.ok(lines > 0 && lines <= (chinese ? 1 : 2), 'avoid an orphan beside the status count');
        }
        await projectScreen(step === 'narrow review' ? 'board-list-narrow' : 'board-list', undefined, list);
      }
      if (!(await select.isVisible())) await quick.click({ timeout: 5000 });
      const image =
        scenario === 'project-only'
          ? { open: 'workbench-picker', 'narrow review': 'workbench-picker-narrow' }[step]
          : undefined;
      await pick(select, key, image);
      if (await select.isVisible()) await quick.click({ timeout: 5000 });
      await click(/^团队项目$|^Team projects$/);
    };
    try {
      await refill?.configure(page, origin);
      await session.open();
      await page.getByTestId('task-workspace-button').waitFor({ timeout: 40000 });
      if (directProject) {
        step = 'create directly from an empty board';
        await page.getByTestId('task-workspace-button').click();
        await page.getByRole('button', { name: /^任务列表$|^Task list$/ }).waitFor({ timeout: 8000 });
        await page.getByTestId('team-projects-tab').click({ timeout: 8000 });
        const projects = page.getByTestId('team-projects');
        const newProject = projects.getByRole('button', { name: /^新建项目$|^New project$/ });
        await newProject.waitFor({ timeout: 20000 });
        await projects
          .getByRole('heading', { name: /创建第一个团队项目|Create your first team project/ })
          .waitFor({ timeout: 20000 });
        await page.screenshot({ path: context.pathInArtifacts('team-board.png') });
        await newProject.click({ timeout: 20000 });
        const form = await fillTeamProjectForm({
          page, context, titles, fourMembers, verification, partialDependency, chain, parallelProject,
          independentWork, coordinator: variant === 'new-project', counts,
        });
        await page.screenshot({ path: context.pathInArtifacts('team-form.png') });
        if (!sourceDesktop && !lostSave && !partialSave && !parallelProject && !workspaceProject) {
          step = 'reach a long plan in a short window';
          const size = page.viewportSize();
          await page.setViewportSize({ width: 880, height: 540 });
          for (let i = 0; i < 5; i++) await form.getByRole('button', { name: /添加任务|Add task/ }).click();
          const save = form.getByRole('button', { name: /^保存项目$|^Save project$/ });
          await save.scrollIntoViewIfNeeded({ timeout: 3000 });
          const box = await save.boundingBox();
          assert.ok(box && box.y >= 0 && box.y + box.height <= 540);
          for (let i = 0; i < 5; i++) {
            await form
              .getByRole('button', { name: /^移除|^Remove/ })
              .last()
              .click();
          }
          assert.equal(await form.getByRole('textbox').count(), 3);
          await page.setViewportSize(size);
        }
        await form.getByRole('button', { name: /^保存项目$|^Save project$/ }).click();
        if (lostSave || partialSave) {
          step = 'recover saved project without starting another conversation';
          await form.getByRole('alert').waitFor({ timeout: 20000 });
          assert.equal(saveInterrupted, true);
          await form
            .getByRole('button', { name: /继续核对并保存|Check and continue saving/ })
            .click({ timeout: 5000 });
        }
        step = 'open saved project';
        await board.getByRole('button', { name: /^仅生成报告$|^Generate reports only$/ }).waitFor({ timeout: 24000 });
        assert.equal(counts['turn/start'] ?? 0, 0);
        assert.equal(counts['thread/start'], 1);
        if (lostSave) assert.equal(counts['team/operation/read'], 1);
        assert.equal(counts['team/work/create'], partialSave ? 2 : 1);
        assert.equal(counts['team/plan/save'], 1);
        assert.equal(modelCalls.report, 0);
        await board.screenshot({ path: context.pathInArtifacts('saved-project.png') });
        await page.screenshot({ path: context.pathInArtifacts('team-saved.png') });
        if (assignment) return await assignment({ plan, page, board, counts, errors, pick });
        if (workspaceProject) {
          if (scenario === 'workspace-project') {
            step = 'edit a deferred project without allocating a member';
            const initial = plan.nodes[1].nodeId;
            await board.getByRole('button', {name:/^编辑草稿$|^Edit draft$/}).click({timeout:12000});
            await board.getByRole('button', {name:/^(移除|Remove).*贪吃蛇的测试/}).click();
            await board.getByRole('textbox', {name:/首次任务要求|Initial instruction/}).fill('检查网页');
            await board.getByRole('button', {name:/^添加任务$|^Add task$/}).click();
            await board.getByRole('textbox', {name:/^(任务|Task) 2$/}).fill(testTitle);
            await board.getByRole('checkbox', {name:titles[1],exact:true}).check();
            await board.getByRole('button',{name:/^保存草稿$|^Save draft$/}).click();
            await board.getByTestId('workspace-members').waitFor({timeout:12000});
            assert.equal(counts['thread/start'],1);
            assert.equal(counts['turn/start'] ?? 0,0);
            assert.equal(counts['team/plan/save'],2);
            assert.notEqual(plan.nodes[1].nodeId,initial);
            assert.deepEqual(plan.nodes[1].dependsOn,[plan.nodes[0].nodeId]);
            assert.equal(plan.nodes[1].workId, 'slot-' + plan.nodes[1].nodeId);
          }
          if (scenario === 'workspace-from-report') {
            await click(/^仅生成报告$|^Generate reports only$/);
            await click(/^确认$|^Confirm$/);
            await board.getByRole('button', {name: /^核对成果$|^Review result$/}).waitFor({timeout: 20000});
            assert.equal(modelCalls.report, 2);
          }
          if (refill) await refill.prepare(board);
          step = 'review the workspace handoff';
          const execution = board.getByTestId('project-execution');
          const { start, preview } = await previewExecution({
            execution, context, page, titles, workspace, counts, refill, observedRun, verification, plan,
          });
          step = 'dispatch development then testing via distinct member conversations';
          if (verification) return await verification.verify({
            workspace, page, execution, context, counts, plan, observedRun, errors, git, successfulResumes,
          });
          if (refill) return await refill.verify({ page, execution, counts, createdMembers, observedRun, plan, memberBriefs, errors });
          if (lifecycleCheck) return await verifyWorkspaceLifecycle({
            scenario, listStop, page, projectTitle, release: () => { releaseMembers = true; }, arrived, context, counts, execution, observedRun, errors, plan, experience,
          });
          if (disconnect) {
            step = 'continue the original run after all browser connections close';
            await waitFor(() => arrived.size === 1, 30000, 'developer admitted', 100, context.abortSignal);
            observedRun.assertStarted(counts, 1);
            assert.ok(observedRun.hosted, 'the disconnect scenario requires teamRunV2');
            if (sourceDesktop) {
              step = 'complete handoff with the desktop process fully exited';
              return await verifyIndependentGateway({ session, projectTitle, context, counts, plan, observedRun, variant, approvalProbe,
                release: () => { releaseMembers = true; }, finished: () => actualChecks === 1 });
            }
            await verifyDisconnectedRun({ page, projects, projectTitle, context, counts,
              release: () => { releaseMembers = true; }, finished: () => actualChecks === 1 });
          }
          if (chain) {
            step='keep dispatch live while the design conversation is open';
            await waitFor(()=>designStarted,25000,'design request',100,context.abortSignal);
            observedRun.assertStarted(counts, 1);
            await execution.getByRole('button',{name:/贪吃蛇游戏原型设计/}).click();
            const input=page.getByTestId('chat-message-input');
            await input.waitFor({timeout:15000});
            if(steer) {
              await input.fill('快点结束');
              await page.getByTestId('send-message-button').click({timeout:8000});
              const button=page.locator('[data-testid^="queue-guidance-button-"]').first();
              if(!await button.isVisible()) {
                const toggle=page.locator('[data-status-item="queue"] button[aria-expanded="false"]').first();
                if(await toggle.isVisible()) await toggle.click();
              }
              if(!counts['turn/steer']) await button.click({timeout:8000});
              await waitFor(()=>counts['turn/steer']===1,10000,'original design steer',100,context.abortSignal);
            }
            releaseDesign=true;
            await waitFor(()=>actualChecks===1,65000,'automatic handoff with board closed',100,context.abortSignal);
            assert.equal(steerObserved,steer);
            assert.equal(counts['turn/interrupt']??0,0);
            await page.getByTestId('task-workspace-button').click();
            await page.getByTestId('team-projects-tab').click();
            await projects.getByText(projectTitle,{exact:true}).first().click({timeout:12000});
            if (lostHandoff && observedRun.hosted) await recheckHostedRun(execution);
            assert.equal(receiptFaults,lostHandoff ? 2:0);
          }
          if (independentWork || pausedWork) {
            step = 'verify active members and unallocated downstream session';
            const activeCount = independentWork ? 2 : 1;
            await waitFor(() => arrived.size === activeCount, 30000, 'independent member admissions', 100, context.abortSignal);
            observedRun.assertStarted(counts, activeCount);
            await execution.locator('[data-member-state="running"]').nth(activeCount - 1).waitFor({timeout:12000});
            await page.screenshot({ path: context.pathInArtifacts('members-in-flight.png') });
            if (pausedWork) {
              await execution.getByRole('button',{name:/暂停后续派发|Pause new tasks/}).click();
              await execution.getByRole('button',{name:/继续未提交任务|Continue remaining/}).waitFor({timeout:12000});
            }
            releaseMembers = true;
            if (pausedWork) {
              await execution.locator('[data-member-state="completed"]').waitFor({timeout:20000});
              observedRun.assertStarted(counts, 1);
              if (observedRun.hosted) await editPausedPlan(board, context, counts);
              await execution.getByRole('button',{name:/继续未提交任务|Continue remaining/}).click();
              await preview.getByRole('button',{name:/^确认执行$|^Confirm execution$/}).click();
            }
          }
          if (activity) await activity.verify(page, execution, projects, projectTitle);
          await waitFor(() => actualChecks === 1, 60000, 'real developer write and tester checks', 100, context.abortSignal);
          await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({timeout:15000});
          observedRun.assertCompleted(counts, plan);
          await context.writeArtifactJson('member-briefs.json',[...memberBriefs.values()]);
          if (coordinate) {
            await context.writeArtifactJson('communication.json',communication);
            assert.equal(communication.failure,undefined);
            assert.ok(communication.loaded && communication.sent && communication.replied);
            assert.equal(communication.delivered,communication.replied);
          }
          assert.equal(memberBriefs.size,createdMembers.length);
          const lastMember=createdMembers.at(-1);
          for (const id of createdMembers) {
            const entry=memberBriefs.get(id);
            assert.equal(entry.system,true,'the team role must reach the provider system message');
            assert.equal(entry.privateDataInSystem,false,'peer identifiers stay in the user brief');
            assert.equal(entry.parallel, independentWork && (id!==lastMember || partialDependency));
            const related=chain ? createdMembers.slice(Math.max(0,createdMembers.indexOf(id)-1),createdMembers.indexOf(id)) :
              id===lastMember ? createdMembers.slice(0,-1) :
              independentWork ? createdMembers.slice(0,-1).filter(other=>other!==id) : [];
            assert.deepEqual(entry.peers,related);
          }
          if (independentWork) assert.equal(await readFile(resolve(workspace,'keyboard.txt'),'utf8'),'ArrowRight ArrowUp');
          assert.equal(await readFile(resolve(workspace,'snake.html'),'utf8'), implementation);
          assert.equal(await readFile(resolve(workspace,'snake.test.cjs'),'utf8'), testScript);
          if (!sourceDesktop) {
            const isolated = await page.context().browser().newContext();
            try {
              const game = await isolated.newPage();
              await game.setContent(await readFile(resolve(workspace,'snake.html'),'utf8'));
              await game.keyboard.press('ArrowRight');
              assert.equal(await game.locator('output').innerText(), '1');
              for (let i=0;i<5;i++) await game.keyboard.press('ArrowUp');
              assert.equal(await game.locator('output').innerText(), 'Game over');
            } finally { await isolated.close(); }
          }
          if (scenario !== 'workspace-from-report')
            assert.equal(await board.getByText(/^报告进度$|^Report progress$/).count(),0);
          await page.screenshot({ path: context.pathInArtifacts('workspace-members.png') });
          await execution.getByRole('button',{name:/贪吃蛇的测试/}).click();
          await page.getByText(completed, { exact: true }).last().waitFor({ timeout: 12000 });
          const sidebarRow = id => page.locator('[data-testid^="runtime-local-task-row-"][data-testid$="' + id + '"]');
          await sidebarRow(lastMember).first().waitFor({timeout:10000});
          assert.equal(await sidebarRow(plan.threadId).count(),0,'a project registration must not appear as an empty chat');
          await page.screenshot({ path: context.pathInArtifacts('workspace-tools.png') });
          step = 'open session communications without moving the dialog or search field';
          if (!sourceDesktop) await page.setViewportSize({ width: 800, height: 600 });
          await page.evaluate(() => {
            const selector = '[data-testid="session-messages-dialog"]';
            const frames = [];
            const observe = () => {
              const panel = document.querySelector(selector);
              const search = panel?.querySelector('[data-testid="session-message-search"] input');
              if (!panel || !search) return;
              const box = panel.getBoundingClientRect(), field = search.getBoundingClientRect();
              if (!box.width) return;
              const sample = [box.y, box.height, field.x, field.y, field.width];
              if (String(sample) !== String(frames.at(-1))) frames.push(sample);
            };
            const observer = new MutationObserver(observe);
            observer.observe(document.body, { childList: true, subtree: true, attributes: true });
            window.finishSessionPanelProbe = () => { observer.disconnect(); observe(); return frames; };
          });
          await page.getByTestId('session-messages-open').click({timeout: 5000});
          await page.getByTestId('session-message-target').first().waitFor({timeout: 10000});
          await settle();
          const frames = await page.evaluate(() => window.finishSessionPanelProbe());
          await context.writeArtifactJson('session-panel-positions.json', { frames });
          await page.screenshot({ path: context.pathInArtifacts('session-dialog.png') });
          assert.ok(frames.length > 0 && frames.every(row => row.every((v, i) => Math.abs(v - frames[0][i]) <= 1)),
            'the dialog and search field should not move when policy and targets arrive');
          await page.getByTestId('session-messages-dialog-close').click();
          if (!sourceDesktop) await page.setViewportSize({ width: 1440, height: 1080 });
          step = 'restore the workspace receipt';
          await page.reload({waitUntil:'domcontentloaded'});
          await page.getByTestId('task-workspace-button').click({ timeout: 20000 });
          await page.getByTestId('team-projects-tab').click();
          await projects.getByText(projectTitle,{exact:true}).first().click({timeout:12000});
          await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout: 10000 });
          assert.equal(await sidebarRow(plan.threadId).count(),0,'the board record stays hidden after a reload');
          assert.equal(await start.count(), 0);
          if (partialDependency) {
            assert.equal(reachedTestWhileFirstActive,true);
            assert.deepEqual(await board.locator('[data-edge]').evaluateAll(rows=>rows.map(row=>row.dataset.edge)),['2-3']);
          }
          assert.equal(counts['turn/start'] ?? 0, observedRun.hosted ? 0 : titles.length - 1);
          observedRun.assertCompleted(counts, plan);
          assert.equal(counts['team/start'] ?? 0, scenario === 'workspace-from-report' ? 1 : 0);
          assert.equal(actualChecks, 1);
          assert.deepEqual(errors, []);
          await context.writeArtifactJson('team-ui.json',{step,counts,modelCalls,actualChecks,errors,dispatched,run:observedRun.evidence(),experience,
            root:plan.threadId,expected:createdMembers,memberTiming,steerObserved,receiptFaults,communication,platform:process.platform,synthetic:true});
          return;
        }
        if (reportControls) return await reportControls.verify({ page, context, board, projectTitle, counts, modelCalls, errors });
        step = 'execute direct project';
        await click(/^仅生成报告$|^Generate reports only$/);
        await click(/^确认$|^Confirm$/);
        if (recoveryProject) return await verifyReportRecovery({
          context, page, board, projects, form, projectTitle, reports, counts, modelCalls, errors, network, experience, theme,
        });
        if (parallelProject) {
          // Hold both upstream streams until both independent requests exist.
          await waitFor(() => independent.size === 2, 12000, 'two concurrent reports', 50, context.abortSignal);
          await board
            .locator('dl > div')
            .filter({ hasText: /活动中|Active/ })
            .locator('dd')
            .filter({ hasText: /^2$/ })
            .waitFor({ timeout: 8000 });
          await board
            .locator('dl > div')
            .filter({ hasText: /阻塞|Blocked/ })
            .locator('dd')
            .filter({ hasText: /^1$/ })
            .waitFor({ timeout: 2000 });
          await page.screenshot({ path: context.pathInArtifacts('team-running.png') });
          releaseReports = true;
        }
        await board.getByRole('button', { name: /^核对成果$|^Review result$/ }).waitFor({ timeout: 20000 });
        await click(/^核对成果$|^Review result$/);
        await board.locator('article').first().waitFor({ timeout: 8000 });
        assert.equal(modelCalls.report, reports.length);
        assert.equal(modelCalls.unknown, 0);
        await board.screenshot({ path: context.pathInArtifacts('project-review.png') });
        await page.screenshot({ path: context.pathInArtifacts('team-review.png') });
        step = 'approve direct project';
        await click(/^通过验收$|^Accept result$/);
        await click(/^确认$|^Confirm$/);
        await waitFor(
          () => teamReplies.some((r) => r.method === 'team/review/record' && r.graphState === 'completed'),
          10000,
          'direct review receipt',
          100,
          context.abortSignal
        );
        step = 'reopen team project';
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByTestId('task-workspace-button').waitFor({ timeout: 30000 });
        if (!(await page.getByTestId('team-projects-tab').count()))
          await page.getByTestId('task-workspace-button').click();
        await page.getByTestId('team-projects-tab').click();
        await projects.getByText(projectTitle, { exact: true }).first().click({ timeout: 12000 });
        await board.getByRole('button', { name: /^核对成果$|^Review result$/ }).waitFor({ timeout: 12000 });
        assert.equal(counts['team/start'], 1);
        assert.equal(counts['team/work/create'], partialSave ? 2 : 1);
        assert.equal(counts['thread/start'], 1);
        assert.equal(modelCalls.report, reports.length);
        assert.deepEqual(errors, []);
        await context.writeArtifactJson('team-ui.json', { step, counts, modelCalls, errors, experience, synthetic: true });
        return;
      }
      step = 'admit';
      for (let i = 0; i < 3; i++) {
        await action('runtime.tasks.create', {
          deviceId: 'local',
          taskId: 'original-' + i,
          workspacePath: workspace,
          ...(expert && i === 2 ? { agentDefinition: expert } : {}),
          executionRequest: { prompt: titles[i] },
        });
        await waitFor(() => turns.length > i, 25000, 'owned turn completion', 100, context.abortSignal);
        assert.equal(turns[i], 'completed');
      }
      const admitted = await waitFor(
        async () => {
          const { items } = await action('runtime.continuousWork.list', {
            deviceId: 'local',
            workspacePath: workspace,
          });
          return items?.length === 3 ? items : null;
        },
        20000,
        'three admitted Works',
        200,
        context.abortSignal
      );
      const works = titles.map((title) => admitted.find((work) => work.title === title));
      assert.ok(works.every(Boolean), 'The three native work titles match the synthetic Chinese inputs');
      assert.equal(new Set(works.map((work) => work.workId)).size, 3);
      assert.equal(modelCalls.createGoal, 3);
      assert.equal(modelCalls.acknowledge, 3);
      const attachOriginal = async () => {
        const detached = board.getByText(
          /请先在本设备打开原会话|Open the original conversation on this device/
        );
        if (await detached.isVisible()) {
          // Reload restores the receipt lookup, not permission to write to the
          // original thread. Reattach via the real conversation before sharing.
          const previousStep = step;
          step = 'reattach original task';
          const owner = works[0].threadId;
          const before = successfulResumes.get(owner) ?? 0;
          await detached
            .locator('..')
            .getByRole('button', { name: /打开原会话|Open original conversation/ })
            .click();
          await page.waitForURL((url) => url.pathname === '/runtime-tasks');
          await waitFor(
            () => (successfulResumes.get(owner) ?? 0) > before,
            12000,
            'original owner reattached',
            100,
            context.abortSignal
          );
          // The resume receipt precedes installation of the usable client. Wait
          // for the actual restored conversation before leaving the route.
          await page.waitForFunction(() => document.body.innerText.includes('已记录本次检查目标。'), null, {
            timeout: 12000,
          });
          await page.getByTestId('chat-message-input').waitFor({ state: 'visible', timeout: 12000 });
          await settle();
          if (page.viewportSize().width < 700) {
            await page.goBack({ waitUntil: 'domcontentloaded' });
            await page.waitForURL((url) => url.pathname === '/tasks', { timeout: 6000 });
          } else await page.getByTestId('task-workspace-button').click();
          await selectRoot(works[0].workId);
          await click(projectTitle);
          await expectPanel('overview');
          if (await detached.isVisible()) {
            await click(/^刷新状态$|^Refresh status$/);
            await detached.waitFor({ state: 'hidden', timeout: 6000 });
          }
          step = previousStep;
          return true;
        }
        return false;
      };
      step = 'open';
      await page.getByTestId('task-workspace-button').click();
      await selectRoot(works[0].workId);
      await board.getByRole('button', { name: /^新建项目$|^New project$/ }).waitFor({ timeout: 8000 });
      assert.equal(counts['team/plan/save'] ?? 0, 0);
      await capture('empty-workbench');
      await board.screenshot({ path: context.pathInArtifacts('empty-projects.png') });
      step = 'edit';
      await click(/^新建项目$|^New project$/);
      await board.getByRole('textbox', { name: /项目名称|Project title/ }).fill(projectTitle);
      for (const source of works.slice(1)) {
        await pick(
          board.getByRole('combobox'),
          JSON.stringify([source.threadId, source.workId]),
          scenario === 'project-only' && source === works[1] ? 'project-picker' : undefined
        );
        await click(/^添加任务$|^Add task$/);
      }
      step = 'explicit priority';
      assert.equal(interactions.policyNegotiated, true);
      const priorities = board.getByRole('button', { name: /^高$|^High$/ });
      assert.equal(await priorities.count(), 2);
      await priorities.first().click();
      assert.equal(await priorities.first().getAttribute('aria-pressed'), 'true');
      assert.equal(await priorities.last().getAttribute('aria-pressed'), 'false');
      if (expert) {
        step = 'explicit published expert';
        const pin = board.getByRole('checkbox', { name: /回归测试专家.*1[.]0/ });
        await pin.waitFor({ timeout: 8000 });
        assert.equal(await pin.isChecked(), false);
        await pin.check();
        assert.equal(await pin.isChecked(), true);
      }
      step = 'dependency suggestion confirmation';
      await click(/^用模型建议依赖$|^Suggest dependencies with a model$/);
      await board.getByText(/本次调用可能产生费用|This request may incur charges/).waitFor({ timeout: 6000 });
      const cancelSuggestion = board.getByRole('button', { name: /^取消模型建议$|^Cancel model request$/ });
      await waitFor(
        () => cancelSuggestion.evaluate((el) => el === document.activeElement),
        4000,
        'initial safe cancel focus',
        50,
        context.abortSignal
      );
      interactions.costCancelFocused = true;
      await page.keyboard.press('Escape');
      await cancelSuggestion.waitFor({ state: 'hidden', timeout: 4000 });
      interactions.costEscape = true;
      assert.equal(counts['team/plan/suggest'] ?? 0, 0);
      await click(/^用模型建议依赖$|^Suggest dependencies with a model$/);
      await click(/^取消模型建议$|^Cancel model request$/);
      assert.equal(counts['team/plan/suggest'] ?? 0, 0);
      assert.equal(counts['team/plan/save'] ?? 0, 0);
      step = 'model suggestion';
      await click(/^用模型建议依赖$|^Suggest dependencies with a model$/);
      const costPanel = board.getByRole('group', {
        name: /用模型建议依赖|Suggest dependencies with a model/,
      });
      await costPanel.waitFor({ timeout: 6000 });
      const decision = await checkDecision(costPanel);
      if (decision.width >= 1086 && (await costPanel.innerText()).includes('本次调用'))
        assert.equal(decision.copyLines, 1, 'keep the cost disclosure together at full width');
      await costPanel.screenshot({ path: context.pathInArtifacts('suggest-cost.png') });
      await capture('model-authorization', costPanel);
      if (scenario === 'project-only') {
        const initialSize = page.viewportSize();
        await page.setViewportSize({ width: 768, height: 844 });
        await checkDecision(costPanel);
        await page.setViewportSize(initialSize);
        await settle();
        assert.equal(counts['team/plan/suggest'] ?? 0, 0);
      }
      assert.equal(modelCalls.suggest, 0);
      await click(/^授权调用一次$|^Authorize one request$/);
      await board.getByText(/已填入建议|Suggestions applied/).waitFor({ timeout: 12000 });
      assert.equal(counts['team/plan/suggest'], 1);
      assert.equal(interactions.suggestedPriority, 'high');
      assert.equal(await priorities.first().getAttribute('aria-pressed'), 'true');
      assert.equal(counts['team/plan/save'] ?? 0, 0);
      assert.equal(counts['team/start'] ?? 0, 0);
      const deps = board.getByRole('checkbox', { name: /^(梳理登录异常与复现步骤|复核修复方案与回归范围)$/ });
      if (expert)
        assert.equal(await board.getByRole('checkbox', { name: /回归测试专家.*1[.]0/ }).isChecked(), true);
      assert.equal(await deps.nth(0).isChecked(), false);
      assert.equal(await deps.nth(1).isChecked(), true);
      await projectScreen('suggestion');
      await settle();
      const draftRows = await board.locator('fieldset li > span').evaluateAll((spans) =>
        spans
          .filter((el) => /^(01|02)$/.test(el.textContent.trim()))
          .map((el) => {
            const title = el.parentElement.querySelector('h4');
            const marker = el.getBoundingClientRect();
            const heading = title.getBoundingClientRect();
            const numberCenter = marker.top + marker.height / 2;
            const titleCenter = heading.top + heading.height / 2;
            return {
              number: el.textContent.trim(),
              title: title.textContent.trim(),
              numberHeight: marker.height,
              titleHeight: heading.height,
              numberCenter,
              titleCenter,
              delta: Math.abs(numberCenter - titleCenter),
            };
          })
      );
      interactions.draftLayout = { viewport: page.viewportSize().width, rows: draftRows };
      await context.writeArtifactJson('draft-layout.json', interactions.draftLayout);
      assert.equal(interactions.draftLayout.viewport, 1440);
      assert.deepEqual(
        draftRows.map((row) => row.number),
        ['01', '02']
      );
      assert.deepEqual(
        draftRows.map((row) => row.title),
        titles.slice(1)
      );
      for (const row of draftRows) {
        assert.ok(row.numberHeight > 0 && row.titleHeight > 0, 'Draft number and title are visible');
        assert.ok(
          row.delta <= 1,
          'Draft ' + row.number + ' is vertically centered on its title within one CSS pixel'
        );
      }
      step = 'manual edges';
      await deps.nth(1).uncheck();
      assert.equal(await deps.nth(1).isChecked(), false);
      await deps.nth(0).check();
      await deps.nth(1).check();
      await click(/^校验依赖$|^Validate dependencies$/);
      await waitFor(
        () => teamReplies.some((r) => r.method === 'team/plan/validate' && r.code === -32602),
        5000,
        'cycle refusal',
        100,
        context.abortSignal
      );
      await board.getByRole('alert').waitFor({ timeout: 8000 });
      assert.equal(counts['team/start'] ?? 0, 0);
      await deps.nth(0).uncheck();
      await click(/^保存草稿$|^Save draft$/);
      step = 'project keyboard navigation';
      await expectPanel('overview');
      assert.equal(interactions.savedPriority, 'high');
      if (expert) assert.equal(interactions.exactExpert, true);
      await board
        .getByText(/^高优先级$|^High priority$/)
        .first()
        .waitFor({ timeout: 6000 });
      await tab('overview').focus();
      await page.keyboard.press('ArrowRight');
      const nextTab = capacityFlow ? 'capacity' : process.platform === 'linux' ? 'topology' : 'feedback';
      await waitFor(
        () => tab(nextTab).evaluate((el) => el === document.activeElement),
        4000,
        'keyboard tab focus',
        50,
        context.abortSignal
      );
      if ((await tab(nextTab).getAttribute('aria-selected')) !== 'true') await page.keyboard.press('Enter');
      await expectPanel(nextTab);
      if (capacityFlow) {
        await board.getByTestId('team-capacity').getByRole('progressbar').first().waitFor({ timeout: 8000 });
        assert.equal(counts['team/capacity/read'], 1);
        assert.equal(counts['team/start'] ?? 0, 0);
      }
      await page.keyboard.press('ArrowLeft');
      await waitFor(
        () => tab('overview').evaluate((el) => el === document.activeElement),
        4000,
        'keyboard reverse tab focus',
        50,
        context.abortSignal
      );
      if ((await tab('overview').getAttribute('aria-selected')) !== 'true')
        await page.keyboard.press('Enter');
      await expectPanel('overview');
      if (process.platform === 'linux') {
        step = 'local topology';
        await openTab('topology');
        await click(/^校验本机执行顺序$|^Check local execution order$/);
        const settled = board.getByText(/使用 3，剩余 97|3 units used, 97 remaining/);
        await settled.waitFor({ timeout: 6000 });
        await click(/^核对校验回执$|^Check verification receipt$/);
        await waitFor(
          () => counts['team/local-check'] === 2,
          5000,
          'second verification receipt',
          100,
          context.abortSignal
        );
        await settled.waitFor({ timeout: 6000 });
        await projectScreen('topology');
      }
      step = 'feedback';
      await openTab('feedback');
      if (feedbackFlow) {
        step = 'feedback import and isolation';
        const desk = board.getByTestId('feedback-desk');
        await desk.waitFor({ timeout: 6000 });
        const reportsFile = [
          ['login', 'bug', '重试登录后又跳回登录页'],
          ['login', 'bug', '弱网环境下连续重试会丢失会话'],
          ['save', 'bug', '保存成功后重新打开仍为旧版本'],
          ['save', 'bug', '刷新后看不到刚才的修改'],
          ['menu', 'resolved', '菜单标题与帮助页不一致'],
          ['steps', 'missing', '偶尔出现空白页，缺少复现步骤'],
          ['hidden', 'bug', 'Contact private-fixture@example.invalid'],
          ['shortcut', 'idea', '支持使用键盘切换工作区'],
        ].map(([issue, kind, title], index) => ({ id: 'F0' + (index + 1), issue, kind, title }));
        const importBatch = async () => {
          await desk.getByTestId('feedback-input-file').setInputFiles({
            name: 'reports.json',
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify(reportsFile)),
          });
          await desk
            .locator('p[aria-live=polite]')
            .filter({ hasText: /8 条反馈 · 6 个归并项 · 2 项待确认|8 reports · 6 groups · 2 candidates/ })
            .waitFor({ state: 'attached' });
        };
        await importBatch();
        assert.doesNotMatch(await desk.innerText(), /F07|private-fixture/);
        const metricGeometry = await desk.getByTestId('feedback-metrics').evaluate((el) => {
          const cards = [...el.children];
          const delta = (read) => Math.max(...cards.map(read)) - Math.min(...cards.map(read));
          const icons = cards.map((card) => card.querySelector('svg').innerHTML);
          return {
            icons: new Set(icons).size,
            rows: ['dt', 'dd'].map((k) => delta((card) => card.querySelector(k).getBoundingClientRect().top)),
            bottom: delta((card) => card.getBoundingClientRect().bottom),
          };
        });
        assert.equal(metricGeometry.icons, 4);
        assert.ok([...metricGeometry.rows, metricGeometry.bottom].every((d) => d <= 1));
        await projectScreen('feedback-groups');
        await click(/^F01 · F02$/);
        const form = desk.getByTestId('feedback-assignment');
        const grade = form.getByRole('combobox', { name: /优先级|Priority/ });
        const implement = form.getByRole('combobox', { name: /实现工作|Implementation work/ });
        const verify = form.getByRole('combobox', { name: /独立复核工作|Independent review work/ });
        const consent = form.getByRole('checkbox');
        await pick(grade, 'P1', 'feedback-picker');
        await pick(implement, 'step-1');
        await waitFor(
          () =>
            verify.evaluate((el) =>
              [...el.options].some((option) => option.value === 'step-1' && option.disabled)
            ),
          4000,
          'implementation excluded from review',
          80,
          context.abortSignal
        );
        assert.equal(await implement.inputValue(), 'step-1');
        await pick(verify, 'step-2', 'feedback-reviewer-picker');
        assert.equal(await consent.isEnabled(), false);
        await form.getByTestId('feedback-source-file').setInputFiles(resolve(workspace, 'login.ts'));
        await form.getByRole('spinbutton').fill('2');
        await consent.check();
        await pick(grade, 'P2');
        assert.equal(await consent.isChecked(), false);
        await pick(grade, 'P1');
        await consent.check();
        await projectScreen('feedback-grade');
        await click(/^保存跟进草稿$|^Save follow-up draft$/);
        await desk
          .getByText(/P1 · 已建草稿|P1 · Draft saved/)
          .first()
          .waitFor({ timeout: 8000 });
        assert.equal(counts['team/feedback/assign'], 1);
        assert.equal(counts['team/start'] ?? 0, 0);
        await desk
          .locator('summary')
          .filter({ hasText: /日报草稿|Daily report draft/ })
          .click();
        const daily = await desk.locator('textarea').inputValue();
        assert.match(daily, /F01, F02 · P1/);
        assert.doesNotMatch(daily, /F07|private-fixture|return false|弱网环境/);
        await projectScreen('feedback-linked');
        step = 'feedback duplicate import';
        await importBatch();
        await click(/^F01 · F02$/);
        await click(/^查找已有跟进$|^Find existing follow-up$/);
        await desk.getByTestId('feedback-detail').waitFor({ timeout: 6000 });
        assert.equal(counts['team/feedback/assign'], 1);
        interactions.feedbackMetrics = metricGeometry;
        step = 'start follow-up from existing projects';
        await click(/^所有项目$|^All projects$/);
        await click(/\[P1\]\[login\]/);
        await expectPanel('overview');
      } else {
        await click(/^载入 8 条合成反馈$|^Load 8 synthetic reports$/);
        await board
          .getByText(/8 条反馈 · 6 个归并项 · 2 项待确认|8 reports · 6 groups · 2 candidates/, {
            exact: true,
          })
          .first()
          .waitFor({ timeout: 5000 });
        await click(/^F01 · F02$/);
        const selector = (name) =>
          board.locator('select').filter({ has: page.locator('option').filter({ hasText: name }) });
        const implementation = selector(/实现工作|Implementation work/);
        const reviewer = selector(/独立复核工作|Independent review work/);
        await pick(implementation, 1);
        await pick(reviewer, 2);
        assert.equal(await implementation.inputValue(), 'step-1');
        assert.equal(await reviewer.inputValue(), 'step-2');
        await openTab('overview');
        assert.equal(
          await board.getByRole('button', { name: /^保存跟进草稿$|^Save follow-up draft$/ }).count(),
          0
        );
        await openTab('feedback');
        assert.equal(await implementation.inputValue(), 'step-1');
        assert.equal(await reviewer.inputValue(), 'step-2');
        assert.equal(counts['team/plan/save'], 1);
        interactions.feedbackRetained = true;
        await board.getByRole('checkbox', { name: /我已核对源码|I checked the source/ }).check();
        await projectScreen('feedback-config');
        await click(/^保存跟进草稿$|^Save follow-up draft$/);
        await board
          .getByText(/^草稿已保存$|^Draft saved$/)
          .first()
          .waitFor({ timeout: 5000 });
        assert.equal(counts['team/plan/save'], 2);
        await projectScreen('feedback');
        const daily = board.locator('summary').filter({ hasText: /日报草稿|Daily report draft/ });
        if (!(await daily.locator('..').evaluate((el) => el.open))) await daily.click();
        const dailyText = daily.locator('..').locator('textarea');
        await dailyText.waitFor({ timeout: 5000 });
        const dailyBody = await dailyText.inputValue();
        assert.match(dailyBody, /8 条反馈 · 6 个归并项 · 1 项待确认|8 reports · 6 groups · 1 candidate/);
        for (const id of ['F01', 'F02', 'F03', 'F04', 'F05', 'F06', 'F08']) assert.ok(dailyBody.includes(id));
        assert.match(dailyBody, /已隔离|Isolated/);
        assert.doesNotMatch(dailyBody, /F07|涉及个人信息|Private information/);
        interactions.dailyIsolation = true;
        await projectScreen('feedback-daily');
      }
      await openTab('overview');
      step = 'start';
      await click(/^开始项目$|^Start project$/);
      assert.equal(counts['team/start'] ?? 0, 0);
      const authorization = board.getByRole('group', { name: /^确认$|^Confirm$/ });
      await authorization.waitFor({ timeout: 6000 });
      assert.equal(counts['team/executor/read'], 1);
      assert.equal(await authorization.getByText('fixture · fixture', { exact: true }).count(), 2);
      assert.equal(counts['team/start'] ?? 0, 0);
      await authorization.screenshot({ path: context.pathInArtifacts('confirm-start.png') });
      await checkDecision(authorization);
      await capture('start-authorization', authorization);
      await projectScreen('execution-settings');
      assert.equal(modelCalls.report, 0);
      const readsBeforeStart = counts['team/read'] ?? 0;
      const repliesBeforeStart = teamReplies.length;
      await click(/^确认$|^Confirm$/);
      step = 'automatic overview refresh';
      await board
        .getByRole('button', { name: /^核对成果$|^Review result$/ })
        .waitFor({ state: 'visible', timeout: 12000 });
      const observed = teamReplies.slice(repliesBeforeStart);
      assert.ok(observed.some((r) => r.method === 'team/start' && r.graphState === 'running'));
      assert.equal(interactions.confirmedExecutor, true);
      assert.ok(observed.some((r) => r.method === 'team/read' && r.graphState === 'waiting_review'));
      const startRevision = observed.find((r) => r.method === 'team/start').revision;
      assert.ok(
        teamChanges.some((h) => h.revision > startRevision),
        'The owning socket received native progress'
      );
      assert.ok(
        teamChanges.every(
          (h, i) =>
            h.negotiated &&
            h.exact &&
            h.scoped &&
            Number.isSafeInteger(h.revision) &&
            (i === 0 || h.revision > teamChanges[i - 1].revision)
        ),
        'Only scoped increasing graph hints may reach the original client'
      );
      assert.equal(interactions.readAfterHint, true, 'An authenticated read confirms the notification');
      interactions.autoRefreshReads = counts['team/read'] - readsBeforeStart;
      assert.ok(interactions.autoRefreshReads > 0);
      assert.equal(counts['team/start'], 1);
      if (feedbackFlow) {
        step = 'feedback independent review and offline signature';
        await click(/^独立复核$|^Independent review$/);
        await expectPanel('feedback');
        const inspect = /^查看跟进$|^Inspect follow-up$/;
        await click(inspect);
        const desk = board.getByTestId('feedback-desk');
        const panel = desk.getByTestId('feedback-detail');
        const signInput = panel.getByTestId('feedback-signature-file');
        await signInput.waitFor({ state: 'attached', timeout: 8000 });
        for (const report of reports) await panel.getByText(report).first().waitFor({ timeout: 5000 });
        await settle();
        const evidenceLayout = await panel.evaluate((el) => {
          const cards = [...el.querySelectorAll('section')];
          const delta = (read) => Math.max(...cards.map(read)) - Math.min(...cards.map(read));
          const marks = [...el.querySelectorAll('svg')]
            .filter((n) => n.getClientRects().length)
            .map((n) => n.innerHTML);
          return {
            rows: ['h5', 'p', 'code'].map((k) =>
              delta((card) => card.querySelector(k).getBoundingClientRect().top)
            ),
            bottom: delta((card) => card.getBoundingClientRect().bottom),
            count: cards.length,
            icons: marks.length,
            distinct: new Set(marks).size,
          };
        });
        assert.equal(evidenceLayout.count, 2);
        assert.equal(evidenceLayout.icons, evidenceLayout.distinct);
        assert.ok([...evidenceLayout.rows, evidenceLayout.bottom].every((delta) => delta <= 1));
        interactions.feedbackEvidence = evidenceLayout;
        await desk.getByText(/核对下方两份报告|Check both reports/).waitFor({ timeout: 8000 });
        await projectScreen('feedback-evidence');
        const verdict = desk.getByRole('combobox', { name: /拟复核结论|Proposed decision/ });
        await pick(verdict, undefined, 'feedback-verdict-picker');
        await theme('dark');
        await projectScreen('feedback-dark');
        await pick(verdict, undefined, 'feedback-verdict-picker-dark');
        await theme('light');
        const payload = await session.downloadReviewFile(() => click(/^下载核对单$|^Download review file$/));
        const [ticket, decision, ...extra] = payload.toString('utf8').split('\n');
        assert.equal(decision, 'approve');
        assert.deepEqual(extra, []);
        const request = JSON.parse(ticket);
        assert.equal(request.protocol, 'kcoder.feedback.review.v1');
        assert.equal(request.attempts.length, 2);
        assert.equal(request.assignment.spec.grade, 'P1');
        assert.deepEqual(request.assignment.spec.sources, ['F01', 'F02']);
        assert.doesNotMatch(ticket, /private-fixture|return false|弱网环境/);
        const submit = async (signature) => {
          await signInput.setInputFiles({
            name: 'review.sig',
            mimeType: 'application/octet-stream',
            buffer: signature,
          });
          await click(/^核验签名$|^Verify signature$/);
        };
        await submit(Buffer.alloc(64, 1));
        await board
          .getByText(/签名或当前成果未通过核验|signature or current result could not be verified/)
          .waitFor({ timeout: 8000 });
        assert.equal(counts['team/feedback/review'], 1);
        await submit(sign(null, payload, reviewer.privateKey));
        await panel.getByText(/^独立复核通过$|^Independently approved$/).waitFor({ timeout: 8000 });
        await click(inspect);
        await panel.getByText(/^独立复核通过$|^Independently approved$/).waitFor({ timeout: 8000 });
        const verifyReceiptHint = async () => {
          await desk
            .getByText(/展开来源信息可查看对应提交和通过回执|recorded approval and commit/)
            .waitFor({ timeout: 8000 });
          assert.equal(
            await panel.getByRole('button', { name: /^下载核对单$|^Download review file$/ }).count(),
            0
          );
        };
        await verifyReceiptHint();
        await projectScreen('feedback-approved');
        step = 'feedback receipt after narrow reload';
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        if (new URL(page.url()).pathname !== '/tasks')
          await page.getByTestId('task-workspace-button').click();
        await selectRoot(works[0].workId);
        await click(projectTitle);
        await expectPanel('overview');
        await attachOriginal();
        await click(/^所有项目$|^All projects$/);
        await click(/\[P1\]\[login\]/);
        await expectPanel('overview');
        await openTab('feedback');
        await click(inspect);
        await panel.getByText(/^独立复核通过$|^Independently approved$/).waitFor({ timeout: 8000 });
        await verifyReceiptHint();
        assert.equal(await board.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
        await projectScreen('feedback-narrow');
        assert.equal(counts['team/feedback/assign'], 1);
        assert.equal(counts['team/feedback/review'], 2);
        assert.equal(counts['team/plan/save'], 1);
        assert.equal(counts['team/start'], 1);
        assert.equal(counts['team/review/record'] ?? 0, 0);
        assert.deepEqual(modelCalls, { createGoal: 3, acknowledge: 3, suggest: 1, report: 2, unknown: 0 });
        assert.deepEqual(network, []);
        assert.deepEqual(errors, []);
        interactions.feedback = {
          reports: 8,
          groups: 6,
          candidates: 2,
          assigned: 1,
          invalidSignatureRefused: true,
          confirmed: 1,
          reopened: true,
        };
        await context.writeArtifactJson('team-ui.json', {
          step,
          counts,
          errors,
          network,
          interactions,
          modelCalls,
          synthetic: true,
        });
        return;
      }
      if (peer) {
        step = 'worker inspect';
        await openTab('peer');
        const remote = board.getByTestId('team-worker-host');
        const inspect = /^核对主机$|^Inspect host$/;
        const check = async (label) =>
          remote
            .getByText(label)
            .first()
            .waitFor({ timeout: guestFlow ? 55000 : 20000 });
        assert.equal(counts['team/peer-check'] ?? 0, 0);
        await click(inspect);
        await check(/^尚未预留$|^Not reserved$/);
        await check(/^产物匹配$|^Artifact verified$/);
        const geometry = await remote.getByTestId('team-worker-tiles').evaluate((el) => {
          const cards = [...el.children];
          const delta = (fn) => Math.max(...cards.map(fn)) - Math.min(...cards.map(fn));
          const rows = [...cards[0].children].map((_, i) =>
            delta((c) => c.children[i].getBoundingClientRect().top)
          );
          const icons = new Set(cards.map((card) => card.querySelector('svg').innerHTML)).size;
          return { rows, icons, bottom: delta((c) => c.getBoundingClientRect().bottom) };
        });
        assert.equal(geometry.icons, 3);
        assert.ok(
          [...geometry.rows, geometry.bottom].every((v) => v <= 1),
          JSON.stringify(geometry)
        );
        await projectScreen('worker-preview');
        const decision = async (action, confirm, next) => {
          const before = counts['team/peer-check'];
          await click(action);
          await remote.getByRole('button', { name: confirm }).waitFor({ timeout: 5000 });
          assert.equal(counts['team/peer-check'], before);
          await click(confirm);
          await check(next);
          assert.equal(counts['team/peer-check'], before + 1);
        };
        const prepare = /^预留校验$|^Reserve check$/;
        await click(prepare);
        await projectScreen('worker-confirm');
        await page.keyboard.press('Escape');
        assert.equal(counts['team/peer-check'], 1);
        await decision(prepare, /^确认预留$|^Confirm reservation$/, /^已领取$|^Claimed$/);
        step = 'worker hold';
        await decision(/^暂停派工$|^Pause dispatch$/, /^确认暂停$|^Confirm pause$/, /^已暂停$|^Paused$/);
        await projectScreen('worker-paused');
        await decision(
          /^解除暂停$|^Resume dispatch$/,
          /^确认解除暂停$|^Confirm resume$/,
          /^已领取$|^Claimed$/
        );
        await decision(/^停止并释放$|^Stop and release$/, /^确认停止$|^Confirm stop$/, /^已释放$|^Released$/);
        await check(/启动 0 次|Starts 0/);
        step = 'worker reassign and execute';
        await decision(
          /^重新预留$|^Reserve again$/,
          /^确认重新预留$|^Confirm new reservation$/,
          /^已领取$|^Claimed$/
        );
        await check(/第 2 次尝试|Attempt 2/);
        await decision(
          /^开始校验$|^Start check$/,
          /^确认开始$|^Confirm start$/,
          /^已核实的执行顺序$|^Verified execution order$/
        );
        await check(/本次结算 3 个单位|3 units settled/);
        await projectScreen('worker-settled');
        await theme('dark');
        await projectScreen('worker-dark');
        await theme('light');
        step = 'worker reconnect';
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        if (new URL(page.url()).pathname !== '/tasks')
          await page.getByTestId('task-workspace-button').click();
        await selectRoot(works[0].workId);
        await click(projectTitle);
        await expectPanel('overview');
        await attachOriginal();
        await openTab('peer');
        await click(inspect);
        await check(/^已核实的执行顺序$|^Verified execution order$/);
        assert.equal(await remote.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
        await projectScreen('worker-narrow');
        const target = guestFlow
          ? await peer.readJournal()
          : JSON.parse(await readFile(resolve(peer.peerRoot, 'team-worker-state-v1.json'), 'utf8'));
        const runs = Object.values(target.runs);
        assert.equal(runs.length, 2);
        assert.ok(runs.every((r) => r.released));
        assert.equal(runs.filter((r) => r.result).length, 1);
        assert.equal(runs.find((r) => r.result)?.result.artifact, peer.artifact);
        assert.equal(counts['team/start'], 1);
        assert.equal(modelCalls.report, 2);
        assert.equal(counts['team/peer-check'], 8);
        assert.deepEqual(network, []);
        assert.deepEqual(errors, []);
        if (guestFlow) await peer.guest.shutdown();
        interactions.peer = {
          geometry,
          attempts: 2,
          starts: 1,
          releases: 2,
          settled: 3,
          physicalHosts: 1,
          independentLinuxGuest: guestFlow,
        };
        await context.writeArtifactJson('team-ui.json', {
          step,
          counts,
          errors,
          network,
          interactions,
          modelCalls,
          synthetic: true,
        });
        return;
      }
      if (capacityFlow) {
        step = 'team capacity after two controlled requests';
        assert.equal(counts['team/capacity/read'], 1);
        const current = board.getByTestId('team-capacity');
        const check = async () => {
          await openTab('capacity');
          await current.getByText(/USD 0\.000248/).waitFor({ timeout: 12000 });
          assert.equal(await current.getByText(/^费用未知$|^Cost unknown$/).count(), 1);
          assert.equal(await current.getByRole('progressbar').count(), 4);
          assert.equal(await current.evaluate((n) => n.scrollWidth <= n.clientWidth + 1), true);
          await settle();
        };
        await check();
        const metrics = await current.getByTestId('team-capacity-quotas').evaluate((el) => {
          const cards = [...el.children];
          const delta = (fn) => Math.max(...cards.map(fn)) - Math.min(...cards.map(fn));
          const rows = [...cards[0].children].map((_, i) =>
            delta((c) => c.children[i].getBoundingClientRect().top)
          );
          const shapes = cards.map((card) => card.querySelector('svg').innerHTML);
          return {
            rows,
            bottom: delta((c) => c.getBoundingClientRect().bottom),
            icons: new Set(shapes).size,
          };
        });
        assert.equal(metrics.icons, 4);
        assert.ok(
          [...metrics.rows, metrics.bottom].every((v) => v <= 1),
          JSON.stringify(metrics)
        );
        await projectScreen('capacity-overview');
        await theme('dark');
        await projectScreen('capacity-dark');
        await theme('light');
        step = 'reload capacity on narrow screen';
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        if (new URL(page.url()).pathname !== '/tasks')
          await page.getByTestId('task-workspace-button').click();
        await selectRoot(works[0].workId);
        await click(projectTitle);
        await expectPanel('overview');
        await attachOriginal();
        await check();
        await projectScreen('capacity-narrow');
        assert.equal(counts['team/start'], 1);
        assert.equal(counts['team/capacity/read'], 3);
        assert.equal(modelCalls.report, 2);
        assert.deepEqual(network, []);
        assert.deepEqual(errors, []);
        interactions.capacity = { metrics, known: 1, unknown: 1 };
        await context.writeArtifactJson('team-ui.json', {
          step,
          counts,
          errors,
          network,
          interactions,
          modelCalls,
          synthetic: true,
        });
        return;
      }
      if (combinedFlow) {
        step = 'prepare two complementary worktrees';
        const mainBefore = await git(workspace, 'rev-parse', 'HEAD');
        const trees = [];
        for (const key of ['api', 'web']) {
          const prepared = await action('runtime.worktrees.prepare', {
            deviceId: 'local',
            sourcePath: workspace,
            worktreeId: 'changes-' + key,
            branch: 'fix/login-' + key,
          });
          assert.equal(prepared.success, true);
          const dir = await realpath(prepared.path);
          assert.ok(dir.startsWith((await realpath(context.runRoot)) + sep));
          await writeFile(resolve(dir, key + '.txt'), key === 'api' ? 'v2\n' : 'v1\n', { flag: 'wx' });
          await git(dir, 'add', '--', key + '.txt');
          await git(dir, 'commit', '-qm', 'fix login ' + key);
          trees.push(dir);
        }
        await openTab('integration');
        const panel = board.getByTestId('team-combined-review');
        await click(/^读取工作树$|^Load worktrees$/);
        const selects = panel.getByRole('combobox');
        await selects.nth(3).waitFor({ timeout: 10000 });
        for (const [i, key] of ['api', 'web'].entries()) {
          await pick(selects.nth(i * 2), i + 1, i === 1 ? 'combined-attempt-picker' : undefined);
          await pick(selects.nth(i * 2 + 1), 'changes-' + key);
        }
        const inspect = async () => {
          await click(/^预览组合$|^Preview integration$/);
          await panel.getByText(/^等待确认$|^Review before running$/).waitFor({ timeout: 15000 });
          assert.equal(
            await panel.getByText(reviewedTest, { exact: true }).filter({ visible: true }).count(),
            1
          );
        };
        const verify = async (request) => {
          await click(/^运行检查$|^Run checks$/);
          assert.equal(counts['team/integration/check'] ?? 0, request - 1);
          await click(/^确认检查$|^Confirm checks$/);
          await waitFor(
            () => counts['team/integration/check'] === request,
            5000,
            'submitted one integration check',
            50,
            context.abortSignal
          );
        };
        step = 'combined preview';
        await inspect();
        await projectScreen('combined-preview');
        await verify(1);
        step = 'isolate joint failure';
        await panel.getByText(/^未通过$|^Failed$/).waitFor({ timeout: 25000 });
        assert.equal(await panel.getByText(/^通过$|^Passed$/).count(), 2);
        const sourceLines = (await readFile(resolve(workspace, reviewedTest), 'utf8')).split('\n');
        const failedLine = sourceLines.findIndex((line) => line.includes('two complementary changes')) + 1;
        assert.ok(failedLine > 0);
        await panel
          .getByText('1 项失败 · 第 ' + failedLine + ' 行', { exact: true })
          .waitFor({ timeout: 5000 });
        assert.equal(await panel.getByRole('button', { name: /^验收候选$|^Accept candidate$/ }).count(), 0);
        await settle();
        const layout = await panel.evaluate((root) => {
          const deltas = (target) => {
            const cards = [...root.querySelector('[data-testid="team-combined-' + target + '"]').children];
            const spread = (fn) => Math.max(...cards.map(fn)) - Math.min(...cards.map(fn));
            const rows = [...cards[0].children].map((_, i) =>
              spread((c) => c.children[i].getBoundingClientRect().top)
            );
            return { count: cards.length, rows, bottom: spread((c) => c.getBoundingClientRect().bottom) };
          };
          // Repeated controls share one dropdown affordance. Other visible
          // icons must still be unique, including any leading field icons.
          const arrows = [...root.querySelectorAll('select + span > svg:last-child')];
          const icons = [...root.querySelectorAll('svg')]
            .filter((icon) => icon.getClientRects().length && !arrows.includes(icon))
            .map((icon) =>
              [...icon.querySelectorAll('path,circle,rect,line,polygon,polyline,ellipse,use')]
                .map((n) => n.outerHTML)
                .sort()
                .join('|')
            );
          return {
            sources: deltas('sources'),
            checks: deltas('evidence'),
            sourceDropdowns: arrows.filter((icon) => icon.closest('[data-testid="team-combined-sources"]'))
              .length,
            dropdowns: arrows.length,
            dropdownShapes: new Set(arrows.map((icon) => icon.innerHTML)).size,
            icons: icons.length,
            shapes: new Set(icons).size,
          };
        });
        assert.equal(layout.sources.count, 2);
        assert.equal(layout.checks.count, 3);
        assert.equal(layout.sourceDropdowns, 4);
        assert.equal(layout.dropdowns, 5, 'include the line-feedback dropdown in the disclosure');
        assert.equal(layout.dropdownShapes, 1);
        assert.ok(layout.icons > 0);
        assert.equal(layout.icons, layout.shapes);
        for (const sizes of [layout.sources, layout.checks])
          assert.ok(
            [...sizes.rows, sizes.bottom].every((n) => n <= 1),
            JSON.stringify(layout)
          );
        interactions.integrationLayout = layout;
        await projectScreen('combined-failure');
        await theme('dark');
        await projectScreen('combined-failure-dark');
        await theme('light');
        const provenance = panel
          .locator('summary')
          .filter({ hasText: /查看检查依据|Inspect check evidence/ });
        await provenance.click();
        const testEvents = panel.locator('summary').filter({ hasText: /原始测试事件|Test runner events/ });
        assert.equal(await testEvents.count(), 3);
        await testEvents.last().click();
        await panel.getByText('test:fail', { exact: true }).waitFor({ timeout: 5000 });
        assert.equal(
          await panel
            .getByText(reviewedTest + ':' + failedLine, { exact: true })
            .filter({ visible: true })
            .count(),
          1
        );
        await projectScreen('combined-evidence');
        await provenance.click();
        await panel
          .locator('summary')
          .filter({ hasText: /添加逐行意见|Add line feedback/ })
          .click();
        const location = panel.getByRole('combobox', { name: /分支与改动范围|Branch and range/ });
        const choice = await location.evaluate(
          (element) => [...element.options].find((o) => o.textContent.includes('web.txt'))?.value
        );
        assert.ok(choice);
        await pick(location, choice, 'combined-location-picker');
        const comment = '请与接口侧的版本约定保持一致。';
        await panel.getByRole('textbox', { name: /复核意见|Review comment/ }).fill(comment);
        await click(/^记录意见$|^Record feedback$/);
        await click(/^确认记录意见$|^Confirm feedback$/);
        await panel.getByText(comment).waitFor({ timeout: 10000 });
        await projectScreen('combined-comment');
        assert.equal(counts['team/integration/feedback'], 1);
        await writeFile(resolve(trees[1], 'web.txt'), 'v2\n');
        await git(trees[1], 'commit', '-qam', 'align interface version');
        step = 'verify updated candidate';
        await inspect();
        await verify(2);
        await panel.getByText(/^检查通过$|^Checks passed$/).waitFor({ timeout: 25000 });
        await projectScreen('combined-verified');
        await click(/^验收候选$|^Accept candidate$/);
        assert.equal(counts['team/integration/accept'] ?? 0, 0);
        await click(/^确认本地验收$|^Confirm local acceptance$/);
        await panel
          .getByText(/^本地交付报告$|^Local delivery report$/)
          .first()
          .waitFor({ timeout: 15000 });
        await projectScreen('combined-report');
        const keep = /^保留本地提交$|^Keep local commit$/;
        const confirmKeep = /^确认保留提交$|^Confirm local commit$/;
        let retainedCommit;
        if (retainFlow) {
          step = 'keep verified integration';
          await click(keep);
          await page.keyboard.press('Escape');
          assert.equal(counts['team/integration/retain'] ?? 0, 0);
          await click(keep);
          await projectScreen('combined-confirm-commit');
          assert.equal(await git(workspace, 'rev-parse', 'HEAD'), mainBefore);
          await click(confirmKeep);
          await panel.getByText(/^已核实本地提交$|^Local commit verified$/).waitFor({ timeout: 20000 });
          retainedCommit = await git(workspace, 'rev-parse', 'HEAD');
          assert.notEqual(retainedCommit, mainBefore);
          assert.equal(await git(workspace, 'rev-parse', '--abbrev-ref', 'HEAD'), 'kcoder/integration/login');
          assert.equal(
            await git(workspace, 'show', '-s', '--format=%P', 'HEAD'),
            (await Promise.all(trees.map((dir) => git(dir, 'rev-parse', 'HEAD')))).join(' ')
          );
          assert.equal(await git(primary, 'rev-parse', 'HEAD'), mainBefore);
          assert.equal(await git(primary, 'status', '--porcelain'), '');
          await projectScreen('combined-commit');
          step = 'prepare local PR text';
          await click(/^准备 PR 草稿$|^Prepare PR draft$/);
          const title = panel.getByRole('textbox', { name: /^PR 标题$|^PR title$/ });
          const body = panel.getByRole('textbox', { name: /^PR 正文$|^PR body$/ });
          await title.waitFor({ timeout: 15000 });
          assert.ok((await body.inputValue()).includes(retainedCommit));
          assert.ok((await body.inputValue()).includes(reviewedTest));
          assert.equal(counts['task/delivery/prepare'], 1);
          await title.fill('修复登录接口与页面版本不一致');
          await body.fill(
            (await body.inputValue()).replace('登录流程验收', '对齐登录接口与页面的版本约定。')
          );
          await body.press('Control+Home');
          await body.blur();
          await projectScreen('combined-pr-draft');
        } else {
          assert.equal(await panel.getByRole('button', { name: keep }).count(), 0);
        }
        const disclosure = panel
          .locator('summary')
          .filter({ hasText: /完整报告与回执|Full report and receipt IDs/ });
        await disclosure.click();
        const report = panel.getByRole('textbox', { name: /^本地交付报告$|^Local delivery report$/ });
        const receipt = await report.inputValue();
        assert.ok(receipt.includes(reviewedTest) && receipt.includes(mainBefore));
        if (retainedCommit) assert.ok(receipt.includes(retainedCommit));
        for (const tree of trees) assert.ok(receipt.includes(await git(tree, 'rev-parse', 'HEAD')));
        await disclosure.click();
        step = 'narrow report after reload';
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        if (new URL(page.url()).pathname !== '/tasks')
          await page.getByTestId('task-workspace-button').click();
        await selectRoot(works[0].workId);
        await click(projectTitle);
        await expectPanel('overview');
        await attachOriginal();
        await openTab('integration');
        await click(/^读取工作树$|^Load worktrees$/);
        await disclosure.waitFor({ timeout: 15000 });
        await settle();
        assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
        await projectScreen('combined-narrow');
        await disclosure.click();
        assert.equal(await report.inputValue(), receipt);
        assert.equal(counts['team/integration/check'], 2);
        assert.equal(counts['team/integration/accept'], 1);
        assert.equal(counts['team/review/record'] ?? 0, 0);
        assert.equal(counts['team/integration/retain'] ?? 0, retainFlow ? 1 : 0);
        assert.equal(counts['task/delivery/prepare'] ?? 0, retainFlow ? 1 : 0);
        for (const method of ['task/delivery/read', 'task/delivery/request', 'task/delivery/failure'])
          assert.equal(counts[method] ?? 0, 0);
        assert.equal(await git(workspace, 'rev-parse', 'HEAD'), retainedCommit ?? mainBefore);
        assert.equal(await git(primary, 'rev-parse', 'HEAD'), mainBefore);
        assert.equal(await git(workspace, 'status', '--porcelain'), '');
        assert.deepEqual(errors, []);
        assert.deepEqual(network, []);
        assert.equal(modelCalls.report, 2);
        interactions.integration = {
          independentPasses: 2,
          combinedFailures: 1,
          repairs: 1,
          localAcceptances: 1,
        };
        await context.writeArtifactJson('team-ui.json', {
          step,
          counts,
          errors,
          network,
          interactions,
          modelCalls,
          synthetic: true,
        });
        return;
      }
      if (siteFlow) {
        step = 'inspect worksite';
        await openTab('site');
        const site = board.getByTestId('team-execution-site');
        const choose = site.getByRole('combobox', { name: /任务与尝试|Task and attempt/ });
        await pick(choose, 1, 'site-attempt-picker');
        const selectedAttempt = await choose.inputValue();
        const inspect = /^查看改动$|^Inspect changes$/;
        const take = /^接管任务$|^Take control$/;
        const confirmTake = /^确认接管$|^Confirm takeover$/;
        await click(inspect);
        await site.getByText('main', { exact: true }).waitFor({ timeout: 8000 });
        await site.getByRole('button', { name: take }).waitFor({ timeout: 8000 });
        await projectScreen('site-inspect');
        await click(take);
        await site.getByRole('button', { name: confirmTake }).waitFor({ timeout: 5000 });
        await page.keyboard.press('Escape');
        assert.equal(await site.getByRole('button', { name: confirmTake }).count(), 0);
        assert.equal(counts['team/site/take'] ?? 0, 0);
        await click(take);
        await openTab('overview');
        await openTab('site');
        assert.equal(await site.getByRole('button', { name: confirmTake }).count(), 0);
        await click(take);
        await projectScreen('site-confirm');
        await click(confirmTake);
        step = 'open owned terminal';
        const terminal = site.locator('.xterm-helper-textarea');
        await terminal.waitFor({ state: 'attached', timeout: 15000 });
        assert.equal(counts['team/site/take'], 1);
        const file = resolve(workspace, 'src/calculator.js');
        const original = await readFile(file, 'utf8');
        const command = siteEdited
          ? "printf '\\n// Local review completed.\\n' >> src/calculator.js"
          : "printf 'KCoder site ready\\n'";
        await terminal.focus();
        await page.keyboard.type(command, { delay: 8 });
        await page.keyboard.press('Enter');
        await waitFor(
          () => counts['terminal/write'] > 0,
          5000,
          'owned terminal input',
          80,
          context.abortSignal
        );
        if (siteEdited)
          await waitFor(
            async () => (await readFile(file, 'utf8')).includes('Local review completed.'),
            8000,
            'manual edit',
            100,
            context.abortSignal
          );
        await projectScreen('site-terminal');
        await openTab('overview');
        assert.equal(await board.getByRole('button', { name: /^恢复$|^Resume$/ }).count(), 0);
        await openTab('site');
        assert.equal(counts['team/site/take'], 1);
        step = 'return worksite';
        await click(/^关闭终端$|^Close terminal$/);
        await site.getByText(/终端已关闭|Terminal closed/).waitFor({ timeout: 10000 });
        await click(inspect);
        await site.getByRole('button', { name: /^归还控制权$|^Return control$/ }).waitFor({ timeout: 10000 });
        if (siteEdited)
          await site
            .getByText(/Local review completed/)
            .first()
            .waitFor({ timeout: 5000 });
        await projectScreen('site-changes');
        const geometry = await site.evaluate((el) => {
          const left = el.querySelector('section'),
            right = el.querySelector('aside');
          const bounds = (node) => node.getBoundingClientRect();
          return {
            top: Math.abs(bounds(left.querySelector('h3')).top - bounds(right.querySelector('h3')).top),
            bottom: Math.abs(bounds(left.lastElementChild).bottom - bounds(right.lastElementChild).bottom),
            first: Math.abs(bounds(left.children[1]).top - bounds(right.children[1]).top),
          };
        });
        assert.ok(
          Object.values(geometry).every((v) => v <= 1),
          'Checkout and handoff panes must align to 1 CSS px'
        );
        interactions.siteGeometry = geometry;
        await site.getByText(/^交接记录|^Handoff history/).click();
        await site.getByText(/已接管，等待归还|Under manual control/).waitFor({ timeout: 5000 });
        await projectScreen('site-history');
        const originalSize = page.viewportSize();
        // Switching shells remounts the task centre. Exercise a real reload and
        // re-select the exact attempt, without restoring a command or terminal.
        const rereadSite = async (size) => {
          await page.setViewportSize(size);
          await page.reload({ waitUntil: 'domcontentloaded' });
          if (new URL(page.url()).pathname !== '/tasks')
            await page.getByTestId('task-workspace-button').click();
          await selectRoot(works[0].workId);
          await click(projectTitle);
          await expectPanel('overview');
          await attachOriginal();
          await openTab('site');
          await pick(choose, selectedAttempt);
          await click(inspect);
          await site
            .getByRole('button', { name: /^归还控制权$|^Return control$/ })
            .waitFor({ timeout: 10000 });
          assert.equal(counts['team/site/take'], 1);
          assert.equal(counts['team/site/return'] ?? 0, 0);
          await settle();
        };
        step = 'narrow reinspection';
        await rereadSite({ width: 390, height: 844 });
        assert.equal(await site.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true);
        await projectScreen('site-narrow');
        step = 'desktop reinspection';
        await rereadSite(originalSize);
        await click(/^归还控制权$|^Return control$/);
        await click(/^确认归还$|^Confirm return$/);
        await site
          .getByText(siteEdited ? /文件已保留|Files were preserved/ : /已归还控制权|Control returned/)
          .first()
          .waitFor({ timeout: 8000 });
        assert.equal(counts['team/site/return'], 1);
        assert.equal(counts['terminal/close'], 1);
        await openTab('overview');
        assert.equal(
          await readFile(file, 'utf8'),
          siteEdited ? original + '\n// Local review completed.\n' : original
        );
        interactions.site = {
          changed: siteEdited,
          takes: counts['team/site/take'],
          returns: counts['team/site/return'],
          close: counts['terminal/close'],
        };
        if (siteEdited) {
          assert.equal(await board.getByRole('button', { name: /^通过验收$|^Accept result$/ }).count(), 0);
          assert.ok(teamReplies.some((r) => r.method === 'team/site/return' && r.graphState === 'stopped'));
          assert.equal(counts['team/review/record'] ?? 0, 0);
          assert.equal(modelCalls.report, 2);
          assert.deepEqual(network, []);
          assert.deepEqual(errors, []);
          await context.writeArtifactJson('team-ui.json', {
            step,
            counts,
            errors,
            network,
            interactions,
            modelCalls,
            synthetic: true,
          });
          return;
        }
      }
      step = 'review';
      await click(/^核对成果$|^Review result$/);
      await board.locator('article').first().waitFor({ timeout: 8000 });
      assert.equal(await board.locator('article').count(), 2);
      await board.locator('article').last().scrollIntoViewIfNeeded();
      for (const report of reports) assert.ok((await board.innerText()).includes(report));
      await page.setViewportSize({ width: 1440, height: 900 });
      await capture('workbench');
      await board.screenshot({ path: context.pathInArtifacts('review.png') });
      interactions.overviewLayout = await reviewGeometry(await expectPanel('overview'));
      await theme('dark');
      await capture('workbench-dark');
      await board.screenshot({ path: context.pathInArtifacts('review-dark.png') });
      await theme('light');
      step = 'focus project';
      const refreshBoard = page.getByTestId('task-workspace-refresh');
      const focusProject = page.getByRole('button', { name: /^专注视图$|^Focus project$/ });
      const backToBoard = page.getByRole('button', { name: /^返回看板$|^Back to task board$/ });
      await refreshBoard.waitFor({ state: 'visible', timeout: 5000 });
      const resultReads = counts['team/result/read'];
      await focusProject.click({ timeout: 6000 });
      await backToBoard.waitFor({ state: 'visible', timeout: 5000 });
      await refreshBoard.waitFor({ state: 'hidden', timeout: 5000 });
      assert.equal(await board.locator('article').count(), 2);
      for (const report of reports) assert.ok((await board.innerText()).includes(report));
      await capture('workbench-focus');
      await page.keyboard.press('Escape');
      await focusProject.waitFor({ state: 'visible', timeout: 5000 });
      await refreshBoard.waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await backToBoard.count(), 0);
      assert.equal(await board.locator('article').count(), 2);
      for (const report of reports) assert.ok((await board.innerText()).includes(report));
      assert.equal(counts['team/result/read'], resultReads, 'Focus changes preserve the inspected result');
      assert.equal(counts['team/start'], 1);
      interactions.focusEscPreservedResult = true;
      step = 'interrupt-ack';
      await click(/^通过验收$|^Accept result$/);
      const complete = authorization.getByRole('checkbox', {
        name: /同时完成原工作|Also complete the original work/,
      });
      await complete.waitFor({ state: 'visible', timeout: 6000 });
      assert.equal(await complete.isChecked(), false);
      if (completeRoot) {
        await complete.check();
        await page.keyboard.press('Escape');
        await authorization.waitFor({ state: 'hidden', timeout: 4000 });
        assert.equal(counts['team/review/record'] ?? 0, 0);
        await click(/^通过验收$|^Accept result$/);
        assert.equal(await complete.isChecked(), false);
        await complete.check();
        assert.equal(await complete.isChecked(), true);
      }
      await checkDecision(authorization);
      await capture('review-authorization', authorization);
      await click(/^确认$|^Confirm$/);
      // Wait for the reconnected client to own its original thread. Looking up
      // the receipt while resume is pending would query through a temporary reader.
      await waitFor(() => resumedAfterLoss, 12000, 'original thread resumed', 100, context.abortSignal);
      await settle();
      const recheck = board.getByRole('button', { name: /^核对原请求$|^Check original request$/ });
      await recheck.waitFor({ timeout: 6000 });
      assert.ok(originalReviewRequest);
      assert.equal(counts['team/review/record'], 1);
      assert.equal(counts['team/operation/read'] ?? 0, 0);
      await capture('interrupted-receipt', recheck);
      const persistence = await pendingReview();
      assert.notEqual(
        persistence,
        'unexpected',
        'Recovery storage contains only the original method and request ID'
      );
      interactions.pendingStorage = persistence;
      if (persistence === 'exact') {
        step = 'reload unconfirmed receipt';
        await page.reload({ waitUntil: 'domcontentloaded' });
        if (new URL(page.url()).pathname !== '/tasks')
          await page.getByTestId('task-workspace-button').click();
        await selectRoot(works[0].workId);
        await recheck.waitFor({ timeout: 10000 });
        assert.equal(await pendingReview(), 'exact');
        assert.equal(counts['team/review/record'], 1);
        assert.equal(counts['team/operation/read'] ?? 0, 0);
        await capture('receipt-after-reload', recheck);
      }
      await click(/^核对原请求$|^Check original request$/);
      assert.equal(lostReview, true);
      await board.getByRole('heading', { name: /已完成|Completed/ }).waitFor({ timeout: 10000 });
      assert.equal(counts['team/operation/read'], 1);
      assert.equal(lookupMethod, 'team/review/record');
      assert.equal(lookupRequest, originalReviewRequest);
      assert.equal(interactions.approvedAction, completeRoot ? 'approve_and_complete' : 'approve');
      const settled = (
        await action('runtime.continuousWork.list', { deviceId: 'local', workspacePath: workspace })
      ).items;
      const verified = works.map((work) => settled.find((item) => item.workId === work.workId));
      assert.ok(verified.every(Boolean));
      assert.equal(verified[0].phase, completeRoot ? 'completed' : works[0].phase);
      if (completeRoot) assert.equal(verified[0].result.resultId, interactions.approvedResult);
      for (const member of verified.slice(1)) assert.notEqual(member.phase, 'completed');
      interactions.workStates = verified.map((item) => item.phase);
      assert.equal(await pendingReview(), 'absent');
      interactions.receiptRecovered = persistence === 'exact' ? 'reload' : 'connection';
      await attachOriginal();
      await board.getByRole('heading', { name: /已完成|Completed/ }).waitFor({ timeout: 10000 });
      if (libraryFlow) {
        step = 'activate personal library';
        await openTab('knowledge');
        const panel = board.getByTestId('team-library');
        const search = /^查找引用$|^Search library$/;
        const add = /^保存引用$|^Save a reference$/;
        const save = /^确认保存引用$|^Confirm reference$/;
        const check = /^核对范围$|^Review scope$/;
        const team = /^团队$|^Team$/;
        const cards = panel.getByTestId('team-library-cards').getByRole('article');
        const empty = panel.getByText(/没有符合条件的可读引用|No accessible references/);
        await click(search);
        await empty.waitFor({ timeout: 10000 });
        const publish = async (i, shared, count) => {
          await click(add);
          const source = panel.getByRole('combobox', { name: /已验收的成果|Approved output/ });
          await pick(source, i, i === 0 ? 'library-source-picker' : undefined);
          if (i === 0) await pick(panel.getByRole('combobox').nth(1), undefined, 'library-duration-picker');
          await panel.getByRole('textbox', { name: /^主题$|^Topic$/ }).fill('登录失败的处理方式');
          await panel.getByRole('textbox', { name: /适用版本|Applies to version/ }).fill('2026.12');
          assert.equal(
            await panel.getByRole('button', { name: /^个人$|^Private$/ }).getAttribute('aria-pressed'),
            'true'
          );
          if (shared) await click(team);
          if (count === 1) await projectScreen('library-source');
          await click(check);
          assert.equal(counts['team/library/save'] ?? 0, count - 1);
          if (count === 2) await projectScreen('library-confirm');
          await click(save);
          await panel.getByText(/已保存这份引用|The reference was saved/).waitFor({ timeout: 10000 });
          assert.equal(counts['team/library/save'], count);
        };
        await publish(0, false, 1);
        await cards.first().waitFor({ timeout: 10000 });
        await projectScreen('library-private');
        await click(team);
        assert.equal(await cards.count(), 0);
        await click(search);
        await empty.waitFor({ timeout: 8000 });
        step = 'compare scoped references';
        await publish(0, true, 2);
        await cards.first().waitFor({ timeout: 10000 });
        await publish(1, true, 3);
        await cards.nth(1).waitFor({ timeout: 10000 });
        assert.equal(await panel.getByText(/存在不同结论|Different findings/).count(), 2);
        const geometry = await cards.evaluateAll((elements) => {
          const [a, b] = elements;
          const rows = [...a.children].map((entry, i) =>
            Math.abs(entry.getBoundingClientRect().top - b.children[i].getBoundingClientRect().top)
          );
          return {
            rows,
            bottom: Math.abs(a.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom),
          };
        });
        assert.ok(
          [...geometry.rows, geometry.bottom].every((n) => n <= 1),
          JSON.stringify(geometry)
        );
        await projectScreen('library-team');
        await theme('dark');
        await projectScreen('library-dark');
        await theme('light');
        const evidence = /^查看原证据$|^Inspect evidence$/;
        await cards.first().getByRole('button', { name: evidence }).click();
        await panel.getByText(/^原始证据$|^Original evidence$/).waitFor({ timeout: 10000 });
        await projectScreen('library-evidence');
        step = 'revoke and inspect after reload';
        await click(/^撤销引用$|^Revoke reference$/);
        assert.equal(counts['team/knowledge/set'] ?? 0, 0);
        await click(/^确认撤销$|^Confirm revocation$/);
        await panel.getByText(/已撤销这份引用|The reference was revoked/).waitFor({ timeout: 12000 });
        await cards.first().waitFor({ timeout: 10000 });
        assert.equal(await cards.count(), 1);
        assert.equal(await panel.getByText(/存在不同结论|Different findings/).count(), 0);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        if (new URL(page.url()).pathname !== '/tasks')
          await page.getByTestId('task-workspace-button').click();
        await selectRoot(works[0].workId);
        await click(projectTitle);
        await expectPanel('overview');
        await attachOriginal();
        await openTab('knowledge');
        await click(team);
        await click(search);
        await cards.first().waitFor({ timeout: 10000 });
        assert.equal(await cards.count(), 1);
        assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
        await projectScreen('library-narrow');
        assert.equal(counts['team/library/save'], 3);
        assert.equal(counts['team/knowledge/set'], 1);
        assert.equal(modelCalls.report, 2);
        assert.deepEqual(network, []);
        assert.deepEqual(errors, []);
        interactions.library = { private: 1, shared: 2, revoked: 1, remaining: 1, geometry };
        await context.writeArtifactJson('team-ui.json', {
          step,
          counts,
          errors,
          network,
          interactions,
          modelCalls,
          synthetic: true,
        });
        return;
      }
      step = 'knowledge';
      await openTab('overview');
      const inspectAfterReconnect = async () => {
        await click(/^核对成果$|^Review result$/);
        await board.locator('article').first().waitFor({ timeout: 8000 });
      };
      await inspectAfterReconnect();
      // Reading a receipt can succeed through a temporary reader. The result
      // read refreshes ownership again, so reattach before opening the editor.
      if (await attachOriginal()) await inspectAfterReconnect();
      assert.equal(counts['team/review/record'], 1);
      const openKnowledge = async () => {
        const panel = await openTab('knowledge');
        await click(/^核对已发布引用$|^Check published references$/);
        return panel;
      };
      await openKnowledge();
      await board.getByText(/当前没有有效引用|No current references/).waitFor({ timeout: 5000 });
      await board
        .getByRole('button', { name: /发布此结果|Publish this result/ })
        .first()
        .click({ timeout: 6000 });
      await waitFor(
        () =>
          teamReplies.filter((r) => r.method === 'team/knowledge/set' && r.graphState === 'completed')
            .length === 1,
        5000,
        'published source',
        100,
        context.abortSignal
      );
      await waitFor(
        () => teamReplies.at(-1)?.method === 'team/read' && teamReplies.at(-1)?.graphState === 'completed',
        5000,
        'updated graph after publication',
        50,
        context.abortSignal
      );
      await expectPanel('knowledge');
      const publishedRevision = teamReplies.at(-1).revision;
      assert.ok(Number.isSafeInteger(publishedRevision));
      assert.equal(await board.getByRole('article').count(), 0);
      const knowledge = await openKnowledge();
      const revoke = knowledge.getByRole('button', { name: /撤销引用|Revoke reference/ });
      await revoke.waitFor({ timeout: 5000 });
      await projectScreen('knowledge');
      await revoke.click();
      await waitFor(
        () =>
          teamReplies.filter(
            (r) => r.method === 'team/knowledge/set' && r.operation === 'accepted' && !r.code
          ).length === 2,
        5000,
        'revoked source',
        100,
        context.abortSignal
      );
      // A retained tab may keep its panel element. Wait for the newer Native
      // graph revision rather than treating temporary row removal as revocation.
      await waitFor(
        () => teamReplies.some((r) => r.method === 'team/read' && r.revision > publishedRevision),
        5000,
        'new knowledge revision',
        50,
        context.abortSignal
      );
      await expectPanel('knowledge');
      await openKnowledge();
      await board.getByText(/当前没有有效引用|No current references/).waitFor({ timeout: 5000 });
      step = 'reconnect';
      await page.reload({ waitUntil: 'domcontentloaded' });
      if (new URL(page.url()).pathname !== '/tasks') await page.getByTestId('task-workspace-button').click();
      await selectRoot(works[0].workId);
      await click(projectTitle);
      await board.getByRole('heading', { name: /已完成|Completed/ }).waitFor({ timeout: 10000 });
      assert.equal(counts['team/plan/suggest'], 1);
      step = 'narrow review';
      const progress = board.getByRole('group', { name: /报告进度|Report progress/ });
      await progress.waitFor({ timeout: 5000 });
      assert.deepEqual(await progress.locator('dd').allTextContents(), ['2', '0', '0', '0']);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      if (new URL(page.url()).pathname !== '/tasks') await page.getByTestId('task-workspace-button').click();
      await selectRoot(works[0].workId);
      await click(projectTitle);
      await openTab('overview');
      if (scenario === 'project-only') {
        // The mobile shell has its own owner. Open a new confirmation rather
        // than carrying a pending cost decision across the shell change.
        await attachOriginal();
        await click(/^复制为新草稿$|^Copy to new draft$/);
        await click(/^用模型建议依赖$|^Suggest dependencies with a model$/);
        await costPanel.waitFor({ timeout: 5000 });
        const narrow = await checkDecision(costPanel);
        assert.ok(Math.abs(narrow.cancel.center - narrow.confirm.center) <= 1);
        if ((await costPanel.innerText()).includes('本次调用'))
          assert.ok(narrow.confirm.bottom - narrow.confirm.top <= 45, 'avoid an orphaned action character');
        await costPanel.screenshot({ path: context.pathInArtifacts('suggest-cost-narrow.png') });
        await page.setViewportSize({ width: 320, height: 844 });
        await checkDecision(costPanel);
        await page.setViewportSize({ width: 390, height: 844 });
        await click(/^取消模型建议$|^Cancel model request$/);
        assert.equal(counts['team/plan/suggest'], 1);
        if (variant === 'project-only') await verifyReopenedSuggestion({ board, context, counts, deps, modelCalls, projectTitle, click, capture });
        await click(/^取消$|^Cancel$/);
        await expectPanel('overview');
      }
      await click(/^核对成果$|^Review result$/);
      await board.locator('article').first().waitFor({ timeout: 8000 });
      await waitFor(
        () =>
          board.evaluate(
            (el) => el.clientWidth > 0 && el.clientWidth <= 390 && el.scrollWidth <= el.clientWidth + 1
          ),
        5000,
        'narrow team width',
        100,
        context.abortSignal
      );
      const compactMetrics = await board.evaluate((el) => ({
        width: el.clientWidth,
        contentWidth: el.scrollWidth,
      }));
      await projectScreen('review-narrow', 'workbench-narrow');
      const references = board
        .locator('summary')
        .filter({ hasText: /查看完整标识|Show full identifiers/ })
        .first();
      await references.click({ timeout: 5000 });
      await references.locator('..').locator('dd').last().waitFor({ state: 'visible', timeout: 4000 });
      const identifiers = await references.locator('..').locator('dd').allTextContents();
      assert.ok(identifiers.some((id) => /^[a-f0-9]{64}$/.test(id)));
      const expandedMetrics = await board.evaluate((el) => ({
        width: el.clientWidth,
        contentWidth: el.scrollWidth,
      }));
      assert.equal(await board.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
      await references.locator('..').screenshot({ path: context.pathInArtifacts('review-identifiers.png') });
      assert.equal(counts['team/start'], 1);
      assert.equal(counts['team/review/record'], 1);
      assert.equal(counts['team/plan/save'], 2);
      assert.equal(counts['team/operation/read'], 1);
      // The former in-process mock performed zero HTTP requests. Here the only
      // permitted calls are to this run's loopback fixture, with exact purpose counts.
      const planned = variant === 'project-only' ? 2 : 1;
      assert.deepEqual(modelCalls, { createGoal: 3, acknowledge: 3, suggest: planned, report: 2, unknown: 0 });
      assert.equal(model.requests.length, 8 + planned);
      assert.equal(model.requests.length - Object.values(modelCalls).reduce((a, b) => a + b, 0), 0);
      assert.deepEqual(network, []);
      assert.deepEqual(errors, []);
      await context.writeArtifactJson('team-ui.json', {
        step,
        counts,
        turns,
        errors,
        teamReplies,
        network,
        lostReview,
        interactions,
        modelCalls,
        synthetic: true,
        progress: await progress.locator('dd').allTextContents(),
        compactMetrics,
        expandedMetrics,
      });
    } catch (error) {
      await context.writeArtifactJson('team-ui-failed.json', {
        step,
        run: observedRun.evidence(),
        experience,
        ...(chain && {steerObserved,receiptFaults,memberTiming,actualChecks}),
        ...(coordinate && {communication}),
        counts,
        turns,
        errors,
        teamReplies,
        network,
        lostReview,
        interactions,
        modelCalls,
        synthetic: true,
      });
      if (step !== 'login' && !page.isClosed()) {
        try {
          await page.screenshot({ path: context.pathInArtifacts('failed.png'), timeout: 5000 });
        } catch {
          await context.writeArtifactJson('screenshot-unavailable.json', { step, closed: page.isClosed() });
        }
      }
      throw error;
    } finally {
      await session.close();
    }
  }
);
