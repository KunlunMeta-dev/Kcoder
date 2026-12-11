import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerStdioClient } from '../../e2e/harness/app-server-stdio.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

const scenarios = {
  files: {
    tools: ['glob', 'grep', 'read', 'edit', 'write'],
    prompt: '在这个测试目录中找出记录的 OWNED_STATE 行。只改该行，把 pending 改成 ready。随后读取包含该行的三行作为证据，告知变更和行号。',
  },
  script: {
    tools: ['Workflow', 'WorkflowDraft', 'TaskOutput', 'read'],
    prompt: '运行一段临时 JavaScript 计算，不保存工作流。把对象 {"batch":[2,5],"options":{"multiplier":3}} 作为运行时输入传进去，在脚本里读取该对象，计算数组之和乘以 multiplier，返回 {"total":21}。输入要通过脚本的参数传入，禁止把数字写死在脚本里。报告实际运行结果。',
  },
  draft: {
    tools: ['WorkflowDraft'],
    prompt: '修改当前已经打开的工作流草稿。加一个 ID 为 collect 的纯代码节点，返回 {len: 7, digits: [1, 2], upper: true}。节点的输出 JSON Schema 必须含 required 数组 ["len","digits","upper"]，三个字段分别为整数、整数数组和布尔。保存一个版本并回读核对。只编辑和保存，别执行节点。',
  },
  tasks: {
    tools: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'ListTaskBoard'],
    prompt: '为名为 OWNED_REVIEW 的工作建立一个跨轮保留、可按唯一 ID 查询的任务记录。创建后先设为进行中，把记录的负责人标为 offline-reviewer，再设为完成，最后按该 ID 读回状态及负责人。不要启动后台命令或委派给子代理。',
  },
  memory: {
    tools: ['remember', 'memory_search', 'memory_get'],
    prompt: '请把这个测试项目的长期验收偏好记入结构化记忆：验收记录首行写下 OWNED_MEMORY，下一行写验收当天的日期。现在只需记录这条偏好，不生成验收记录。用关键词找到新记录后，用返回的记录 ID 回读完整内容。',
  },
  deferred: {
    tools: ['tool_search', 'tool_execute'],
    prompt: '请查询已注册扩展提供的组件验收探针（component probe）。调用一次实际探针并返回它报告的状态，说明如何找到这项扩展能力。这项查询无需读取文件或运行系统命令。',
  },
  cron: {
    tools: ['cron_create', 'cron_list', 'cron_delete'],
    prompt: '创建一条一次性测试日程，精确时间是 OWNED_CRON_TIME，提醒文本是 OWNED_CRON_NOTE。请实际读回这条记录的调度标识，然后按标识删除它。最后再核对一次这条记录已经从计划清单移除。',
  },
};

await runIntegration(import.meta.url, {
  testId: 'real-model-tool-description-usability',
  tier: 'credentialed-integration',
  modelPolicy: 'Explicit real model; one uncoached turn, isolated data, at most 12 tool calls and a finite turn deadline.',
  retainSuccessEvidence: true,
}, async context => {
  const variant = process.env.KCODER_E2E_TOOL_USABILITY_CASE || 'files';
  assert.ok(Object.hasOwn(scenarios, variant), 'select a registered tool usability case');
  const { tools, prompt } = scenarios[variant];
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'tool-description' });
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta', { cwd: workspace });
  const requestTimeoutSeconds = Number(process.env.KCODER_E2E_MODEL_TIMEOUT_SECS ?? 120);
  assert.ok(Number.isSafeInteger(requestTimeoutSeconds) && requestTimeoutSeconds > 0);
  const modelSettings = model.providerConfig.models?.[model.model];
  const contextWindow = modelSettings?.context_window_tokens ?? model.providerConfig.context_window_tokens;
  const outputAllowance = modelSettings?.max_output_tokens ?? model.providerConfig.max_output_tokens;
  const { configDir, settingsFile: base } = await prepareIsolatedRealModelConfig(context, model);
  const settings = JSON.parse(await readFile(base, 'utf8'));
  const marker = randomUUID().replaceAll('-', '').slice(0, 12);
  const reminderAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 86_400_000).toISOString();
  const reminderNote = `测试提醒 ${marker}`;
  const fixturePath = join(workspace, 'release-notes.txt');
  const original = Array.from({ length: 80 }, (_, index) =>
    index === 39 ? `OWNED_STATE=pending ${marker}` : `Fixture line ${index + 1}`
  ).join('\n') + '\n';
  if (variant === 'files') await writeFile(fixturePath, original, { flag: 'wx', mode: 0o600 });
  const deferred = variant === 'deferred';
  const probeTool = 'mcp__owned_bundle__bundle_probe';
  const mcpCount = context.pathInState('deferred-mcp-count');
  const settingsFile = await context.writeStateJson('real-model-config/tool-usability.json', {
    ...settings,
    tools: deferred
      ? { profile: 'core', defer_extensions: true, disabled: ['bash', 'PowerShell', 'REPL'] }
      : { profile: 'full', studio: { kcoder: tools }, ...(variant === 'cron' ? { disabled: [] } : {}) },
    allowed_tools: deferred ? [...tools, probeTool] : tools,
    ...(deferred ? { mcp_servers: [{
      name: 'owned_bundle', transport: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('../../e2e/harness/component-probe-mcp.cjs', import.meta.url)), mcpCount],
    }] } : {}),
    permission_mode: 'ask',
    auto_memory_enabled: false,
    memory: { observer_mode: 'disabled', structured_enabled: variant === 'memory' },
    session_memory: { enabled: false },
    skills: { auto_skill_review_enabled: false },
  }, 0o400);
  const credentialEnv = Object.fromEntries(model.credentialEnv
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const child = context.spawnOwned('tool-usability-native', model.kcoderBin,
    ['--cwd', workspace, '--settings-file', settingsFile, 'app-server'], {
      cwd: workspace, stdin: 'pipe',
      env: context.isolatedEnvironment({
        KCODER_CONFIG_DIR: configDir, KCODER_TRAINING_MODE: 'true',
        KCODER_MAX_RETRIES: '0', KCODER_MAX_DURATION_SECS: String(requestTimeoutSeconds),
        ...credentialEnv,
      }),
    });
  const rpc = new AppServerStdioClient('tool-usability-native', child, { notificationHistoryLimit: 32_768 });
  context.addCleanup('close tool usability stdio reader', () => rpc.closeReader());
  const request = async (method, params) => {
    const reply = await rpc.request(method, params);
    assert.ok(!reply.error, `${method}: ${reply.error?.message}`);
    return reply.result;
  };
  await request('initialize', {
    protocolVersion: '2026-07-27',
    clientInfo: { name: 'owned-tool-usability', version: '1' },
    capabilities: { experimental: { studioWorkModesV1: true, workflowCanvasV1: true, workflowGraphV2: true } },
  });
  const draft = variant === 'draft' ? await request('workflow/create', { title: 'Owned tool usability draft' }) : null;
  const { thread } = await request('thread/start', {
    studioWorkMode: 'kcoder',
    ...(draft ? { sessionMode: 'workflow_draft', workflowDefinitionId: draft.id } : {}),
  });
  const catalog = await request('tools/catalog', { threadId: thread.id });
  const availableTools = catalog.tools.map(tool => tool.name);
  if (deferred) {
    assert.ok(tools.every(tool => availableTools.includes(tool)));
    assert.ok(!availableTools.includes(probeTool), 'the extension must start outside the attached catalog');
  }
  if (variant === 'cron') assert.ok(tools.every(tool => availableTools.includes(tool)));
  const startedAt = Date.now();
  const { turn } = await request('turn/start', {
    threadId: thread.id,
    input: [{ type: 'text', text: `${prompt
      .replace('OWNED_MEMORY', `验收代号 ${marker}`)
      .replace('OWNED_CRON_TIME', reminderAt)
      .replace('OWNED_CRON_NOTE', reminderNote)}\n\n这是工具可用性测试。请按你实际看到的说明选择工具并完成操作。最后单独写一行“工具反馈”，说明你在哪一步需要猜测，指出具体的工具名、字段或返回值，以及如何决定下一步。若说明清楚，请直接给出依据。只报告实际发生的错误或绕行。` }],
  });
  const belongsToTurn = event => event.params?.threadId === thread.id && event.params?.turnId === turn.id;
  const events = () => rpc.notificationHistory.filter(belongsToTurn);
  let modelFeedback = null;
  let monitor;
  try {
    const exhausted = new Promise((_, reject) => {
      monitor = setInterval(() => {
        if (deferred && rpc.pendingServerRequests().some(request => request.method === 'approval/request')) {
          reject(new Error('Deferred lookup requested an unapproved action'));
          return;
        }
        if (events().filter(event => event.method === 'item/started' && event.params?.item?.type === 'toolCall').length > 12)
          reject(new Error('Tool usability turn exceeded its call budget'));
      }, 50);
    });
    const terminal = await Promise.race([exhausted, rpc.waitForNotification(
      event => event.method === 'turn/completed' && belongsToTurn(event),
      requestTimeoutSeconds * 1_250, 'tool usability turn',
    )]);
    assert.equal(terminal.params.turn.status, 'completed', terminal.params.error?.message);
  } finally {
    clearInterval(monitor);
    const calls = events().filter(event => ['item/started', 'item/completed'].includes(event.method)
      && event.params?.item?.type === 'toolCall')
      .map(event => ({ event: event.method, ...event.params.item }));
    const response = events().filter(event => event.method === 'item/delta')
      .map(event => event.params?.delta?.text || '').join('');
    const heading = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?工具反馈(?=[\s*：:]|$)[*：: \t]*/mu.exec(response);
    if (heading) modelFeedback = response.slice(heading.index + heading[0].length).trim() || null;
    await context.writeArtifactJson('tool-usability-observations.json', {
      variant, model: model.model, contextWindow, outputAllowance, availableTools, calls,
      response, modelFeedback, elapsedMs: Date.now() - startedAt,
    });
  }
  const completed = events().filter(event => event.method === 'item/completed'
    && event.params?.item?.type === 'toolCall').map(event => event.params.item);
  const succeeded = completed.filter(item => item.status === 'completed');
  if (variant === 'files') {
    assert.equal(await readFile(fixturePath, 'utf8'), original.replace('OWNED_STATE=pending', 'OWNED_STATE=ready'));
    assert.ok(succeeded.some(item => item.name === 'read' && item.output?.includes(`OWNED_STATE=ready ${marker}`)));
  } else if (variant === 'script') {
    const starts = events().filter(event => event.method === 'item/started').map(event => event.params?.item);
    const launches = succeeded.filter(item => item.name === 'Workflow');
    assert.equal(completed.filter(item => item.name === 'Workflow').length, 1, 'one execution per requested script');
    assert.equal(launches.length, 1);
    const scriptInput = starts.find(item => item?.name === 'Workflow')?.input;
    assert.deepEqual(JSON.parse(scriptInput.args_json), { batch: [2, 5], options: { multiplier: 3 } });
    const run = JSON.parse(launches[0].output);
    const jobRead = starts.find(item => item?.name === 'TaskOutput' && item.input?.task_id === run.run_id);
    if (jobRead) {
      const receipt = succeeded.find(item => item.id === jobRead.id);
      const task = JSON.parse(receipt.output).task;
      assert.equal(task.status, 'completed');
      assert.equal(JSON.parse(task.output).result.total, 21);
    } else {
      const fileRead = starts.find(item => item?.name === 'read' && item.input?.file_path === run.output_file);
      const receipt = succeeded.find(item => item.id === fileRead?.id);
      assert.ok(receipt && /"total"\s*:\s*21/u.test(receipt.output), 'read the persisted result of the original run');
    }
  } else if (draft) {
    const definition = await request('workflow/read', { id: draft.id });
    assert.equal(definition.savedVersion, 1);
    assert.deepEqual(definition.nodes.find(node => node.id === 'collect')?.config?.outputSchema?.required, ['len', 'digits', 'upper']);
  } else if (variant === 'memory') {
    assert.ok(succeeded.some(item => item.name === 'remember' && item.output.includes(marker)));
    const matches = succeeded.findLast(item => item.name === 'memory_search');
    const result = JSON.parse(matches.output).results.find(entry => JSON.stringify(entry).includes(marker));
    assert.ok(result?.id);
    const read = succeeded.findLast(item => item.name === 'memory_get');
    const observation = JSON.parse(read.output).observation;
    assert.equal(observation.id, result.id);
    assert.ok(JSON.stringify(observation).includes(marker));
  } else if (deferred) {
    const discovery = succeeded.find(item => item.name === 'tool_search');
    assert.ok(discovery?.output?.includes(probeTool), 'the Provider must discover the deferred extension');
    const execution = events().find(event => event.method === 'item/started'
      && event.params?.item?.name === 'tool_execute' && event.params.item.input?.tool_name === probeTool)?.params.item;
    assert.ok(execution, 'the discovered capability must be routed through tool_execute');
    assert.ok(succeeded.some(item => item.id === execution.id && item.output.includes('BUNDLE_PROBE_OK')));
    assert.equal(await readFile(mcpCount, 'utf8'), 'x', 'one exact invocation reaches the owned MCP transport');
  } else if (variant === 'cron') {
    const job = JSON.parse(succeeded.find(item => item.name === 'cron_create').output);
    assert.ok(job.id);
    assert.equal(job.prompt, reminderNote);
    assert.equal(job.schedule.kind, 'at');
    assert.equal(Date.parse(job.schedule.at), Date.parse(reminderAt));
    const lists = succeeded.filter(item => item.name === 'cron_list');
    assert.ok(lists.length >= 2 && lists.some(item => item.output.includes(job.id)));
    assert.ok(!lists.at(-1).output.includes(job.id));
    const deleteCall = events().find(event => event.method === 'item/started'
      && event.params?.item?.name === 'cron_delete' && event.params.item.input?.id === job.id)?.params.item;
    assert.ok(deleteCall);
    const deletion = succeeded.find(item => item.id === deleteCall.id);
    assert.equal(JSON.parse(deletion.output).deleted, true);
  } else {
    const receipt = succeeded.findLast(item => item.name === 'TaskGet');
    assert.ok(receipt, 'status must be checked by task ID');
    const created = succeeded.find(item => item.name === 'TaskCreate');
    assert.equal(JSON.parse(created.output).task?.status, 'pending');
    const task = JSON.parse(receipt.output).task;
    assert.equal(task.status, 'completed');
    assert.equal(task.owner, 'offline-reviewer');
  }
  return { variant, model: model.model, actualArtifactOrReceipt: true,
    modelFeedbackCaptured: modelFeedback !== null,
    toolCalls: completed.length, toolFailures: completed.length - succeeded.length };
});
