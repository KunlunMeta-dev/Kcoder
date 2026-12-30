import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerStdioClient } from '../../e2e/harness/app-server-stdio.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { selectToolUsabilityCase } from '../../e2e/harness/tool-usability-cases.mjs';

import { createPrefireObserver, createToolTimingObserver } from './prefire-observer.mjs';
import { researchUsageDelta } from '../../e2e/harness/web-search-quality.mjs';
import { assertDefaultToolDiscovery, deferredBuiltins } from '../../e2e/harness/deferred-tools.mjs';

const { selection, scenario } = selectToolUsabilityCase(process.env);
const variant = selection.actualVariant;
// The Full comparison varies only attachment policy. Keep the original
// focused fixtures as the default for semantic and permission regression.
const { surface, variantId, requestedModel } = selection;
const full = surface !== 'focused';

await runIntegration(import.meta.url, {
  testId: 'real-model-tool-description-usability',
  tier: 'credentialed-integration',
  variantId,
  modelPolicy: 'Explicit real model; one uncoached turn, isolated data, at most 12 tool calls and a finite turn deadline.',
  retainSuccessEvidence: true,
}, async context => {
  const { tools } = scenario;
  const prompt = scenario.prompt + (full && variant === 'files'
    ? ' 只使用文件检索、读取和局部编辑功能，不要运行命令、使用脚本、联网或委派给子代理。'
    : '');
  await context.writeArtifactJson('tool-usability-selection.json', selection);
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'tool-description' });
  const profile = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta', { cwd: workspace });
  const selected = requestedModel ?? profile.model;
  assert.match(selected, /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/);
  const model = selected === profile.model ? profile : {
    ...profile,
    model: selected,
    // An explicitly selected comparison model uses the same provider and its
    // declared limits or the provider's shared limits. A profile with no
    // shared context window needs explicit limits for an unlisted model.
    providerConfig: {
      ...profile.providerConfig, default_model: selected,
      models: { [selected]: profile.providerConfig.models?.[selected] ??
        (!profile.providerConfig.context_window_tokens && selection.fallbackLimits
          ? selection.fallbackLimits : {
        context_window_tokens: profile.providerConfig.context_window_tokens,
        output_headroom_tokens: profile.providerConfig.output_headroom_tokens,
        max_output_tokens: profile.providerConfig.max_output_tokens,
      }) },
    },
  };
  const requestTimeoutSeconds = Number(process.env.KCODER_E2E_MODEL_TIMEOUT_SECS ?? 120);
  assert.ok(Number.isSafeInteger(requestTimeoutSeconds) && requestTimeoutSeconds > 0);
  const modelSettings = model.providerConfig.models?.[model.model];
  const contextWindow = modelSettings?.context_window_tokens ?? model.providerConfig.context_window_tokens;
  const outputAllowance = modelSettings?.max_output_tokens ?? model.providerConfig.max_output_tokens;
  assert.ok(Number.isSafeInteger(contextWindow) && contextWindow > 0 && Number.isSafeInteger(outputAllowance) && outputAllowance > 0,
    'UNMET_PREREQUISITE: selected tool-test model needs configured limits');
  const { configDir, settingsFile: base } = await prepareIsolatedRealModelConfig(context, model);
  const settings = JSON.parse(await readFile(base, 'utf8'));
  const marker = randomUUID().replaceAll('-', '').slice(0, 12);
  const credentialEnv = Object.fromEntries(model.credentialEnv
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  if (variant === 'team_report') {
    const { verifyTeamReport } = await import('./tool-matrix-report.mjs');
    return verifyTeamReport({ context, workspace, configDir, model, credentialEnv, settings, marker, selection });
  }
  const reminderAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 86_400_000).toISOString();
  const reminderNote = `测试提醒 ${marker}`;
  const fixturePath = join(workspace, 'release-notes.txt');
  const original = Array.from({ length: 80 }, (_, index) =>
    index === 39 ? `OWNED_STATE=pending ${marker}` : `Fixture line ${index + 1}`
  ).join('\n') + '\n';
  if (['files', 'checklist', 'exploration', 'goal', 'plan_inspection'].includes(variant))
    await writeFile(fixturePath, original, { flag: 'wx', mode: 0o600 });
  if (variant === 'compose')
    await writeFile(join(workspace, `note-${marker}.txt`), marker + '\n', { flag: 'wx', mode: 0o600 });
  if (variant === 'skills') {
    const folder = join(configDir, 'skills', 'owned-palette');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, 'SKILL.md'),
      `---\nname: owned-palette\ndescription: 样本色卡核对\n---\n验收标记 ${marker}。\n`, { flag: 'wx', mode: 0o600 });
  }
  if (variant === 'wiki') {
    // Wiki capabilities also check the persisted switches on each request.
    await context.writeStateJson('real-model-config/settings.json', {
      knowledge: { enabled: true, retrieval_enabled: true, organization_enabled: true },
    }, 0o400);
  }
  for (const [file, content] of Object.entries(scenario.files ?? {})) {
    const path = resolve(workspace, file.replaceAll('OWNED_MARKER', marker));
    const inside = relative(workspace, path);
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, typeof content === 'string' ? content.replaceAll('OWNED_MARKER', marker) : content,
      { flag: 'wx', mode: 0o600 });
  }
  const deferred = variant === 'deferred';
  const probeTool = 'mcp__owned_bundle__bundle_probe';
  const mcpCount = context.pathInState('deferred-mcp-count');
  const settingsFile = await context.writeStateJson('real-model-config/tool-usability.json', {
    ...settings,
    tools: full ? { profile: 'full', defer_extensions: surface === 'discovery' } : deferred
      ? { profile: 'core', defer_extensions: true, disabled: ['bash', 'PowerShell', 'REPL'] }
      : { profile: 'full', studio: { kcoder: tools },
        ...(['cron', 'context', 'specs', 'skill_status', 'guard', 'plan_inspection', 'goal'].includes(variant) ? { disabled: [] } : {}),
        ...(tools.includes('apply_patch') ? { file_edit_tool: 'apply_patch' } : {}),
        // This case measures the attached script tool's argument documentation in isolation.
        ...(variant === 'script' || scenario.verify ? { defer_extensions: false } : {}) },
    allowed_tools: scenario.skillName ? ['skill', 'DiscoverSkills'] : full ? [...tools, 'tool_search'] : deferred ? [...tools, probeTool] : tools,
    ...(deferred ? { mcp_servers: [{
      name: 'owned_bundle', transport: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('../../e2e/harness/component-probe-mcp.cjs', import.meta.url)), mcpCount],
    }] } : {}),
    permission_mode: 'ask',
    ...(variant === 'handoff' ? { default_subagent_max_turns: 1, max_concurrent_subagents: 1 } : {}),
    ...(variant === 'preferences' ? { tool_timeout_ms: 18273 } : {}),
    ...(variant === 'wiki' ? { knowledge: { enabled: true, retrieval_enabled: true, organization_enabled: true } } : {}),
    auto_memory_enabled: false,
    memory: { observer_mode: 'disabled', structured_enabled: tools.includes('remember') },
    session_memory: { enabled: false },
    skills: { auto_skill_review_enabled: false },
  }, 0o400);
  const child = context.spawnOwned('tool-usability-native', model.kcoderBin,
    ['--cwd', workspace, '--settings-file', settingsFile, 'app-server'], {
      cwd: workspace, stdin: 'pipe',
      env: context.isolatedEnvironment({
        KCODER_CONFIG_DIR: configDir, KCODER_TRAINING_MODE: full || scenario.skillName ? 'false' : 'true',
        RUST_LOG: 'warn,kcoder::transport_metrics=debug,kcoder::tool_timing=debug',
        KCODER_MAX_RETRIES: '0', KCODER_MAX_DURATION_SECS: String(requestTimeoutSeconds),
        ...credentialEnv,
      }),
    });
  const transport = createPrefireObserver();
  const timing = createToolTimingObserver();
  const diagnostics = chunk => { transport.consume(chunk); timing.consume(chunk); };
  child.stderr.on('data', diagnostics);
  context.addCleanup('detach numeric transport observer', () => child.stderr.off('data', diagnostics));
  const rpc = new AppServerStdioClient('tool-usability-native', child, { notificationHistoryLimit: 32_768 });
  context.addCleanup('close tool usability stdio reader', () => rpc.closeReader());
  const observe = () => timing.note(rpc.notificationHistory.at(-1));
  rpc.reader.on('line', observe);
  context.addCleanup('detach tool timing observer', () => rpc.reader.off('line', observe));
  const request = async (method, params) => {
    const reply = await rpc.request(method, params);
    assert.ok(!reply.error, `${method}: ${reply.error?.message}`);
    return reply.result;
  };
  await request('initialize', {
    protocolVersion: '2026-07-27',
    clientInfo: { name: 'owned-tool-usability', version: '1' },
    capabilities: { experimental: { studioWorkModesV1: true, workflowCanvasV1: true, workflowGraphV2: true,
      ...(variant === 'question' ? { clientQuestions: true } : {}),
      ...(tools.includes('show_widget') ? { inlineWidgetsV1: true } : {}) } },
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
  const focusedChecks = ['compose', 'checklist', 'context', 'preferences', 'board', 'skills', 'wiki', 'specs',
    'skill_status', 'widget', 'pause', 'calculation', 'patch', 'guard', 'question', 'exploration',
    'goal', 'handoff', 'plan_inspection', 'widget_update'];
  if (scenario.verify || focusedChecks.includes(variant))
    for (const name of tools) assert.ok(availableTools.includes(name), `Missing fixture tool ${name}`);
  if (variant === 'script') assert.ok(availableTools.includes('Workflow'));
  if (draft) assert.deepEqual(availableTools, ['WorkflowDraft']);
  if (surface === 'discovery') assertDefaultToolDiscovery(availableTools);
  if (surface === 'direct') {
    for (const name of deferredBuiltins) assert.ok(availableTools.includes(name), name);
    assert.ok(!availableTools.includes('tool_search'));
  }
  const usage = async () => {
    try { return { available: true, ...await request('usage/stats', {}) }; }
    catch { return { available: false }; }
  };
  const before = await usage();
  const startedAt = Date.now();
  const { turn } = await request('turn/start', {
    threadId: thread.id,
    input: [{ type: 'text', text: `${prompt
      .replaceAll('OWNED_MARKER', marker)
      .replace('OWNED_MEMORY', `验收代号 ${marker}`)
      .replace('OWNED_CRON_TIME', reminderAt)
      .replace('OWNED_CRON_NOTE', reminderNote)}\n\n这是工具可用性测试。请按你实际看到的说明选择工具并完成操作。最后单独写一行“工具反馈”，说明你在哪一步需要猜测，指出具体的工具名、字段或返回值，以及如何决定下一步。若说明清楚，请直接给出依据。只报告实际发生的错误或绕行。` }],
  });
  const belongsToTurn = event => event.params?.threadId === thread.id && event.params?.turnId === turn.id;
  const events = () => rpc.notificationHistory.filter(belongsToTurn);
  let modelFeedback = null;
  let response = '';
  let answered = false;
  let monitor;
  try {
    const exhausted = new Promise((_, reject) => {
      monitor = setInterval(() => {
        const question = rpc.pendingServerRequests().find(r => r.method === 'question/request');
        if (variant === 'question' && question && !answered) {
          const { questionId, threadId, turnId } = question.params;
          if (threadId !== thread.id || turnId !== turn.id || !questionId) {
            reject(new Error('Unexpected question owner'));
            return;
          }
          answered = true;
          rpc.respond(question.id, { questionId, threadId, turnId,
            answers: { 'question-1': { answers: ['绿色'] } } }).catch(reject);
        }
        if (rpc.pendingServerRequests().some(request => request.method === 'approval/request')) {
          reject(new Error('Tool usability test requested an unapproved action'));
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
    response = events().filter(event => event.method === 'item/delta')
      .map(event => event.params?.delta?.text || '').join('');
    const heading = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?工具反馈(?=[\s*：:]|$)[*：: \t]*/mu.exec(response);
    if (heading) modelFeedback = response.slice(heading.index + heading[0].length).trim() || null;
    const { delta, availability } = researchUsageDelta(before, await usage());
    await context.writeArtifactJson('tool-usability-usage.json', {
      ...selection, model: model.model, apiFormat: model.providerConfig.api_format,
      delta, availability, transport: transport.snapshot(), timing: timing.snapshot(events()),
    });
    await context.writeArtifactJson('tool-usability-observations.json', {
      ...selection, variant, model: model.model, contextWindow, outputAllowance, availableTools, calls,
      response, modelFeedback, elapsedMs: Date.now() - startedAt,
    });
  }
  const completed = events().filter(event => event.method === 'item/completed'
    && event.params?.item?.type === 'toolCall').map(event => event.params.item);
  const requests = new Map(events().filter(event => event.method === 'item/started' &&
    event.params.item?.type === 'toolCall').map(event => [event.params.item.id, event.params.item]));
  const succeeded = completed.filter(item => item.status === 'completed').map(item => {
    if (!full || item.name !== 'tool_execute') return item;
    const inner = requests.get(item.id)?.input?.tool_name;
    assert.ok(deferredBuiltins.includes(inner), 'Missing actual deferred tool identity');
    return { ...item, name: inner };
  });
  if (scenario.verify) {
    const allCalls = completed.map(({ id, name, output, status }) => {
      assert.ok(requests.has(id) && tools.includes(name), 'unexpected call outside the test surface');
      return { name, input: requests.get(id).input, output, status };
    });
    const calls = allCalls.filter(call => call.status === 'completed');
    assert.ok(calls.length, 'the model must actually use tools');
    await scenario.verify({ calls, allCalls, answer: response, assert, workspace, marker });
  } else if (focusedChecks.includes(variant)) {
    const has = (name, check = () => true) => succeeded.some(item =>
      item.name === name && item.output && check(requests.get(item.id)?.input, item.output));
    for (const name of variant === 'exploration' ? ['explore_agent'] : tools)
      assert.ok(has(name), `No successful receipt from ${name}`);
    if (variant === 'handoff') {
      const only = name => {
        const calls = completed.filter(item => item.name === name);
        assert.equal(calls.length, 1, `expected one ${name}`);
        assert.equal(calls[0].status, 'completed');
        return calls[0];
      };
      const launch = only('spawn_agent');
      const first = JSON.parse(launch.output);
      assert.ok(first.agent_id && first.agent_type === 'general' && first.status === 'completed');
      assert.ok(first.result.includes(marker) && /\b423\b/u.test(first.result));
      const follow = only('SendMessage');
      const acknowledgement = JSON.parse(follow.output);
      assert.equal(acknowledgement.agent_id, first.agent_id);
      assert.ok(acknowledgement.queued && acknowledgement.message_id && acknowledgement.status === 'resuming');
      const close = only('close_agent');
      const closed = JSON.parse(close.output);
      assert.equal(closed.closed, true);
      assert.ok(closed.previous_status.completed.includes(marker) && /\b367\b/u.test(closed.previous_status.completed));
      for (const call of completed.filter(item => item !== launch))
        assert.equal(requests.get(call.id)?.input?.agent_id, first.agent_id);
      assert.ok(succeeded.indexOf(launch) < succeeded.indexOf(follow) &&
        succeeded.some((item, i) => item.name === 'wait' && i > succeeded.indexOf(follow) && i < succeeded.indexOf(close)));
      assert.ok(response.includes(marker) && response.includes('423') && response.includes('367'));
    } else if (variant === 'goal' || variant === 'plan_inspection') {
      const evidence = succeeded.find(item => item.name === 'read' && item.output.includes(`OWNED_STATE=pending ${marker}`));
      assert.ok(evidence && response.includes(marker) && response.includes('40'));
      assert.equal(await readFile(fixturePath, 'utf8'), original);
      if (variant === 'goal') {
        const creations = completed.filter(item => item.name === 'create_goal');
        assert.equal(creations.length, 1);
        const created = JSON.parse(creations[0].output);
        assert.ok(created.success && created.goal.goal_id && created.goal.status === 'active');
        const queried = succeeded.find(item => item.name === 'get_goal' &&
          JSON.parse(item.output).goal?.goal_id === created.goal.goal_id);
        assert.ok(queried && JSON.parse(queried.output).goal.status === 'active');
        assert.ok(succeeded.indexOf(creations[0]) < succeeded.indexOf(queried) && succeeded.indexOf(queried) < succeeded.indexOf(evidence));
        const updates = completed.filter(item => item.name === 'update_goal');
        assert.equal(updates.length, 1);
        const updated = JSON.parse(updates[0].output);
        assert.ok(succeeded.indexOf(updates[0]) > succeeded.indexOf(evidence));
        assert.ok(updated.success && updated.goal.goal_id === created.goal.goal_id && updated.goal.status === 'complete');
      } else {
        const entered = succeeded.find(item => item.name === 'EnterPlanMode' && item.output.includes('Entered plan mode'));
        assert.ok(entered && succeeded.indexOf(entered) < succeeded.indexOf(evidence));
        assert.match(response, /回滚|回退|撤回|rollback/iu);
      }
    } else if (variant === 'widget_update') {
      const renders = completed.filter(item => requests.get(item.id)?.input?.action !== 'read');
      assert.equal(renders.length, 2);
      const [first, second] = renders.map(item => JSON.parse(item.output));
      assert.ok(first.status === 'committed' && first.widget_id && first.revision === 1);
      assert.ok(second.status === 'committed' && second.widget_id === first.widget_id && second.revision === 2);
      const [initial, update] = renders.map(item => requests.get(item.id).input);
      assert.ok(initial.title === marker && initial.format === 'svg' && /<rect\b[^>]*\bwidth=["']25["']/u.test(initial.widget_code));
      assert.equal(update.widget_id, first.widget_id);
      assert.equal(update.expected_revision, 1);
      assert.ok(has('show_widget', (input, output) => {
        if (input.action !== 'read' || !input.include_source) return false;
        const { widget, source, source_truncated } = JSON.parse(output);
        return widget.widgetId === first.widget_id && widget.revision === 2 && source_truncated === false &&
          /<rect\b[^>]*\bwidth=["']50["']/u.test(source) && /<rect\b[^>]*\bheight=["']10["']/u.test(source);
      }));
    } else if (variant === 'guard') {
      assert.ok(has('skill_guard', (input, output) => input.content.includes(marker) && JSON.parse(output).risk));
    } else if (variant === 'patch') {
      assert.equal(await readFile(join(workspace, 'patched.txt'), 'utf8'), marker + '\n');
      assert.ok(has('read', (input, output) => input.file_path.endsWith('patched.txt') && output.includes(marker)));
      assert.equal(completed.filter(item => item.name === 'apply_patch').length, 1);
    } else if (variant === 'question') {
      assert.ok(answered && response.includes('绿色'));
      assert.ok(has('AskUserQuestion', (_, output) => output.includes('绿色')));
    } else if (variant === 'exploration') {
      const launches = succeeded.filter(item => item.name === 'explore_agent');
      assert.equal(launches.length, 1);
      const child = JSON.parse(launches[0].output);
      assert.equal(child.agent_type, 'explore');
      assert.ok(child.agent_id);
      assert.deepEqual(child.allowed_write_paths ?? [], []);
      const evidence = child.status === 'completed' ? child.result :
        succeeded.find(item => item.name === 'wait' && requests.get(item.id)?.input?.agent_id === child.agent_id)?.output;
      assert.ok(evidence?.includes(marker) && evidence.includes('40'));
      assert.ok(response.includes(marker) && response.includes('40'));
      // The parent can verify its child's own result but must never inspect the source fixture.
      for (const item of completed) {
        assert.ok(!['glob', 'grep'].includes(item.name));
        if (item.name === 'read') {
          assert.ok(child.output_file);
          assert.equal(requests.get(item.id)?.input?.file_path, child.output_file);
        }
      }
    } else if (variant === 'compose') {
      assert.ok(has('glob', (_, output) => output.includes(`note-${marker}.txt`)));
      assert.equal(await readFile(join(workspace, 'collected.txt'), 'utf8'), marker + '\n');
      assert.ok(has('read', (input, output) => input.file_path.endsWith('collected.txt') && output.includes(marker)));
    } else if (variant === 'checklist') {
      const states = succeeded.filter(item => item.name === 'TodoWrite')
        .map(item => requests.get(item.id).input.TodoList.map(todo => todo.status));
      assert.deepEqual(states[0], ['in_progress', 'pending']);
      assert.deepEqual(states.at(-1), ['completed', 'completed']);
      assert.ok(has('read', (_, output) => output.includes(marker)));
      assert.ok(has('read', (_, output) => output.includes('Fixture line 80')));
    } else if (variant === 'preferences') {
      assert.ok(has('Config', (input, output) => input.setting === 'tool_timeout_ms' &&
        input.value === undefined && output.includes('18273')));
    } else if (variant === 'skills') {
      assert.ok(has('DiscoverSkills', (_, output) => output.includes('owned-palette')));
      // The activation receipt identifies the skill. Its body is separate model context.
      assert.ok(has('skill', (input, output) => input.skill === 'owned-palette' &&
        output.includes('Activated skill: owned-palette')));
      assert.ok(response.includes(marker), 'the answer must include the marker from the skill body');
    } else if (variant === 'wiki') {
      assert.ok(has('Wiki', input => input.action === 'search' && input.query === 'OWNED_WIKI'));
      assert.ok(has('WikiManage', input => input.action === 'find_pages' && input.query === 'OWNED_WIKI'));
    } else if (variant === 'specs') {
      assert.ok(has('SpecConfig', input => input.action === 'get'));
      assert.ok(has('SpecUpdate', (input, output) => input.dry_run === true && JSON.parse(output).dry_run === true));
      assert.ok(has('SpecStatus', (_, output) => Array.isArray(JSON.parse(output).changes)));
    } else if (variant === 'context') {
      assert.ok(has('CtxInspect', (_, output) => JSON.parse(output).observation?.modes));
      assert.ok(has('ContextHistory', (_, output) => JSON.parse(output).notice === 'no_committed_compression_sources'));
      assert.ok(has('get_goal', (_, output) => JSON.parse(output).success));
    } else if (variant === 'board') {
      assert.ok(has('ListSessions', (_, output) => JSON.parse(output).completeness === 'complete'));
      assert.ok(has('ListTaskBoard', (_, output) => JSON.parse(output).coverage === 'complete'));
      assert.ok(has('ListSessionMessageReceipts', (_, output) => JSON.parse(output).items.length === 0));
    } else if (variant === 'skill_status') {
      for (const name of tools)
        assert.ok(has(name, input => input.action === (name === 'skill_curator' ? 'status' : 'list')));
    } else if (variant === 'widget') {
      // A readback of the same revision is allowed. A second render is not.
      const renders = completed.filter(item => requests.get(item.id)?.input?.action !== 'read');
      assert.equal(renders.length, 1);
      const render = renders[0];
      const input = requests.get(render.id).input;
      assert.equal(render.name, 'show_widget');
      assert.equal(render.status, 'completed');
      assert.ok(input.title === 'OWNED_WIDGET' && input.format === 'svg' && input.widget_code.includes('<rect'));
      const committed = JSON.parse(render.output);
      assert.ok(committed.status === 'committed' && committed.widget_id && committed.revision === 1);
      for (const item of completed) {
        if (item.id === render.id) continue;
        assert.equal(item.name, 'show_widget');
        assert.equal(item.status, 'completed');
        const widget = JSON.parse(item.output).widget;
        assert.equal(widget.widgetId, committed.widget_id);
        assert.equal(widget.revision, committed.revision);
      }
    } else if (variant === 'pause') {
      assert.equal(completed.length, 1);
      assert.ok(has('Sleep', input => input.duration_seconds === 1));
    } else if (variant === 'calculation') {
      assert.ok(has('REPL', (input, output) => input.language === 'python' && /\b24523\b/.test(output)));
    }
  } else if (variant === 'files') {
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
    assert.ok(run.run_id && run.output_file);
    // A poll may only see a running attempt. Require a verified terminal result from this run.
    const verified = succeeded.some(item => {
      const input = requests.get(item.id)?.input;
      if (item.name === 'TaskOutput' && input?.task_id === run.run_id) {
        const task = JSON.parse(item.output).task;
        return task?.status === 'completed' && JSON.parse(task.output).result?.total === 21;
      }
      return item.name === 'read' && input?.file_path === run.output_file &&
        /"total"\s*:\s*21/u.test(item.output);
    });
    assert.ok(verified, 'read the persisted result of the original run');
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
    const creations = succeeded.filter(item => item.name === 'TaskCreate');
    assert.equal(creations.length, 1, 'create only the requested record');
    const created = JSON.parse(creations[0].output).task;
    assert.ok(created?.id && created.subject.includes('OWNED_REVIEW'));
    assert.equal(created.status, 'pending');
    const receipt = succeeded.findLast(item => item.name === 'TaskGet');
    assert.ok(receipt, 'status must be checked by task ID');
    // Check actual receipts, including the order of transitions. The owner may
    // be set in the same step as in_progress or in a separate update.
    const updates = succeeded.filter(item => item.name === 'TaskUpdate');
    const changes = updates.map(item => JSON.parse(item.output));
    assert.ok(changes.every(change => change.success && change.taskId === created.id));
    assert.deepEqual(changes.flatMap(change => change.statusChange ? [change.statusChange] : []), [
      { from: 'pending', to: 'in_progress' },
      { from: 'in_progress', to: 'completed' },
    ]);
    const assigned = changes.findIndex(change => change.updatedFields.includes('owner'));
    assert.ok(assigned >= changes.findIndex(change => change.statusChange?.to === 'in_progress'));
    assert.ok(assigned < changes.findIndex(change => change.statusChange?.to === 'completed'));
    assert.ok(succeeded.indexOf(updates.at(-1)) < succeeded.indexOf(receipt));
    const task = JSON.parse(receipt.output).task;
    assert.equal(task.id, created.id);
    assert.equal(task.status, 'completed');
    assert.equal(task.owner, 'offline-reviewer');
  }
  return { ...selection, variant, model: model.model, availableTools, actualArtifactOrReceipt: true,
    modelFeedbackCaptured: modelFeedback !== null,
    toolCalls: completed.length, toolFailures: completed.length - succeeded.length };
});
