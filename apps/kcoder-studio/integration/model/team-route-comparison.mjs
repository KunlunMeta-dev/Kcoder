// Paired live measurements under the same target, scope, assignment and
// foreground originals. Unknown billing and a fixed choice remain explicit.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { startGateway } from '../../e2e/harness/gateway.mjs';
import { login } from '../../e2e/harness/http.mjs';
import { modelTrustEnvironment } from '../../e2e/harness/real-model.mjs';
import {
  gatewayRpcUrl,
  initializeRpc,
  isTurnCompletion,
  openRpc,
  closeRpcAndWait,
} from '../../e2e/harness/rpc.mjs';
import { waitFor } from '../../e2e/harness/run-context.mjs';
import { inspectTeamRoutePair, readRouteEvidence } from '../../e2e/harness/team-route-evidence.mjs';

async function evidence(model) {
  const path = process.env.KCODER_E2E_TEAM_ROUTE_EVIDENCE;
  const fixed = {
    provider: model.provider,
    model: model.model,
    endpoint: model.providerConfig.endpoint,
    region: 'approved',
    privateInput: true,
  };
  if (!path) return { version: 1, currency: 'USD', allowedRegions: ['approved'], routes: [fixed] };
  const data = await readRouteEvidence(path);
  assert.ok(data.length <= 32768);
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw Error('Invalid route policy file');
  }
  assert.ok(value.version === 1 && Array.isArray(value.routes) && value.routes.length > 0);
  // A separate approval outside this test must cover any catalog alternatives.
  const catalog = new Set([model.model, ...Object.keys(model.providerConfig.models ?? {})]);
  const permitted = new Set([model.model, ...(process.env.KCODER_E2E_TEAM_ALLOWED_MODELS ?? '').split(',')]);
  for (const item of value.routes)
    assert.ok(
      item.provider === model.provider &&
        item.endpoint === fixed.endpoint &&
        item.privateInput === true &&
        catalog.has(item.model) &&
        permitted.has(item.model)
    );
  return value;
}

async function original(rpc, objective, id) {
  const threadId = (await rpc.request('thread/start', {})).thread.id;
  const { turn } = await rpc.request('turn/start', {
    threadId,
    clientMessageId: id,
    modelSelectionMode: 'follow_target_default',
    input: [
      {
        type: 'text',
        text:
          '请使用 CreateGoal 创建一个目标，objective 必须是 ' +
          objective +
          '。只调用这一个工具，不附加其他字段。目标创建后只回复已创建。',
      },
    ],
  });
  const done = (m) => isTurnCompletion(m, threadId, turn.id);
  const first = await rpc.waitFor(
    (m) =>
      done(m) ||
      (m.method === 'approval/request' && m.params?.threadId === threadId && m.params.turnId === turn.id),
    90000,
    'explicit synthetic goal approval'
  );
  assert.equal(first.method, 'approval/request');
  const p = first.params;
  assert.ok(
    p.threadId === threadId &&
      p.turnId === turn.id &&
      p.action.type === 'tool' &&
      p.action.name === 'create_goal' &&
      p.action.input.objective === objective
  );
  rpc.respond(first.id, { threadId, turnId: turn.id, approvalId: p.approvalId, decision: 'accept' });
  assert.equal((await rpc.waitFor(done, 90000, 'admission')).params.turn.status, 'completed');
  const work = await waitFor(
    async () => (await rpc.request('work/list', {})).items.find((w) => w.threadId === threadId),
    12000,
    'persistent foreground binding',
    180
  );
  return { threadId, workId: work.workId };
}

export async function compareTeamRoutes({ context, model, workspace, serversFile, configDir }) {
  const basis = await evidence(model);
  const marker = 'CHECK-' + randomBytes(6).toString('hex');
  const tests = [];
  let root, member, taskDigest;
  for (const strategy of ['fixed', 'quality']) {
    const label = 'route-' + strategy;
    const gateway = await startGateway(context, {
      label,
      workspace,
      serversFile,
      kcoderBin: model.kcoderBin,
      auth: true,
      env: {
        KCODER_CONFIG_DIR: configDir,
        KCODER_TEAM_PILOT: '1',
        KCODER_TEAM_EXECUTOR: 'native',
        KCODER_TEAM_ROUTE_POLICY: JSON.stringify({ ...basis, strategy }),
        KCODER_TRAINING_MODE: 'true',
        KCODER_MAX_TURNS: '3',
        KCODER_MAX_TOKENS: '1024',
        KCODER_MAX_RETRIES: '0',
        KCODER_MAX_DURATION_SECS: '90',
        ...Object.fromEntries(
          model.credentialEnv.filter((k) => process.env[k]).map((k) => [k, process.env[k]])
        ),
        ...(await modelTrustEnvironment()),
      },
    });
    const cookie = await login(gateway.baseUrl, gateway.authToken);
    context.registerSecret(cookie);
    const address = new URL(gatewayRpcUrl(gateway, 'local', 'cookie-auth'));
    address.searchParams.set('workspace', workspace);
    const rpc = await openRpc(address.href, { headers: { Origin: gateway.baseUrl, Cookie: cookie } });
    try {
      const caps = [
        'continuousWorkReadV1',
        'teamWorkReadV1',
        'teamWorkPlanV1',
        'teamWorkPolicyV1',
        'teamWorkExecutorV1',
        'teamWorkRunV1',
        'teamWorkReviewV1',
        'teamWorkCapacityV1',
        'turnModelSwitchV1',
        'modelSelectionModeV1',
      ];
      const init = await initializeRpc(rpc, label, Object.fromEntries(caps.map((key) => [key, true])));
      for (const key of caps) assert.equal(init.capabilities.experimental[key], true, key);
      if (!root) {
        root = await original(rpc, 'Verify synthetic release notes', 'root');
        member = await original(rpc, 'Inspect synthetic marker ' + marker, 'member');
      } else
        for (const item of [root, member]) await rpc.request('thread/resume', { threadId: item.threadId });
      const nodes = [
        {
          nodeId: 'single',
          sourceThreadId: member.threadId,
          workId: member.workId,
          title: 'Include the release marker ' + marker + ' unchanged in the report. Do not call tools.',
          dependsOn: [],
        },
      ];
      const title = 'Verify a release marker';
      const sample = createHash('sha256')
        .update(JSON.stringify([root, title, nodes]))
        .digest('hex');
      if (taskDigest === undefined) taskDigest = sample;
      assert.equal(sample, taskDigest);
      const saved = await rpc.request('team/plan/save', {
        ...root,
        requestId: 'save-' + strategy,
        nodes,
        title,
      });
      const ref = { ...root, graphId: saved.graph.graphId };
      const { executor } = await rpc.request('team/executor/read', ref);
      assert.equal(executor.status, 'configured');
      assert.equal(executor.models.length, 1);
      if (strategy === 'fixed' || !process.env.KCODER_E2E_TEAM_ROUTE_EVIDENCE)
        assert.equal(executor.models[0].model, model.model);
      const startedAt = Date.now();
      const start = performance.now();
      const requestId = 'start-' + strategy;
      const { operation } = await rpc.request('team/start', {
        ...ref,
        graphRevision: saved.graph.graphRevision,
        requestId,
        executorToken: executor.token,
      });
      const complete = await waitFor(
        async () => {
          const { graph } = await rpc.request('team/read', ref);
          return graph.state === 'running' ? null : graph;
        },
        125000,
        'team route results',
        280,
        context.abortSignal
      );
      const elapsedMs = Math.round(performance.now() - start);
      const receipt = (await rpc.request('team/operation/read', { ...root, method: 'team/start', requestId }))
        .operation;
      assert.deepEqual(receipt, operation);
      const { capacity } = await rpc.request('team/capacity/read', ref);
      const meter = capacity.meters.find((row) => row.attemptId === complete.attempts[0]?.attemptId);
      let correct = false;
      if (complete.state === 'waiting_review') {
        const { outputs } = await rpc.request('team/result/read', ref);
        correct = outputs.length === 1 && outputs[0].text.includes(marker);
      }
      const selected = basis.routes.find((candidate) => candidate.model === executor.models[0].model);
      tests.push({
        requested: strategy,
        startedAt,
        attemptId: complete.attempts[0]?.attemptId ?? null,
        model: executor.models[0].model,
        qualityReportId: selected?.quality?.reportId ?? null,
        actual: meter ? (meter.automatic ? 'automatic' : 'manual') : 'unknown',
        state: complete.state,
        attempts: complete.attempts.length,
        correct,
        elapsedMs,
        usage: meter?.usage ?? null,
        priceVersion: meter?.price?.version ?? null,
        currency: meter?.price?.currency ?? null,
        estimate: meter?.estimatedMicros ?? null,
        verifiedCharge: null,
      });
      await context.writeArtifactJson(label + '.json', tests.at(-1));
      if (!correct) break;
      assert.equal(complete.attempts.length, 1);
      assert.equal(meter.model, executor.models[0].model);
      if (!process.env.KCODER_E2E_TEAM_ROUTE_EVIDENCE) {
        assert.equal(meter.automatic, false);
        assert.equal(meter.price ?? null, null);
        assert.equal(meter.estimatedMicros ?? null, null);
      }
      const accepted = await rpc.request('team/review/record', {
        ...ref,
        graphRevision: complete.graphRevision,
        resultId: complete.resultId,
        requestId: 'inspect-' + strategy,
        action: 'approve',
      });
      assert.equal(accepted.graph.state, 'completed');
    } finally {
      await closeRpcAndWait(rpc, label);
      await context.stopOwned(label);
    }
  }
  assert.equal(tests.length, 2);
  assert.ok(tests.every((o) => o.correct));
  const report = { kind: 'kcoder-team-route-pair-v1', provider: model.provider, taskDigest, tests };
  const summary = inspectTeamRoutePair(Buffer.from(JSON.stringify(report)));
  await context.writeArtifactJson('route-pair.json', report);
  return {
    provider: model.provider,
    tests,
    switched: summary.changedModel,
    automatic: summary.automatic,
    sameInput: true,
  };
}
