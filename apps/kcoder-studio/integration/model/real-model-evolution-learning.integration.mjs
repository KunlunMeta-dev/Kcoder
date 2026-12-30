import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppServerStdioClient, waitForStdioChildClose } from '../../e2e/harness/app-server-stdio.mjs';
import { startLiveModelObserver, liveModelRequestPath } from '../../e2e/harness/live-model-observer.mjs';
import { trustNativeFixtureWorkspace } from '../../e2e/harness/native-fixture-settings.mjs';
import { prepareIsolatedRealModelConfig, realModelPreflight } from '../../e2e/harness/real-model.mjs';
import { runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

const readTool = process.env.KCODER_E2E_VARIANT_ID === 'tool-usage';
const skill = 'owned-daily-brief';
const targetKey = readTool ? 'tool_usage:builtin:read' : 'skill:user_created:' + skill;
const maxRequests = readTool ? 20 : 32;
const wallClockMs = readTool ? 240_000 : 660_000;
const feedback = readTool ? [
  '定位日志中的某几行时请优先限定读取范围，避免把无关部分都读进来。',
  '知道行号就用 offset 和 limit 按段读，只取目标附近的内容。',
  '长日志请根据给定行号设置起始行和读取行数，减少无关上下文。',
  '我希望后续检查日志先按区间读取，必要时再扩大窗口。',
  '指定行的诊断只需从该行前后取几行，不必整份读取。',
] : [
  '先列最严重的风险，再讲其他进展，方便我决定是否发布。',
  '以后请把发布风险写在开头，后面再说完成了哪些工作。',
  '汇报顺序需要调整，先说明风险，其他任务进展放在后面。',
  '我首先关心上线风险，请把它放在进度之前。',
  '这类摘要第一句应该告诉我有什么风险，再说其他进展。',
];

await runIntegration(import.meta.url, {
  testId: 'real-model-evolution-learning',
  tier: 'credentialed-integration',
  modelPolicy: 'real-model-required',
  budgets: { modelRequests: maxRequests, wallClockMs },
}, async (context, signal) => {
  const deadline = performance.now() + wallClockMs;
  const remaining = cap => {
    const left = Math.floor(deadline - performance.now());
    assert.ok(left > 0, 'learning acceptance deadline exceeded');
    return Math.min(left, cap);
  };
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'learning' });
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta', { cwd: workspace });
  const config = await prepareIsolatedRealModelConfig(context, model, { credentialSource: 'environment-only' });
  const selection = JSON.parse(await readFile(config.settingsFile, 'utf8'));
  const provider = selection.providers[model.provider];
  const credential = process.env.KCODER_E2E_MODEL_CREDENTIAL_ENV;
  assert.ok(model.credentialEnv.includes(credential) && process.env[credential]);
  assert.equal(provider.api_format, 'anthropic_messages');
  const limit = provider.models?.[model.model]?.max_output_tokens ?? provider.max_output_tokens;
  const observer = await startLiveModelObserver(context, provider.endpoint, maxRequests, {
    allowedPaths: [liveModelRequestPath(provider.endpoint, provider.api_format)],
    upstreamHeaders: { 'x-api-key': process.env[credential] },
    requestTimeoutMs: 90_000, observeTiming: true,
    beforeForward({ model: actual, bodyBytes, outputTokenLimit }) {
      assert.ok(performance.now() < deadline);
      assert.equal(actual, model.model);
      assert.ok(bodyBytes < 384 * 1024 && outputTokenLimit > 0 && outputTokenLimit <= limit);
    },
  });
  Object.assign(provider, { endpoint: observer.endpoint, credential_env: [credential], no_proxy: true, discover_models: false });
  const settings = await context.writeStateJson('real-model-config/settings.json', {
    ...selection, model: model.model, max_retries: 0, permission_mode: 'ask', allowed_tools: [readTool ? 'read' : 'skill'],
    tools: { disabled: [] }, auto_memory_enabled: false,
    memory: { observer_mode: 'disabled', structured_enabled: false }, session_memory: { enabled: false },
    evolution: {
      enabled: true, mode: 'propose', daily_review_enabled: !readTool, distill_min_usages: 5,
      model: { provider: model.provider, model: model.model },
      usage_limit: { monthly_max_tokens: 100_000 },
      signals: { artifact_edits: false, procedure_results: false, chat_corrections: false, rating_ui: true },
      targets: { tool_usage: { enabled: readTool } },
    },
  }, 0o400);
  const dir = join(config.configDir, 'skills', skill);
  if (!readTool) await mkdir(dir, { mode: 0o700, recursive: true });
  const file = readTool ? join(workspace, 'owned-system.log') : join(dir, 'SKILL.md');
  const source = readTool ? Array.from({ length: 120 }, (_, row) => 'entry-' + (row + 1) + ' status=ready').join('\n') :
    '---\nname: ' + skill + '\ndescription: Summarize a synthetic release in two sentences.\n---\n' +
    'Write two short Chinese sentences about the supplied release. Do not use any additional tools.\n';
  await writeFile(file, source, { mode: 0o600, flag: 'wx' });
  await trustNativeFixtureWorkspace(context, model.kcoderBin, workspace, config.configDir);
  let client, child;
  const evidence = { model: model.model, targetKey, progress: [], phase: 'start', sessions: 0 };
  const log = () => context.writeArtifactJson('learning-' + evidence.phase + '.json', evidence);
  const rpc = async (method, params = {}) => {
    const reply = await client.request(method, params, remaining(30_000));
    assert.ok(!reply.error, method + ' failed with code ' + reply.error?.code);
    return reply.result;
  };
  async function open(label) {
    child = context.spawnOwned(label, model.kcoderBin, ['--cwd', workspace, '--settings-file', settings, 'app-server'], {
      cwd: workspace, stdin: 'pipe', env: context.isolatedEnvironment({
        KCODER_CONFIG_DIR: config.configDir, [credential]: observer.forwardToken, KCODER_MAX_RETRIES: '0',
      }),
    });
    client = new AppServerStdioClient(label, child);
    const init = await rpc('initialize', { protocolVersion: '2026-07-27',
      clientInfo: { name: 'learning-acceptance', version: '1' }, capabilities: { experimental: { selfEvolutionV1: true } } });
    assert.equal(init.capabilities.experimental.selfEvolutionV1, true);
  }
  async function close() {
    const done = waitForStdioChildClose(child, remaining(20_000), 'learning app-server');
    child.stdin.end();
    assert.equal((await done).code, 0);
    client.closeReader();
  }
  async function ask(text) {
    const threadId = (await rpc('thread/start')).thread.id;
    const { turn } = await rpc('turn/start', { threadId, input: [{ type: 'text', text }] });
    const done = await client.waitForNotification(f => f.method === 'turn/completed' &&
      f.params?.threadId === threadId && f.params?.turn?.id === turn.id, remaining(100_000), evidence.phase);
    assert.equal(done.params.turn.status, 'completed', evidence.phase);
    evidence.sessions++;
    return { threadId, turnId: turn.id };
  }
  const detail = () => rpc('evolution/target/read', { targetKey });
  try {
    await open('learning-active');
    for (const [i, reason] of feedback.entries()) {
      evidence.phase = 'sample-' + (i + 1);
      const turn = await ask(readTool ?
        '只调用一次 Read 工具读取当前工作区的 owned-system.log 文件，告诉我第 ' + (52 + i) +
        ' 行的内容。不要使用其他工具，不要改动文件。' :
        '先且只调用一次 Skill，名称为 ' + skill + '，然后按技能写两句摘要。' +
        '本次演示发布已通过 ' + (12 + i) + ' 项测试，存在缓存未同步风险。不要读取文件或调用其他工具。');
      const result = await rpc('evolution/rate', { ...turn, targetKey, rating: 'down', reason });
      assert.equal(result.recorded, true, 'rating must match a real target use');
      const row = (await detail()).summary.distillation;
      evidence.progress.push(row.observations);
      assert.equal(row.requiredObservations, 5);
      if (i < 4) {
        assert.equal(row.observations, i + 1);
        assert.equal(row.lastRunAt, undefined);
      }
      await log();
    }
    evidence.phase = 'automatic-distillation';
    const learned = await waitFor(async () => {
      const current = await detail();
      return current.summary.distillation.lastResult && current;
    }, remaining(105_000), 'automatic learning pass', 500, signal);
    evidence.result = learned.summary.distillation.lastResult;
    evidence.remainingObservations = learned.summary.distillation.observations;
    evidence.patterns = learned.patterns.map(p => ({ support: p.support, scope: p.scope }));
    evidence.proposals = learned.proposals.map(p => ({
      state: p.state, aligned: readTool
        ? /offset|limit|行号|行数|范围|区间|range/i.test(p.diff)
        : /风险|risk/i.test(p.diff) && /进展|进度|完成|测试|progress|completed|test/i.test(p.diff) &&
          /先|开头|首|第一[句项条行段]|最前|first|before|lead/i.test(p.diff),
    }));
    assert.equal(evidence.remainingObservations, 0);
    if (readTool) {
      assert.equal(await readFile(file, 'utf8'), source);
      await close();
      evidence.phase = 'complete';
      assert.ok(evidence.proposals.some(p => p.state === 'draft' && p.aligned), 'no supported read-range proposal');
      return evidence;
    }
    evidence.phase = 'text-only';
    await log();
    const plain = await ask('以后给我写发布汇报，请先写风险再列进展。只需回答已知悉，不要调用工具。');
    await close();
    await open('learning-resumed');
    await rpc('thread/resume', { threadId: plain.threadId });
    assert.equal((await detail()).summary.distillation.lastRunAt, learned.summary.distillation.lastRunAt);
    const initial = (await rpc('evolution/status')).dailyReview;
    assert.equal(initial.reviewedSessions, 0);
    evidence.phase = 'idle';
    evidence.beforeIdleRequests = observer.observations.length;
    await log();
    const daily = await waitFor(async () => {
      const snapshot = (await rpc('evolution/status')).dailyReview;
      evidence.daily = snapshot;
      evidence.afterIdleRequests = observer.observations.length;
      if (snapshot.running) return null;
      return snapshot.reviewedSessions + snapshot.failedSessions === evidence.sessions && snapshot;
    }, Math.max(1, remaining(wallClockMs) - 20_000), 'daily review of every eligible session', 2500, signal);
    assert.equal(daily.reviewedSessions, evidence.sessions);
    assert.equal(daily.failedSessions, 0);
    assert.ok(evidence.afterIdleRequests >= evidence.beforeIdleRequests + evidence.sessions);
    assert.ok(observer.observations.slice(evidence.beforeIdleRequests)
      .every(row => row.exposedToolCount === 0 && row.status === 200), 'only tool-free daily requests may follow restart');
    assert.equal(await readFile(file, 'utf8'), source);
    await close();
    evidence.phase = 'complete';
    assert.ok(evidence.proposals.some(p => p.state === 'draft' && p.aligned), 'no supported risk-first proposal');
    return evidence;
  } finally {
    await observer.stop();
    await context.writeArtifactJson('learning.json', evidence);
    await context.writeArtifactJson('learning-requests.json', observer.observations.map(o => ({
      status: o.status, durationMs: o.elapsedMs, tokensIn: o.inputUsage, tokensOut: o.outputUsage,
      tools: o.exposedToolCount, stop: o.stopReason,
    })));
  }
});
