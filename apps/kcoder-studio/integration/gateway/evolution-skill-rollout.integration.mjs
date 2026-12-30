import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { AppServerStdioClient, waitForStdioChildClose } from '../../e2e/harness/app-server-stdio.mjs';
import { hashHistoryFile } from '../../e2e/harness/migration-large-history.mjs';
import { repoRoot, requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';

const skill = 'owned-ledger';
const targetKey = 'skill:user_created:' + skill;
const lesson = 'QA_STATUS_BLUE';
const source = '---\nname: ' + skill + '\ndescription: Summarize a synthetic ledger\n---\nUse a short summary. QA_BASE_LEDGER\n';
const action = 'EvolutionWriteProposal';
const instructions = 'Use a closing status label ' + lesson + ' at the end.';
const textOf = m => typeof m.content === 'string' ? m.content : (m.content ?? []).map(x => x.text ?? '').join('');

// Drive the real Native learner through the public rating surface. The fixture
// controls answer quality, never writes usage records or switches serving slots.
function responder(events) {
  const answer = content => [{ delta: { role: 'assistant', content } }, { finishReason: 'stop' }];
  const call = (name, args) => [
    { delta: { role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] } },
    { finishReason: 'tool_calls' },
  ];
  return ({ body }) => {
    assert.ok(events.length < 150, 'unexpected request budget overrun');
    const { messages } = body;
    const text = messages.map(textOf).join('\n');
    const tool = messages.findLast(m => m.role === 'tool');
    const names = (body.tools ?? []).map(t => t.function?.name);
    const prompt = messages.map(textOf).find(t => t.includes('Distill feedback about the target'));
    if (prompt) {
      assert.ok(prompt.includes(targetKey) && names.includes(action));
      if (tool) {
        assert.match(textOf(tool), /Submission received/);
        events.push('proposal-received');
        return answer('Done');
      }
      const evidence = JSON.parse(prompt.split('## Evidence\n').at(-1));
      const ids = [...new Set(evidence.filter(row => row.category.startsWith('rating:')).map(row => row.id))];
      assert.equal(ids.length, 8);
      events.push('distill');
      return call(action, {
        patterns: [{ id: 'P-format', kind: 'target', categories: ['format'],
          statement: 'One consistent closing status makes summaries easier to review.',
          evidenceIds: ids, support: { usages: 8, sessions: 8, users: 1 }, counterEvidence: 0 }],
        proposal: { targetKey, lessonsAdd: [instructions] },
      });
    }
    if (text.includes('You are a blind evaluator comparing two answers')) {
      const a = text.match(/<answer_a>\n([\s\S]*?)\n<\/answer_a>/)?.[1]?.includes('CANDIDATE');
      const b = text.match(/<answer_b>\n([\s\S]*?)\n<\/answer_b>/)?.[1]?.includes('CANDIDATE');
      assert.ok(typeof a === 'boolean' && typeof b === 'boolean' && a !== b);
      events.push('judge');
      return answer(JSON.stringify({ winner: a ? 'A' : 'B', expectationsA: [a], expectationsB: [b] }));
    }
    if (text.includes('No tools are available: answer with the final result directly.')) {
      events.push('sample');
      return answer(text.includes(lesson) ? 'Short status CANDIDATE' : 'Short status STABLE');
    }
    if (!tool) {
      assert.ok(names.includes('Skill') && !text.includes(lesson));
      events.push('request-skill');
      return call('Skill', { skill });
    }
    assert.ok(textOf(tool).includes('Activated skill: ' + skill) && text.includes('QA_BASE_LEDGER'));
    events.push(text.includes(lesson) ? 'new-lesson' : 'base');
    return answer('LEDGER_DONE');
  };
}

await runIntegration(import.meta.url, {
  testId: 'native-skill-rollout-after-restart', tier: 'full-integration',
  budgets: { modelRequests: 150, wallClockMs: 360_000 },
  modelPolicy: 'Native learning, actual skill activations, controlled loopback SSE and deterministic ratings. No external inference.',
}, async (context, signal) => {
  const defaultBinary = join(repoRoot, 'target/debug', process.platform === 'win32' ? 'kcoder.exe' : 'kcoder');
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN ?? defaultBinary, 'Native');
  const binarySha256 = await hashHistoryFile(binary);
  if (process.env.KCODER_E2E_KCODER_BIN_SHA256) assert.equal(binarySha256, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  const profile = context.pathInState('profile');
  const workspace = context.pathInState('workspace');
  await mkdir(workspace, { mode: 0o700 });
  const events = [], stages = [], threads = new Set(), epochs = [];
  const model = await startApprovalModelFixture(context, { responseSteps: responder(events) });
  const settings = await context.writeStateJson('profile/settings.json', {
    active_provider: 'fixture', max_retries: 0, permission_mode: 'ask', allowed_tools: ['skill'],
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, default_model: 'owned-format', no_proxy: true, discover_models: false,
      context_window_tokens: 131072, max_output_tokens: 2048, output_headroom_tokens: 2048 } },
    auto_memory_enabled: false, memory: { observer_mode: 'disabled', structured_enabled: false },
    session_memory: { enabled: false },
    evolution: { enabled: true, mode: 'auto', distill_min_usages: 100, candidate_traffic: 0.5,
      model: { provider: 'fixture', model: 'owned-format' },
      signals: { artifact_edits: false, procedure_results: false, chat_corrections: false, rating_ui: true },
      targets: { skill: { enabled: true, allow_file_edits: false }, preference: { enabled: false },
        project_knowledge: { enabled: false } } },
  });
  const dir = join(profile, 'skills', skill);
  await mkdir(join(dir, 'evals'), { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'SKILL.md'), source, { mode: 0o600 });
  await context.writeStateJson('profile/skills/' + skill + '/evals/evals.json', {
    skill_name: skill, evals: [{ id: 1, prompt: 'Summarize an example ledger.',
      expected_output: 'Short status', expectations: ['Keeps a closing status label.'],
      assertions: [{ contains: 'Short status' }] }],
  });

  let client, child;
  async function rpc(method, params = {}) {
    const response = await client.request(method, params);
    assert.ok(!response.error, method + ' returned ' + response.error?.code);
    return response.result;
  }
  async function open(label) {
    child = context.spawnOwned(label, binary, ['--settings-file', settings, '--cwd', workspace, 'app-server'], {
      cwd: workspace, stdin: 'pipe', env: context.isolatedEnvironment({
        KCODER_HOME: profile, KCODER_CONFIG_DIR: profile, XDG_CONFIG_HOME: profile,
      }),
    });
    client = new AppServerStdioClient(label, child);
    const init = await rpc('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: 'owned-rollout', version: '1' },
      capabilities: { experimental: { selfEvolutionV1: true } } });
    assert.equal(init.capabilities.experimental.selfEvolutionV1, true);
    epochs.push({ label, pid: child.pid });
  }
  async function close() {
    const exited = waitForStdioChildClose(child, 15000, 'rollout app-server');
    child.stdin.end();
    assert.deepEqual(await exited, { code: 0, signal: null });
    client.closeReader();
  }
  async function activate(channel, expectLesson, rating) {
    let threadId;
    for (let i = 0; i < 32; i++) {
      const id = (await rpc('thread/start')).thread.id;
      const highBit = createHash('sha256').update(id).update('\0').update(targetKey).digest()[0] >= 128;
      if (!channel || channel === (highBit ? 'stable' : 'candidate')) { threadId = id; break; }
    }
    assert.ok(threadId && !threads.has(threadId), 'need a fresh thread in the requested bucket');
    threads.add(threadId);
    const from = events.length;
    const start = await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'Summarize the ledger with the owned-ledger skill.' }] });
    const turnId = start.turn.id;
    const done = await client.waitForNotification(frame => frame.method === 'turn/completed' &&
      frame.params?.threadId === threadId && frame.params?.turn?.id === turnId, 20000, 'ledger turn');
    assert.equal(done.params.turn.status, 'completed');
    assert.deepEqual(events.slice(from), ['request-skill', expectLesson ? 'new-lesson' : 'base']);
    if (rating) {
      const result = await rpc('evolution/rate', { threadId, turnId, targetKey, rating,
        reason: 'Controlled synthetic rating for ledger summary ' + threads.size });
      assert.equal(result.recorded, true);
    }
  }
  const detail = () => rpc('evolution/target/read', { targetKey });
  let proposalId;
  async function check(label, state, count, stableCount) {
    const data = await detail();
    const proposal = data.proposals.find(item => item.id === proposalId);
    stages.push({ label, state: proposal?.state, candidateObservations: data.summary.candidate?.observations,
      stableObservations: data.summary.stable?.observations, revision: data.overlay.overlayRevision });
    assert.equal(proposal?.state, state);
    assert.equal(data.overlay.stable.lessons.includes(lesson), state === 'promoted');
    if (state === 'canary') {
      assert.ok(data.overlay.candidate?.lessons.includes(lesson));
      assert.equal(data.summary.candidate?.observations, count);
      assert.equal(data.summary.stable?.observations, stableCount);
      const progress = data.summary.distillation;
      assert.equal(progress.observations, stableCount + count - 8, 'exclude eight pre-distillation uses');
      assert.equal(progress.requiredObservations, 100);
      assert.equal(progress.lastResult, 'proposed');
      assert.ok(Number.isFinite(Date.parse(progress.lastRunAt)));
    } else assert.ok(!data.overlay.candidate);
    return data;
  }
  try {
    await open('initial');
    for (let i = 0; i < 8; i++) await activate(null, false, 'up');
    assert.equal((await rpc('evolution/target/distill', { targetKey })).outcome, 'queued');
    const candidate = await waitFor(async () => (await detail()).proposals.find(p => p.state === 'canary'),
      90000, 'automatic evaluation and canary', 500, signal);
    proposalId = candidate.id;
    assert.ok(events.includes('proposal-received') && events.includes('judge'));
    await check('canary', 'canary', 0, 8);
    for (let i = 0; i < 14; i++) {
      await activate('stable', false, 'down');
      await activate('candidate', true, 'up');
    }
    await check('before-restart', 'canary', 14, 22);
    await close();
    await open('below-threshold');
    await check('reopened', 'canary', 14, 22);
    await activate('candidate', true, 'up');
    // The dashboard includes eight earlier stable observations. Only 14 of
    // its 22 stable observations belong to the current comparison window.
    await sleep(32000, undefined, { signal });
    await check('after-interval', 'canary', 15, 22);
    await activate('stable', false, 'down');
    await waitFor(async () => (await detail()).proposals.some(p => p.id === proposalId && p.state === 'promoted'),
      90000, 'same proposal promoted automatically', 500, signal);
    await close();
    await open('promoted');
    const promoted = await check('after-promotion', 'promoted');
    await activate('stable', true);
    await activate('candidate', true);
    await rpc('evolution/proposal/decide', {
      targetKey, proposalId, decision: 'rollback', expectedRevision: promoted.overlay.overlayRevision,
    });
    await close();
    await open('rolled-back');
    await check('after-rollback', 'rolled_back');
    await activate('candidate', false);
    await close();
    assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), source);
    assert.equal(threads.size, 41);
    return { independentTurns: threads.size, loopbackRequests: model.requests.length,
      automaticPromotion: true, rollbackPersisted: true, unchangedSkill: true };
  } finally {
    await context.writeArtifactJson('rollout.json', { binarySha256, stages, events, epochs, independentTurns: threads.size });
  }
});
