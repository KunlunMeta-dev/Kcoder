import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppServerStdioClient, waitForStdioChildClose } from '../apps/kcoder-studio/e2e/harness/app-server-stdio.mjs';
import { deferredBuiltins, discoveredToolMatches } from '../apps/kcoder-studio/e2e/harness/deferred-tools.mjs';
import { modelToolName } from '../apps/kcoder-studio/e2e/harness/model-tool-names.mjs';
import { nativeAuditCases } from './kcoder-tool-audit-cases.mjs';

// Run exact Native tools with an owned app-server and a loopback model response.
const [binary, root, editTool = 'edit'] = process.argv.slice(2);
if (!binary || !root || !isAbsolute(binary) || !isAbsolute(root) || !['edit', 'apply_patch'].includes(editTool))
  throw Error('usage: node tools/kcoder-native-tool-audit.mjs <absolute-kcoder-binary> <owned-output-directory> [edit|apply_patch]');
const outputDirectory = await lstat(root);
if (!outputDirectory.isDirectory() || outputDirectory.isSymbolicLink())
  throw Error('owned output directory must be a regular directory');
const owned = join(root, 'run-' + randomUUID());
const workspace = join(owned, 'workspace');
const profile = join(owned, 'profile');
const catalog = {};
const failures = [];
const samples = [];
const state = {};
const marker = 'OWNED_NATIVE_TOOL_AUDIT_OK';
const mcpToolName = 'mcp__benchfixture__echo_marker';
const mcpCountPath = join(owned, 'mcp-dispatched.txt');
const mcpFixturePath = join(owned, 'mcp-fixture.mjs');
const pageReads = [];
let pageOrigin;
let privateWebApprovals = 0;
let blocked = {};
let followupRequests = 0;
let child;
let rpc;
let pending;
let commit;
let cleaned = false;
let created = false;
let stderrTail = '';
const server = createServer(async (request, response) => {
  const received = performance.now();
  try {
    if (request.method === 'GET' && ['/owned-audit-page?kind=fetch', '/owned-audit-page?kind=browser'].includes(request.url)) {
      pageReads.push(request.url.endsWith('fetch') ? 'fetch' : 'browser');
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html><head><title>Owned fixture</title></head><body><main><p>${marker}</p></main></body></html>`);
      return;
    }
    if (request.method !== 'POST' || request.url?.split('?')[0] !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let size = 0;
    const parts = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw Error('fixture request size');
      parts.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(parts));
    const ownsRequest = pending && (body.messages ?? []).some(row => row.role === 'user' && JSON.stringify(row.content).includes(pending.id));
    if (ownsRequest && !pending.seen) {
      pending.seen = true;
      const tools = (body.tools ?? []).filter(row => row.function?.name).map(row => row.function.name);
      catalog[pending.mode] ??= tools;
      pending.requestedToolExposed = pending.spec !== null && tools.includes(modelToolName(pending.spec.name));
      if (pending.requestedToolExposed) {
        pending.sent = performance.now();
      }
    } else if (pending?.sent !== undefined && !pending.result) {
      const recorded = (body.messages ?? []).find(row => row.role === 'tool' && row.tool_call_id === pending.id);
      if (recorded) {
        pending.result = typeof recorded.content === 'string' ? recorded.content : JSON.stringify(recorded.content);
        pending.returned = received;
      } else followupRequests++;
    }
    const envelope = { id: 'fixture-' + randomUUID(), object: 'chat.completion.chunk', created: 1, model: 'audit-fixture' };
    const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({ ...envelope, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = ownsRequest && pending.sent !== undefined && !pending.emitted;
    if (emit) pending.emitted = true;
    const delta = emit ? { role: 'assistant', tool_calls: [{ index: 0, id: pending.id, type: 'function',
      function: { name: modelToolName(pending.spec.name), arguments: JSON.stringify(pending.spec.input) } }] }
      : { role: 'assistant', content: marker };
    response.end(frame(delta, null) + frame({}, emit ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  } catch {
    if (!response.headersSent) response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Fixture request invalid' } }));
  }
});

try {
  await mkdir(owned, { mode: 0o700 });
  created = true;
  for (const name of ['workspace', 'profile', 'home', 'cache', 'temp', 'appdata', 'localappdata']) await mkdir(join(owned, name), { recursive: true });
  const manifest = JSON.parse(await readFile(join(dirname(dirname(binary)), 'kcoder-release-manifest.json'), 'utf8').catch(() => '{}'));
  commit = manifest.nativeBuild?.commit ?? 'unmanifested-candidate';
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  pageOrigin = 'http://127.0.0.1:' + server.address().port;
  await writeFile(mcpFixturePath, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [countPath, marker] = process.argv.slice(2);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const request = JSON.parse(line);
  if (request.id == null) continue;
  let result;
  if (request.method === 'initialize') result = {
    protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'benchmark-fixture', version: '1' },
  };
  if (request.method === 'tools/list') result = { tools: [{
    name: 'echo_marker', description: 'Echo the isolated benchmark marker.',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
  }] };
  if (request.method === 'tools/call' && request.params?.name === 'echo_marker' && request.params?.arguments?.value === marker) {
    appendFileSync(countPath, 'called\\n', { mode: 0o600 });
    result = { content: [{ type: 'text', text: marker }] };
  }
  const outcome = result === undefined ? { error: { code: -32601, message: 'Unexpected owned request' } } : { result };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...outcome }));
}
`);

  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS']) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, { KCODER_CONFIG_DIR: profile, KCODER_HOME: profile, KCODER_STUDIO_DATA_DIR: profile,
    KCODER_CACHE_DIR: join(owned, 'cache'), USERPROFILE: join(owned, 'home'), HOME: join(owned, 'home'),
    TEMP: join(owned, 'temp'), TMP: join(owned, 'temp'), APPDATA: join(owned, 'appdata'), LOCALAPPDATA: join(owned, 'localappdata'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(owned, 'private-git-config') });
  const git = args => spawnSync('git', args, { cwd: workspace, env, timeout: 8000, windowsHide: true, encoding: 'utf8' }).status === 0;
  await writeFile(join(workspace, 'fixture.txt'), marker + '\n');
  await writeFile(join(workspace, 'edit-fixture.txt'), 'BEFORE\n');
  await writeFile(join(workspace, '.gitignore'), '*\n!.gitignore\n!fixture.txt\n');
  const gitAvailable = git(['init', '-q']) && git(['add', '.gitignore']) &&
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Owned fixture root']);
  await mkdir(join(profile, 'skills', 'owned-benchmark'), { recursive: true });
  await writeFile(join(profile, 'skills', 'owned-benchmark', 'SKILL.md'),
    '---\nname: owned-benchmark\ndescription: Synthetic native benchmark fixture.\n---\nRead the owned fixture only.\n');
  const definitions = nativeAuditCases({ workspace, root: owned, peerThreadId: 'pending-fixture-thread', gitAvailable, pageOrigin, mcpToolName });
  blocked = definitions.blocked;
  const settings = {
    credential_store: 'file', permission_mode: 'bypass', max_retries: 0, active_provider: 'timing',
    model: 'audit-fixture', mcp_servers: [{
      name: 'benchfixture', transport: 'stdio', command: process.execPath, args: [mcpFixturePath, mcpCountPath, marker],
    }], auto_memory_enabled: false, auto_tool_memory_enabled: false,
    session_memory: { enabled: false }, memory: { observer_mode: 'disabled', structured_enabled: true, legacy_prompt_enabled: false },
    skills: { auto_curator_enabled: false }, tool_timeout_ms: 15000,
    tools: { profile: 'full', disabled: [], file_edit_tool: editTool },
    web: { fetch: { proxyMode: 'direct' } },
    knowledge: { enabled: true, retrieval_enabled: true, organization_enabled: true },
    providers: { timing: { api_format: 'openai_chat_completions', endpoint: 'http://127.0.0.1:' + server.address().port + '/v1',
      no_proxy: true, default_model: 'audit-fixture', authentication: { mode: 'none' }, discover_models: false,
      request_timeout_secs: 18, context_window_tokens: 128000, max_output_tokens: 2048, output_headroom_tokens: 4096 } },
  };
  await writeFile(join(profile, 'settings.json'), JSON.stringify(settings));
  child = spawn(binary, ['--tool-profile', 'full', '--cwd', workspace, 'app-server'], { cwd: workspace, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', bytes => { stderrTail = (stderrTail + bytes.toString('utf8')).slice(-800); });
  rpc = new AppServerStdioClient('owned-native-tool-matrix', child, { defaultTimeoutMs: 16000, notificationHistoryLimit: 128 });
  const call = async (method, fields) => {
    const reply = await rpc.request(method, fields);
    if (reply.error) throw Object.assign(Error(method + ' failed (' + reply.error.code + ')'), {
      code: reply.error.code, reason: reply.error.message,
    });
    return reply.result;
  };
  await call('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: 'owned-native-tool-matrix', version: '1' },
    capabilities: { experimental: { studioWorkModesV1: true, inlineWidgetsV1: true, turnReceiptsV1: true,
      clientQuestions: true, approvalToolCallIdentityV1: true } } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
  rpc.reader.on('line', line => {
    if (!pending?.spec) return;
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    const at = performance.now();
    const item = frame.params?.item;
    if (item?.id === pending.id && frame.method === 'item/started') pending.itemStarted = at;
    if (frame.params?.event?.id === pending.id && frame.params?.event?.type === 'tool_execution_started') pending.executing = at;
    if (item?.id === pending.id && frame.method === 'item/completed') {
      pending.itemCompleted = at;
      pending.itemStatus = item.status;
      pending.itemName = item.name;
    }
    if (frame.method === 'question/request' && pending.spec.name === 'AskUserQuestion' && frame.params?.threadId === pending.threadId) {
      const params = frame.params;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { questionId: params.questionId, threadId: params.threadId,
        turnId: params.turnId, answers: { 'question-1': { answers: [marker] } } } }) + '\n');
    }
    const target = pending.spec.name === 'tool_execute'
      ? { name: pending.spec.input.tool_name, input: pending.spec.input.arguments } : pending.spec;
    if (frame.method === 'approval/request' && ['WebFetch', 'WebBrowser'].includes(target.name)) {
      const params = frame.params;
      const allowed = params.threadId === pending.threadId && params.toolCallId === pending.id && params.action?.name === target.name
        && params.action?.input?.url === target.input.url && target.input.url.startsWith(pageOrigin + '/owned-audit-page?');
      if (allowed) privateWebApprovals++;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { decision: allowed ? 'accept' : 'decline' } }) + '\n');
    }
  });
  const mode = 'kcoder';
  const start = async () => (await call('thread/start', { cwd: workspace, clientRequestId: randomUUID(), studioWorkMode: mode })).thread.id;
  const threadId = await start();
  const workflowThreadId = await start();
  const goalThreadId = await start();
  const planThreadId = await start();
  const agentThreadId = await start();
  const gitThreadId = await start();
  const peerThreadId = await start();
  const run = async (currentThread, spec, message) => {
    pending = { mode, threadId: currentThread, spec, id: 'fixture_' + randomUUID().replaceAll('-', '') };
    const request = { threadId: currentThread, clientMessageId: randomUUID(),
      clientPresentation: { version: 1, studioWorkMode: mode, inlineWidgets: true },
      input: [{ type: 'text', text: `${message} Fixture request ${pending.id}.` }] };
    let started;
    for (const delay of [0, 50, 100, 200, 400, 800]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try { started = await call('turn/start', request); break; }
      catch (error) {
        if (error.code !== -32003 || error.reason !== 'Turn already running' || delay === 800) throw error;
      }
    }
    try {
      const end = await rpc.waitForNotification(frame => frame.method === 'turn/completed'
        && frame.params?.threadId === currentThread && frame.params?.turn?.id === started.turn.id, 22000, spec?.name ?? 'catalog');
      return end.params.turn.status;
    } catch {
      await call('turn/interrupt', { threadId: currentThread, turnId: started.turn.id }).catch(() => {});
      return 'timed_out';
    }
  };
  const seeded = await run(peerThreadId, null, 'Seed one synthetic owned peer session only.');
  if (seeded !== 'completed' || !catalog[mode]) throw Error('Native KCoder catalog discovery did not complete');
  const prime = await run(threadId, null, 'Prepare the isolated benchmark session.');
  if (prime !== 'completed') throw Error('Could not prepare the owned benchmark session');
  const { cases } = nativeAuditCases({ workspace, root: owned, peerThreadId, gitAvailable, pageOrigin, mcpToolName });
  const toolThreads = new Map([
    ['Workflow', workflowThreadId], ['WorkflowDraft', workflowThreadId],
    ...['EnterPlanMode', 'ExitPlanMode', 'VerifyPlanExecution'].map(name => [name, planThreadId]),
    ...['get_goal', 'create_goal', 'update_goal'].map(name => [name, goalThreadId]),
    ...['spawn_agent', 'explore_agent', 'SendMessage', 'wait', 'close_agent'].map(name => [name, agentThreadId]),
    ...['WorktreeCreate', 'EnterWorktree', 'ExitWorktree', 'WorktreeRemove'].map(name => [name, gitThreadId]),
  ]);
  const scopedReads = new Map([['goalRead', goalThreadId], ['planRead', planThreadId]]);
  for (const [name, inputSpec, expected, key = name] of cases) {
    if ((name === 'tool_search' || name === 'tool_execute') && catalog[mode].includes(mcpToolName)) {
      samples.push({ name, key, outcome: 'fixture_prerequisite', reason: 'Fixture MCP tool was directly attached.' });
      continue;
    }
    if (name === 'tool_execute' && !state.tool_search) {
      samples.push({ name, key, outcome: 'fixture_prerequisite', reason: 'No verified MCP discovery receipt.' });
      continue;
    }
    const modelName = modelToolName(name);
    const attached = catalog[mode].includes(modelName);
    const deferred = !attached && deferredBuiltins.includes(name) &&
      ['ToolSearch', 'ToolExecute'].every(route => catalog[mode].includes(route));
    if (!attached && !deferred) {
      samples.push({ name, key, outcome: 'not_exposed' });
      continue;
    }
    const input = typeof inputSpec === 'function' ? inputSpec(state) : inputSpec;
    if (!input) {
      samples.push({ name, key, outcome: 'fixture_prerequisite' });
      continue;
    }
    const message = name === 'create_goal' ? 'Please create a goal for this synthetic fixture audit only.'
      : name === 'cron_create' ? 'Please create the isolated temporary schedule two days from now. It will be removed without execution.'
        : 'Run the named tool once in this isolated fixture. Do not touch anything outside it. Tool: ' + modelName;
    let status;
    try {
      const currentThread = scopedReads.get(key) ?? toolThreads.get(name) ?? threadId;
      if (deferred) {
        const searchStatus = await run(currentThread, { name: 'tool_search', input: { query: modelName, limit: 1 } },
          'Find the exact tool for this isolated fixture: ' + modelName);
        const found = discoveredToolMatches(pending.result).some(item =>
          item.name === modelName && item.call_via === 'direct' && item.availability === 'discovered');
        if (!found || searchStatus !== 'completed' || pending.itemStatus !== 'completed' || pending.itemName !== 'tool_search') {
          samples.push({ name, key, outcome: 'discovery_failed', status: searchStatus });
          continue;
        }
      }
      status = await run(currentThread, { name, input }, message);
    } catch (error) {
      if (!error.code) throw error;
      samples.push({ name, key, outcome: 'admission_failed', code: error.code,
        reason: String(error.reason).replaceAll(owned, '<owned-fixture>').slice(0, 160) });
      continue;
    }
    const text = pending.result;
    if (pending.seen && !pending.requestedToolExposed) {
      samples.push({ name, key, outcome: 'not_exposed_in_turn', status });
      continue;
    }
    const matcher = name === 'tool_search'
      ? discoveredToolMatches(text).some(item => item.name === mcpToolName && item.call_via === 'ToolExecute' && item.availability === 'discovered')
      : !expected || expected.test(text ?? '');
    let structured;
    try { structured = JSON.parse(text); } catch {}
    const artifact = name !== 'apply_patch' || await readFile(join(workspace, 'patch-fixture.txt'), 'utf8').catch(() => '') === marker + '\n';
    const valid = status === 'completed' && pending.itemStatus === 'completed' && pending.itemName === name &&
      typeof text === 'string' && matcher && artifact &&
      !/^(?:Error:|Permission denied|Invalid (?:input|tool)|Unknown tool)/i.test(text) && !structured?.error && structured?.success !== false;
    if (valid) state[key] = structured ?? true;
    const elapsed = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? Math.round((a - b) * 100) / 100 : undefined;
    samples.push({ name, key, modelName, itemName: pending.itemName, route: deferred ? 'discovered_direct' : 'direct',
      outcome: valid ? 'completed' : (status === 'timed_out' ? 'timed_out' : 'failed'), status, itemStatus: pending.itemStatus,
      queue_ms: elapsed(pending.executing, pending.itemStarted), item_ms: elapsed(pending.itemCompleted, pending.itemStarted),
      continuation_ms: elapsed(pending.returned, pending.sent), preview: valid ? undefined : text?.replaceAll(owned, '<owned-fixture>').slice(0, 220) });
  }
  state.localMcpCalls = (await readFile(mcpCountPath, 'utf8').catch(() => '')).split('\n').filter(row => row === 'called').length;
} catch (error) {
  failures.push(error.message);
} finally {
  if (child) {
    try { child.stdin.end(); await waitForStdioChildClose(child, 8000, 'owned app-server'); }
    catch { child.kill('SIGKILL'); await waitForStdioChildClose(child, 5000, 'owned app-server forced exit'); }
    rpc?.closeReader();
  }
  if (server.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  if (created) await rm(owned, { recursive: true, force: true, maxRetries: 4 });
  cleaned = true;
}
console.log(JSON.stringify({ commit, editTool, catalog, blocked, samples, failures, cleaned, ownerLoopbackOnly: true, followupRequests,
  privateWebApprovals, pageReads, localMcpCalls: state.localMcpCalls,
  fixtureFailure: failures.length ? stderrTail.replaceAll(owned, '<owned-fixture>') : undefined }));
if (failures.length || !cleaned) process.exitCode = 1;
