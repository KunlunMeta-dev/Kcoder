// Exercise the real app-server scheduler with a bounded loopback Chat Completions fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerStdioClient, waitForStdioChildClose } from '../apps/kcoder-studio/e2e/harness/app-server-stdio.mjs';

const [binary, selection] = process.argv.slice(2);
const limits = { progress: 21, stall: 4, waiting: 6 };
if (!binary || !isAbsolute(binary) || (selection && !Object.hasOwn(limits, selection)))
  throw Error('usage: node tools/kcoder-goal-loopback.mjs <absolute-kcoder-binary> [progress|stall|waiting]');
const cases = selection ? [selection] : Object.keys(limits);
const expectedRequests = cases.reduce((total, name) => total + limits[name], 0);
const digest = createHash('sha256');
for await (const bytes of createReadStream(binary)) digest.update(bytes);
const report = { binarySha256: digest.digest('hex'), loopbackOnly: true, cases: [], cleaned: false };
const root = await mkdtemp(join(tmpdir(), 'kcoder-goal-'));
const workspace = join(root, 'workspace');
const profile = join(root, 'profile');
const model = 'goal-fixture';
const childMarker = 'WORKER_' + randomUUID();
const workerReady = Promise.withResolvers();
const workerReply = Promise.withResolvers();
const fixtureFailure = Promise.withResolvers();
const evidence = n => 'PROGRESS_EVIDENCE_' + String(n).padStart(2, '0');
const content = message => typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
let child, rpc, probe;
let requests = 0;
let released = false;

function tool(body, name, input) {
  assert(body.tools.some(spec => spec.function?.name === name), 'missing tool ' + name);
  const id = 'call_' + requests;
  probe.pending = id;
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] };
}

function parentStep(body) {
  const { messages } = body;
  const n = ++probe.calls;
  const users = messages.filter(row => row.role === 'user').map(content);
  const reminders = users.flatMap(text => text.match(/<goal_continuation>/g) ?? []);
  probe.reminders.push(reminders.length);
  assert(reminders.length <= 1, 'superseded goal reminders reached the provider');
  if (reminders.length) assert(users.some(text => text.includes('<goal_id>' + probe.goalId + '</goal_id>')), 'wrong reminder owner');
  let result;
  if (probe.pending) {
    const row = messages.find(message => message.role === 'tool' && message.tool_call_id === probe.pending);
    assert(row, 'missing result for ' + probe.pending);
    result = content(row);
    probe.pending = null;
  }
  if (probe.kind === 'stall') {
    assert.equal(reminders.length, n === 1 ? 0 : 1);
    assert(n <= 4, 'a fourth automatic turn ran without evidence');
    return { content: 'I am still considering the same question.' };
  }
  if (probe.kind === 'progress') {
    assert.equal(reminders.length, n <= 2 ? 0 : 1);
    if (n <= 20 && n % 2 === 1) {
      return tool(body, 'Read', { file_path: join(workspace, 'step-' + ((n + 1) / 2) + '.txt'), fresh: true });
    }
    if (n <= 20) {
      assert(result?.includes(evidence(n / 2)), 'read did not return evidence for step ' + n / 2);
      probe.reads++;
      if (n < 20) return { content: 'Recorded step ' + n / 2 + '.' };
      return tool(body, 'UpdateGoal', { status: 'complete' });
    }
    assert.equal(n, 21);
  } else {
    if (n === 1) return tool(body, 'Agent', {
      description: 'Collect background evidence', prompt: 'Return only ' + childMarker, context_mode: 'none', max_turns: 1, run_in_background: true,
    });
    if (n === 2) {
      probe.agent = JSON.parse(result).agent_id;
      assert(probe.agent, 'missing background identity');
      return { content: 'Waiting for the delegated result.' };
    }
    assert(released, 'parent ran while child was held');
    if (n === 3) {
      assert(users.some(text => text.includes(probe.agent)), 'missing child completion notification');
      return tool(body, 'TaskOutput', { task_id: probe.agent, block: false });
    }
    if (n === 4) {
      assert(result?.includes(childMarker), 'child output was not delivered to the parent');
      return tool(body, 'UpdateGoal', { status: 'complete' });
    }
    assert.equal(n, 5);
  }
  assert.equal(JSON.parse(result).success, true, 'completion verdict was rejected');
  return { content: 'Checked the evidence and completed the goal.' };
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    assert(++requests <= expectedRequests, 'fixture request limit');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      assert(bytes <= 4 * 1024 * 1024, 'oversized request');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, model);
    const users = body.messages.filter(message => message.role === 'user').map(content);
    let delta;
    if (users.some(text => text.includes(probe.marker))) {
      delta = parentStep(body);
    } else {
      assert(probe.kind === 'waiting' && users.some(text => text.includes(childMarker)), 'unexpected model request');
      assert.equal(++probe.workerCalls, 1);
      workerReady.resolve();
      await workerReply.promise;
      delta = { content: childMarker };
    }
    const base = { id: 'fixture-' + randomUUID(), object: 'chat.completion.chunk', created: 1, model };
    const frame = payload => 'data: ' + JSON.stringify({ ...base, ...payload }) + '\n\n';
    const usage = { prompt_tokens: 1000, completion_tokens: 3, total_tokens: 1003, prompt_tokens_details: { cached_tokens: 990 } };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(frame({ choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })
      + frame({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })
      + frame({ choices: [], usage }) + 'data: [DONE]\n\n');
  } catch (error) {
    res.writeHead(400).end();
    fixtureFailure.resolve(error);
  }
});

async function call(method, params) {
  const reply = await rpc.request(method, params);
  if (reply.error) throw Error(method + ' failed (' + reply.error.code + ')');
  return reply.result;
}

async function run(kind) {
  probe = { kind, calls: 0, reads: 0, workerCalls: 0, reminders: [], marker: 'PARENT_' + randomUUID() };
  const { thread } = await call('thread/start', { cwd: workspace, clientRequestId: randomUUID(), studioWorkMode: 'kcoder' });
  const threadId = thread.id;
  const objective = { progress: 'Read the ten numbered files in order.', stall: 'Investigate a recurring issue.', waiting: 'Collect a background agent result.' }[kind];
  const started = await call('thread/goal/set', { threadId, objective, tokenBudget: kind === 'progress' ? 400 : 20_000, requireNoGoal: true });
  probe.goalId = started.goal.goalId;
  const { turn } = await call('turn/start', {
    threadId, clientMessageId: randomUUID(), input: [{ type: 'text', text: objective + ' ' + probe.marker }],
    clientPresentation: { version: 1, studioWorkMode: 'kcoder', inlineWidgets: true },
  });
  const completed = new Set();
  const expectedTurns = { progress: 10, stall: 4, waiting: 2 }[kind];
  const get = async () => (await call('thread/goal/get', { threadId })).goal;
  for (let n = 1; n <= expectedTurns; n++) {
    const { params } = await rpc.waitForNotification(frame => frame.method === 'turn/completed'
      && frame.params?.threadId === threadId && !completed.has(frame.params.turn.id), 15_000, kind + ' turn ' + n);
    if (n === 1) assert.equal(params.turn.id, turn.id);
    completed.add(params.turn.id);
    assert.equal(params.turn.status, 'completed', kind + ' turn ' + n);
    if (n < expectedTurns) {
      const observed = await get();
      assert.equal(observed.status, 'active', kind + ' turn ' + n + ' stopped at ' + observed.tokensUsed + ' tokens');
      assert.equal(observed.turnCount, n);
      if (kind === 'progress') {
        assert.equal(observed.tokensUsed, 26 * n);
        assert.equal(observed.lastProgressKind, 'progress');
      }
    }
    if (kind === 'waiting' && n === 1) {
      await workerReady.promise;
      const waiting = await get();
      assert.equal(waiting.lastProgressKind, 'waiting');
      assert.equal(waiting.status, 'active');
      assert.equal(waiting.stallCount, 0);
      // Hold the actual subagent response for more than two scheduler cooldowns.
      await delay(1100);
      assert.equal(probe.calls, 2);
      assert.equal((await get()).continuationCount, 0);
      released = true;
      workerReply.resolve();
    }
  }
  const goal = await get();
  assert.equal(goal.goalId, probe.goalId);
  assert.equal(goal.turnCount, expectedTurns);
  assert.equal(goal.continuationCount, expectedTurns - 1);
  assert.equal(goal.autoContinuationLimit, null);
  assert.equal(goal.status, kind === 'stall' ? 'paused' : 'complete');
  if (kind === 'progress') {
    assert.equal(probe.reads, 10);
    assert.equal(goal.tokensUsed, 20 * 13);
  } else if (kind === 'stall') {
    assert.equal(goal.lastProgressKind, 'noProgress');
    assert.equal(goal.stallCount, 3);
    await delay(900);
    assert.equal(probe.calls, 4);
    assert.equal((await get()).status, 'paused');
  } else {
    assert.equal(goal.lastContinuationReason, 'background');
    assert.equal(probe.workerCalls, 1);
  }
  report.cases.push({ kind, status: goal.status, turns: goal.turnCount, continuations: goal.continuationCount,
    tokensUsed: goal.tokensUsed, stallCount: goal.stallCount, maxReminders: Math.max(...probe.reminders),
    verifiedReads: probe.reads, workerCalls: probe.workerCalls, lastContinuationReason: goal.lastContinuationReason });
}

async function main() {
  for (const name of ['workspace', 'profile', 'home', 'cache', 'temp']) await mkdir(join(root, name), { mode: 0o700 });
  for (let n = 1; n <= 10; n++) await writeFile(join(workspace, 'step-' + n + '.txt'), evidence(n) + '\n');
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await writeFile(join(profile, 'settings.json'), JSON.stringify({
    credential_store: 'file', permission_mode: 'bypass', max_retries: 0, active_provider: 'fixture', model,
    auto_memory_enabled: false, auto_tool_memory_enabled: false, session_memory: { enabled: false },
    memory: { observer_mode: 'disabled', structured_enabled: false, legacy_prompt_enabled: false },
    skills: { auto_curator_enabled: false }, tools: { profile: 'full', disabled: [] },
    providers: { fixture: { api_format: 'openai_chat_completions', endpoint: 'http://127.0.0.1:' + server.address().port + '/v1',
      no_proxy: true, default_model: model, authentication: { mode: 'none' }, discover_models: false,
      request_timeout_secs: 20, context_window_tokens: 128000, max_output_tokens: 2048, output_headroom_tokens: 4096 } },
  }), { mode: 0o600 });
  const env = { HOME: join(root, 'home'), KCODER_CONFIG_DIR: profile, KCODER_HOME: profile, KCODER_STUDIO_DATA_DIR: profile,
    XDG_CONFIG_HOME: profile, KCODER_CACHE_DIR: join(root, 'cache'), TMPDIR: join(root, 'temp'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, { USERPROFILE: env.HOME, APPDATA: profile, LOCALAPPDATA: profile, TEMP: env.TMPDIR, TMP: env.TMPDIR });
  child = spawn(binary, ['--tool-profile', 'full', '--cwd', workspace, 'app-server'],
    { cwd: workspace, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  rpc = new AppServerStdioClient('goal-loopback', child, { notificationHistoryLimit: 256 });
  await call('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: 'goal-loopback', version: '1' },
    capabilities: { experimental: { studioWorkModesV1: true, inlineWidgetsV1: true, turnReceiptsV1: true } } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
  for (const kind of cases) await run(kind);
  assert.equal(requests, expectedRequests);
}

const timeout = setTimeout(() => fixtureFailure.resolve(Error('whole-run time limit')), 70_000);
const interrupt = () => fixtureFailure.resolve(Error('fixture interrupted'));
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  await Promise.race([main(), fixtureFailure.promise.then(error => { throw error; })]);
} catch (error) {
  report.failure = { kind: probe?.kind, calls: probe?.calls, message: error.message.slice(0, 200) };
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  workerReply.resolve();
  if (child?.pid) {
    child.stdin.end();
    try {
      const exit = await waitForStdioChildClose(child, 8000, 'goal app-server');
      if (exit.code !== 0) { report.exit = exit; process.exitCode = 1; }
    } catch {
      child.kill('SIGKILL');
      await waitForStdioChildClose(child, 5000, 'goal app-server forced exit');
      report.forcedExit = true;
      process.exitCode = 1;
    }
    rpc.closeReader();
  }
  if (server.listening) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
  report.cleaned = true;
  report.requests = requests;
  console.log(JSON.stringify(report));
}
