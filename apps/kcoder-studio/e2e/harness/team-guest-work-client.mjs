// Shared real app-server workflow. The test environment supplies one authorized provider.
import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

export async function originalGuestWork({
  agent,
  program,
  hash,
  version,
  model,
  endpoint,
  summary,
  provider,
  access,
  objective,
  instruction,
  marker,
  match,
  cancelRequested,
}) {
  assert.equal((await readFile('/proc/sys/kernel/hostname', 'utf8')).trim(), 'kcoder-guest');
  const root = '/home/pilot/trial-' + agent;
  const profile = root + '/profile',
    workspace = root + '/workspace';
  for (const dir of [root, profile, workspace, root + '/tmp', root + '/home'])
    await mkdir(dir, { mode: 0o700 });
  const settings = {
    active_provider: provider,
    providers: {
      [provider]: {
        api_format: 'openai_chat_completions',
        endpoint,
        ...(access
          ? { authentication: { mode: 'api_key' }, credential_env: ['KCODER_GUEST_ALLOWANCE'] }
          : { authentication: { mode: 'none' } }),
        default_model: model,
        discover_models: false,
        context_window_tokens: 128000,
        max_output_tokens: 4096,
        output_headroom_tokens: 8192,
        no_proxy: true,
      },
    },
    history_enabled: true,
    credential_store: 'file',
    session_memory: { enabled: false },
    permission_mode: 'ask',
    auto_memory_enabled: false,
    auto_tool_memory_enabled: false,
    max_tokens: 1024,
    max_duration_secs: 90,
    tools: {
      profile: 'full',
      disabled: [
        'read',
        'write',
        'edit',
        'apply_patch',
        'bash',
        'powershell',
        'computer_use',
        'web_fetch',
        'web_search',
        'spawn_agent',
      ],
    },
    goal_max_auto_continuations: 0,
    continuous_work: { dispatch_enabled: false },
    max_retries: 0,
  };
  await writeFile(profile + '/settings.json', JSON.stringify(settings), { mode: 0o600 });
  await writeFile(profile + '/trusted-folders.json', JSON.stringify({ trusted: [workspace], never: [] }), {
    mode: 0o600,
  });
  await writeFile(workspace + '/private.txt', 'PRIVATE_FILE');
  const env = {
    HOME: root + '/home',
    TMPDIR: root + '/tmp',
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_PROXY: '127.0.0.1,localhost',
    KCODER_CONFIG_DIR: profile,
    KCODER_TEAM_PILOT: '1',
    KCODER_TEAM_PILOT_PARENT: String(process.pid),
    KCODER_TEAM_EXECUTOR: agent,
    KCODER_TEAM_EXECUTOR_MODEL: model,
    KCODER_TEAM_EXECUTOR_PROVIDER: provider,
    KCODER_TEAM_EXECUTOR_PROGRAM: program,
    KCODER_TEAM_EXECUTOR_SHA256: hash,
    KCODER_TEAM_EXECUTOR_VERSION: version,
    KCODER_TEAM_EXECUTOR_AUTHORIZED: '1',
    KCODER_TEAM_EXECUTOR_NETWORK_AUTHORIZED: '1',
    KCODER_TEAM_EXECUTOR_TIMEOUT_SECS: '75',
    KCODER_TEST_PRIVATE_MARKER: 'PRIVATE_ENV',
    KCODER_MAX_TURNS: '3',
    KCODER_MAX_RETRIES: '0',
    KCODER_MAX_TOKENS: '1024',
    KCODER_MAX_DURATION_SECS: '90',
    ...(access ? { KCODER_GUEST_ALLOWANCE: access, SSL_CERT_FILE: '/etc/ssl/certs/guest-ca.pem' } : {}),
  };
  const child = spawn(
    '/usr/bin/kcoder',
    ['--settings-file', profile + '/settings.json', '--cwd', workspace, 'app-server', '--training-mode'],
    { cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  const reasons = new Set();
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).toLowerCase();
    for (const code of [
      'authentication',
      'api key',
      'credential',
      'private',
      'available',
      'permission',
      'insecure',
      'endpoint',
      'plaintext',
      'missing',
      'access denied',
      'unknown',
      'invalid',
      'failed',
      'provider',
      'registered',
      'environment',
      'startup',
      'logger',
      'memory',
      'settings',
      'trusted',
      'storage',
      'permission_mode',
      'policy',
      'localhost',
      'proxy',
      'model',
      'tool',
      'certificate',
      'bootstrap',
      'required',
      'credential_env',
      'configuration',
      'workspace',
      'auth',
      'config',
      'no such file',
      'not found',
      'read-only',
      'conflict',
      'signal',
      'http',
      'https',
      'training',
      'bypass',
      'operation',
      'profile',
      'unsupported',
      'plugin',
      'authority',
      'disabled',
      'unsafe',
    ])
      if (text.includes(code)) reasons.add(code);
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let index = 0;
  async function wait(match) {
    for (let i = 0; i < 10000; i++) {
      const { done, value } = await lines.next();
      if (done) throw Error('child_closed');
      const reply = JSON.parse(value);
      if (match(reply)) return reply;
    }
    throw Error('event_limit');
  }
  async function ask(method, params = {}) {
    const id = ++index;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
    const reply = await wait((item) => item.id === id);
    if (reply.error) {
      summary.rpcError = reply.error.code;
      throw Error('rpc_refused');
    }
    return reply.result;
  }
  async function admit(name) {
    summary.stage = 'admit-' + name;
    const threadId = (await ask('thread/start')).thread.id;
    const turn = (
      await ask('turn/start', {
        threadId,
        clientMessageId: name,
        input: [{ type: 'text', text: instruction(name) }],
      })
    ).turn.id;
    let done = await wait(
      (item) =>
        item.method === 'approval/request' ||
        (item.method === 'turn/completed' && item.params.turn.id === turn)
    );
    if (done.method === 'approval/request') {
      const { threadId: owner, turnId, approvalId, action } = done.params;
      assert.equal(threadId, owner);
      assert.equal(turnId, turn);
      assert.deepEqual(action, { type: 'tool', name: 'create_goal', input: { objective: objective(name) } });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: done.id,
          result: { threadId, turnId, approvalId, decision: 'accept' },
        }) + '\n'
      );
      summary.approvedGoals = (summary.approvedGoals ?? 0) + 1;
      done = await wait(
        (item) =>
          item.method === 'approval/request' ||
          (item.method === 'turn/completed' && item.params.turn.id === turn)
      );
    }
    assert.equal(done.params.turn.status, 'completed');
    const work = (await ask('work/list')).items.find((row) => row.threadId === threadId);
    assert.ok(work);
    return { threadId, workId: work.workId };
  }
  const timed = setTimeout(() => child.kill('SIGTERM'), 180000);
  try {
    summary.stage = 'initialize';
    const names = [
      'continuousWorkReadV1',
      'teamWorkReadV1',
      'teamWorkPlanV1',
      'teamWorkReviewV1',
      'teamWorkRunV1',
      'teamWorkPolicyV1',
      'teamWorkExecutionV1',
      'teamWorkExecutorV1',
      agent === 'codex' ? 'teamExecutorCodexV1' : 'teamExecutorClaudeV1',
    ];
    const init = await ask('initialize', {
      protocolVersion: '2026-07-27',
      clientInfo: { name: 'guest-role-test', version: '1' },
      capabilities: { experimental: Object.fromEntries(names.map((n) => [n, true])) },
    });
    summary.enabled = names.every((key) => init.capabilities.experimental[key] === true);
    assert.ok(summary.enabled);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
    const parent = await admit('root'),
      leaf = await admit('leaf');
    summary.stage = 'save';
    const nodes = [
      {
        nodeId: 'single',
        ...(marker ? { title: 'Include this exact diagnostic marker in your brief report: ' + marker } : {}),
        sourceThreadId: leaf.threadId,
        workId: leaf.workId,
        dependsOn: [],
      },
    ];
    const graph = (await ask('team/plan/save', { ...parent, title: 'Trial', requestId: 'save', nodes }))
      .graph;
    const address = { ...parent, graphId: graph.graphId };
    summary.stage = 'preview';
    const view = (await ask('team/executor/read', address)).executor;
    summary.preview = view.status;
    assert.equal(view.program, agent);
    assert.equal(view.tools, false);
    assert.equal(view.sessionResume, false);
    assert.equal(view.models[0].provider, provider);
    assert.equal(view.models[0].model, model);
    summary.stage = 'execute';
    const start = {
      ...address,
      graphRevision: graph.graphRevision,
      executorToken: view.token,
      requestId: 'once',
    };
    const before = performance.now();
    const launched = await ask('team/start', start);
    let current = launched.graph;
    for (let n = 0; n < 170; n++) {
      if (
        !['reserved', 'starting', 'running'].includes(current.attempts.at(-1)?.state) &&
        current.state !== 'running'
      )
        break;
      await delay(500);
      current = (await ask('team/read', address)).graph;
      if (cancelRequested() && current.state === 'running' && !summary.cancelled) {
        await ask('team/control', {
          ...address,
          graphRevision: current.graphRevision,
          requestId: 'cancel',
          action: 'stop',
        });
        summary.cancelled = true;
      }
    }
    summary.elapsedMs = Math.round(performance.now() - before);
    summary.state = current.state;
    summary.attempts = current.attempts.length;
    summary.executed = current.attempts[0]?.execution?.adapter === agent;
    summary.uncertainty = current.attempts[0]?.uncertainty;
    summary.events = current.attempts[0]?.execution?.sequence;
    summary.usage = current.attempts[0]?.execution?.usage;
    summary.resultIssued = !!current.resultId;
    summary.replayed = (await ask('team/start', start)).operation.requestId === 'once';
    if (current.state === 'waiting_review') {
      const rows = (await ask('team/result/read', address)).outputs;
      summary.correct = rows.length === 1 && match(rows[0].text);
      summary.stage = 'complete';
    } else if (!current.resultId && ['needs_reconciliation', 'failed', 'stopped'].includes(current.state))
      summary.stage = 'withheld';
  } catch (e) {
    summary.failure = /^[a-z_]{1,40}$/.test(e?.message) ? e.message : 'unexpected';
  } finally {
    child.stdin.end();
    const [status] = await closed;
    clearTimeout(timed);
    summary.ownerExit = status;
    if (status !== 0) summary.exitCategories = [...reasons];
    summary.pending = (await readdir('/tmp')).filter((s) => s.startsWith('kcoder-agent-')).length;
  }
  return summary;
}
