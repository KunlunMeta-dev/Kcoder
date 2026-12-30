// Isolated capability probes. Rejected prerequisites are never successful execution samples.
import path from 'node:path';
import { modelToolName } from '../apps/kcoder-studio/e2e/harness/model-tool-names.mjs';

export function auditCases({ workspace, root, catalog, repeats = 3, externalConsent = false }) {
  const available = new Set(catalog.map(t => (t.function || t).name));
  const plan = [];
  const blocked = [];
  const probe = (name, input, count = repeats, mode = 'execution') => {
    const rawName = modelToolName(name);
    if (!available.has(rawName)) return;
    for (let round = 0; round < count; round++) plan.push({ rawName, rawInput: input, category: `audit:${name}`, round, mode });
  };
  const defer = (name, reason) => {
    const rawName = modelToolName(name);
    if (available.has(rawName)) blocked.push({ name: rawName, reason });
  };
  const ownedAgent = s => s.ids.agent || 'benchmark-agent-not-created';
  const ownedTask = s => s.ids.task || 'benchmark-task-not-created';
  const ownedShell = s => s.ids.shell || 'benchmark-shell-not-created';
  probe('Config', { setting: 'tool_timeout_ms' });
  probe('CtxInspect', {});
  probe('DiscoverSkills', { description: 'Find the isolated benchmark skill', limit: 3 });
  defer('LocalMemoryRecall', 'Uses the real HOME/USERPROFILE notes namespace instead of the isolated KCODER_CONFIG_DIR; personal notes are excluded.');
  probe('Sleep', { duration_seconds: 0.02 });
  probe('glob', { pattern: '**/*.txt', path: path.join(workspace, 'corpus'), limit: 100 });
  probe('memory_search', { query: 'benchmark', limit: 3 });
  probe('memory_get', { id: 1 });
  probe('remember', { fact: 'Synthetic benchmark note in the isolated profile only.', category: 'benchmark' }, 1);
  probe('skill_curator', { action: 'status' });
  probe('skill_guard', { content: '# Benchmark\nRead only the synthetic fixture.', name: 'benchmark' });
  probe('skill_hub', { action: 'list' });
  probe('skill_manage', { action: 'list' });
  probe('skill', { skill: 'benchmark-latency' });
  probe('TodoWrite', { TodoList: [{ content: 'Measure the synthetic fixture', activeForm: 'Measuring the synthetic fixture', status: 'in_progress' }] });
  probe('TaskCreate', { subject: 'Isolated latency probe', description: 'Synthetic task metadata only; no external work.' }, 1);
  probe('TaskList', {});
  probe('TaskGet', s => ({ taskId: ownedTask(s) }));
  probe('TaskUpdate', s => ({ taskId: ownedTask(s), status: 'in_progress' }));
  probe('bash', { command: 'printf AGENT_BENCH_AUDIT_OK', timeout: 10000 });
  probe('bash', { command: 'sleep 3; printf AGENT_BENCH_BACKGROUND_OK', timeout: 10000, run_in_background: true }, 1, 'background_setup');
  probe('TaskOutput', s => ({ task_id: ownedShell(s), block: false }));
  probe('TaskStop', s => ({ task_id: ownedShell(s) }), 1);
  probe('REPL', { language: 'python', code: 'print("AGENT_BENCH_AUDIT_OK")', timeout: 5 });
  probe('REPL', { language: 'javascript', code: 'console.log("AGENT_BENCH_AUDIT_OK")', timeout: 5 });
  probe('REPL', { language: 'shell', code: 'printf AGENT_BENCH_AUDIT_OK', timeout: 5 });
  probe('read', { file_path: path.join(workspace, 'fixture.txt'), fresh: true, limit: 200 });
  probe('grep', { pattern: 'AGENT_BENCH_NEEDLE_3F27', path: path.join(workspace, 'corpus'), output_mode: 'content' });
  probe('write', s => ({ file_path: path.join(workspace, `audit-write-${s.index}.txt`), content: 'AGENT_BENCH_AUDIT_OK\n' }));
  probe('read', { file_path: path.join(workspace, 'edit-fixture.txt'), fresh: true });
  probe('edit', { file_path: path.join(workspace, 'edit-fixture.txt'), old_string: 'BEFORE', new_string: 'AFTER' }, 1);
  probe('WorkflowDraft', { action: 'list' });
  probe('Workflow', { script: 'log("AGENT_BENCH_WORKFLOW_OK"); 42;', timeout_seconds: 5, max_agent_turns: 1 }, 1, 'background_start');
  probe('get_goal', {});
  probe('cron_list', {});
  // These require an explicit product action, beyond measuring a tool's latency.
  defer('create_goal', 'No long-running user goal is created by a latency benchmark.');
  defer('update_goal', 'No owned active goal exists; a missing-goal error is not execution latency.');
  defer('cron_create', 'No persistent schedule was requested; scheduler creation is excluded.');
  defer('cron_delete', 'No owned scheduled job exists to delete.');
  defer('Snip', 'No production transcript is rewritten; synthetic transcript control needs a dedicated fixture.');
  defer('VerifyPlanExecution', 'No actual execution plan or verified completion exists to certify.');
  probe('SpecStatus', {});
  probe('SpecConfig', { action: 'get' });
  probe('SpecUpdate', { dry_run: true });
  for (const name of ['SpecInit', 'SpecNewChange', 'SpecArchive', 'SpecCheck', 'SpecParallelDraft', 'SpecRecordVerification', 'SpecReview', 'SpecSync']) {
    defer(name, 'Requires the Specs/Superpowers workflow fixture and its activation prerequisites; not measured through a rejected call.');
  }
  probe('spawn_agent', { description: 'Run a bounded child', prompt: 'Return AGENT_BENCH_CHILD_OK only. Do not use tools.', context_mode: 'none', max_turns: 1, run_in_background: false }, 1);
  probe('SendMessage', s => ({ agent_id: ownedAgent(s), message: 'Return AGENT_BENCH_CHILD_OK only. Do not use tools.', max_turns: 1 }), 1);
  probe('wait', s => ({ agent_id: ownedAgent(s), timeout_ms: 1000 }));
  probe('close_agent', s => ({ agent_id: ownedAgent(s) }), 1);
  probe('explore_agent', { subagent_type: 'explore', description: 'Run a read-only child', prompt: 'Return AGENT_BENCH_CHILD_OK only. Do not use tools.', context_mode: 'none', max_turns: 1, run_in_background: false }, 1);
  probe('WorktreeCreate', { path: path.join(root, 'owned-worktree'), newBranch: 'bench-owned' }, 1);
  probe('EnterWorktree', { path: path.join(root, 'owned-worktree') }, 1);
  probe('ExitWorktree', { action: 'keep' }, 1);
  probe('WorktreeRemove', { path: path.join(root, 'owned-worktree') }, 1);
  probe('ocr', { command: 'review', preview: true, path: workspace }, 1);
  // Real public requests are limited to a single known, credential-free page/query.
  if (externalConsent) {
    probe('WebFetch', { url: 'https://example.com/' }, 1, 'external_request');
    probe('WebBrowser', { url: 'https://example.com/', action: 'navigate' }, 1, 'external_request');
    probe('WebSearch', { query: 'IANA example domains', num_results: 3 }, 1, 'external_request');
  } else for (const name of ['WebFetch', 'WebBrowser', 'WebSearch']) {
    defer(name, 'Requires --consent external-provider and KCODER_TEST_SEARCH_EXTERNAL=1 for public requests.');
  }
  probe('TaskUpdate', s => ({ taskId: ownedTask(s), status: 'completed' }), 1, 'fixture_cleanup');
  probe('TodoWrite', { TodoList: [{ content: 'Measure the synthetic fixture', activeForm: 'Measuring the synthetic fixture', status: 'completed' }] }, 1, 'fixture_cleanup');
  const represented = new Set([...plan.map(p => p.rawName), ...blocked.map(p => p.name)]);
  for (const name of available) if (!represented.has(name)) blocked.push({ name, reason: 'No verified isolated scenario is defined; not counted as a successful timing.' });
  return { plan, blocked };
}

// Native cases only touch an owned profile, worktree, or second owned session.
export function nativeAuditCases({ workspace, root, peerThreadId, gitAvailable, pageOrigin, mcpToolName }) {
  const marker = 'OWNED_NATIVE_TOOL_AUDIT_OK';
  const note = 'Synthetic native tool benchmark note';
  const fixture = path.join(workspace, 'fixture.txt');
  const worktree = path.join(root, 'owned-worktree');
  const windows = process.platform === 'win32';
  const shell = windows ? 'PowerShell' : 'bash';
  const shellEcho = windows ? `Write-Output '${marker}'` : `printf '%s\\n' '${marker}'`;
  const backgroundShell = windows ? `Start-Sleep -Seconds 60; ${shellEcho}` : `sleep 60; ${shellEcho}`;
  const schedule = { kind: 'at', at: new Date(Date.now() + 2 * 86_400_000).toISOString() };
  const question = { question: 'Choose the synthetic benchmark answer.', header: 'Fixture',
    options: [{ label: marker, description: 'Answer only this isolated benchmark question.' },
      { label: 'Other marker', description: 'Unused fixture choice.' }], multi_select: false };
  const cases = [
    ['Config', { setting: 'tool_timeout_ms' }],
    ['CtxInspect', {}],
    ['ContextHistory', {}],
    ['DiscoverSkills', { description: 'synthetic native benchmark fixture' }, /owned-benchmark/],
    ['Sleep', { duration_seconds: 0.02 }],
    ['glob', { pattern: '*.txt', path: workspace }, /fixture\.txt/],
    ['read', { file_path: fixture, fresh: true, limit: 10 }, /OWNED_NATIVE_TOOL_AUDIT_OK/],
    ['grep', { pattern: marker, path: fixture, output_mode: 'content' }, /OWNED_NATIVE_TOOL_AUDIT_OK/],
    ['write', { file_path: path.join(workspace, 'written.txt'), content: marker + '\n' }],
    ['read', { file_path: path.join(workspace, 'edit-fixture.txt'), fresh: true }, /BEFORE/, 'editRead'],
    ['edit', { file_path: path.join(workspace, 'edit-fixture.txt'), old_string: 'BEFORE', new_string: 'AFTER' }],
    [shell, { command: shellEcho, timeout: 10000 }, /OWNED_NATIVE_TOOL_AUDIT_OK/],
    ['apply_patch', { patch: `*** Begin Patch\n*** Add File: patch-fixture.txt\n+${marker}\n*** End Patch` }, /patch-fixture\.txt/],
    ['REPL', { language: 'python', code: `print('${marker}')`, timeout: 5 }, /OWNED_NATIVE_TOOL_AUDIT_OK/],
    ['remember', { fact: note, category: 'benchmark' }],
    ['memory_search', { query: note, limit: 3 }],
    ['memory_get', result => result.remember?.id ? { id: result.remember.id } : { id: 1 }],
    ['skill_guard', { content: '# Synthetic fixture\nRead a fixed local text.' }],
    ['skill_curator', { action: 'status' }],
    ['skill_hub', { action: 'list' }],
    ['skill_manage', { action: 'list' }],
    ['skill', { skill: 'owned-benchmark' }, /Activated skill/],
    ['TodoWrite', { TodoList: [{ content: 'Measure the owned fixture', activeForm: 'Measuring the owned fixture', status: 'completed' }] }],
    ['TaskCreate', { subject: 'Owned benchmark task', description: 'Synthetic metadata in this isolated profile.' }],
    ['TaskList', {}],
    ['TaskGet', result => result.TaskCreate?.task?.id && { taskId: result.TaskCreate.task.id }],
    ['TaskUpdate', result => result.TaskCreate?.task?.id && { taskId: result.TaskCreate.task.id, status: 'completed' }],
    [shell, { command: backgroundShell, timeout: 90000, run_in_background: true }, /task[_ ]id/i, 'shellStart'],
    ['TaskOutput', result => result.shellStart?.task_id && { task_id: result.shellStart.task_id, block: false }],
    ['TaskStop', result => result.shellStart?.task_id && { task_id: result.shellStart.task_id }],
    ['WorkflowDraft', { action: 'list' }],
    ['Workflow', { script: `log('${marker}'); 42;`, timeout_seconds: 5, max_agent_turns: 1 }],
    ['EnterPlanMode', {}, /Entered plan mode/],
    ['ExitPlanMode', { plan: 'Read the owned fixture and verify its fixed marker.' }, /Exited plan mode/],
    ['read', { file_path: fixture, fresh: true }, /OWNED_NATIVE_TOOL_AUDIT_OK/, 'planRead'],
    ['VerifyPlanExecution', result => result.planRead && {
      plan_summary: 'Read the owned fixture marker', all_steps_completed: true,
      verification_notes: 'The fixed marker was present in the read result.',
    }, /Plan verified/],
    ['get_goal', {}],
    ['create_goal', { objective: 'Read the owned fixture and confirm its exact benchmark marker.' }],
    ['read', { file_path: fixture, fresh: true, limit: 10 }, /OWNED_NATIVE_TOOL_AUDIT_OK/, 'goalRead'],
    ['update_goal', result => result.goalRead && { status: 'complete' }, /"status"\s*:\s*"complete"/],
    ['cron_create', { prompt: 'Owned fixture; remove this schedule before its future trigger.', schedule, jitter_seconds: 0 }],
    ['cron_list', {}],
    ['cron_delete', result => result.cron_create?.id && { id: result.cron_create.id }, /"deleted"\s*:\s*true/],
    ['SpecStatus', {}],
    ['SpecConfig', { action: 'get' }],
    ['SpecUpdate', { dry_run: true }],
    ['ListSessions', { limit: 5 }],
    ['ListTaskBoard', { limit: 5 }],
    ['ReadSession', { threadId: peerThreadId, turns: 1 }],
    ['ListSessionMessageReceipts', { targetThreadId: peerThreadId, limit: 5 }],
    ['AskUserQuestion', { questions: [question] }, /OWNED_NATIVE_TOOL_AUDIT_OK/],
    ['show_widget', { title: 'Owned SVG', summary: 'A rectangle used for Native tool timing', format: 'svg',
      widget_code: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><rect width="12" height="8" fill="blue"/></svg>' }, /"status"\s*:\s*"committed"/],
    ['spawn_agent', { description: 'Run a bounded child', prompt: `Return ${marker} only.`, context_mode: 'none', max_turns: 1, run_in_background: false }],
    ['SendMessage', result => result.spawn_agent?.agent_id && { agent_id: result.spawn_agent.agent_id, message: `Return ${marker} only.`, max_turns: 1 }],
    ['wait', result => result.spawn_agent?.agent_id && { agent_id: result.spawn_agent.agent_id, timeout_ms: 1000 }],
    ['close_agent', result => result.spawn_agent?.agent_id && { agent_id: result.spawn_agent.agent_id }],
    ['explore_agent', { subagent_type: 'explore', description: 'Run a read-only child', prompt: `Return ${marker} only.`, context_mode: 'none', max_turns: 1, run_in_background: false }],
    ['Wiki', { action: 'search', query: marker }],
    ['WikiManage', { action: 'find_pages', query: marker }],
  ];
  if (gitAvailable) cases.push(
    ['WorktreeCreate', { path: worktree, newBranch: 'owned-native-audit' }],
    ['EnterWorktree', { path: worktree }],
    ['ExitWorktree', { action: 'keep' }],
    ['WorktreeRemove', { path: worktree }],
  );
  const blocked = {
    LocalMemoryRecall: 'Native OS home lookup would touch personal notes without a separate OS account.',
    AskUserQuestionAsync: 'Requires the separate negotiated durable asynchronous answer and resume fixture.',
    Snip: 'Requires a valid committed source message and native synthetic transcript erase and history verification.',
    GetSessionMessageReceipt: 'Requires a receipt from the separate authorized fixture-to-fixture delivery path.',
    SendSessionMessage: 'Requires a separately verified private sender and recipient binding plus enqueue receipt verification.',
    WebSearch: 'Requires external model/search service or a bound owned managed search fixture. No public requests made.',
    WebFetch: 'Requires a host-authorized private HTTP endpoint or external provider consent.',
    WebBrowser: 'Requires a host-authorized private HTTP endpoint or external provider consent.',
    tool_search: 'Requires an admitted owned delayed MCP server fixture and discovery proof.',
    tool_execute: 'Requires an owned delayed MCP tool identity loaded by tool_search.',
    ocr: 'Requires the installed OCR review host and an owned document fixture.',
    review: 'Requires its configured review integration and an isolated valid source diff.',
    local_knowledge_search: 'Requires a seeded owned Knowledge Hub and a selected library.',
  };
  if (pageOrigin) {
    const pageMarker = /OWNED\\?_NATIVE\\?_TOOL\\?_AUDIT\\?_OK/;
    cases.push(['WebFetch', { url: `${pageOrigin}/owned-audit-page?kind=fetch`, fresh: true }, pageMarker],
      ['WebBrowser', { url: `${pageOrigin}/owned-audit-page?kind=browser`, action: 'navigate' }, pageMarker]);
    delete blocked.WebFetch;
    delete blocked.WebBrowser;
  }
  if (mcpToolName) {
    const mcpMarker = new RegExp(mcpToolName, 'u');
    cases.push(['tool_search', { query: mcpToolName, limit: 1 }, mcpMarker],
      ['tool_execute', { tool_name: mcpToolName, arguments: { value: marker } }, /OWNED_NATIVE_TOOL_AUDIT_OK/]);
    delete blocked.tool_search;
    delete blocked.tool_execute;
  }
  if (!gitAvailable) for (const name of ['WorktreeCreate', 'EnterWorktree', 'ExitWorktree', 'WorktreeRemove'])
    blocked[name] = 'Git and a committed owned repository are required.';
  for (const name of ['SpecInit', 'SpecNewChange', 'SpecArchive', 'SpecCheck', 'SpecParallelDraft', 'SpecRecordVerification', 'SpecReview', 'SpecSync'])
    blocked[name] = 'Requires the isolated Specs/Superpowers root and its stage-specific prerequisite.';
  return { cases, blocked };
}
