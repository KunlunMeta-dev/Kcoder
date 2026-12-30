import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AppServerStdioClient, waitForStdioChildClose } from '../../e2e/harness/app-server-stdio.mjs';
import { waitFor } from '../../e2e/harness/run-context.mjs';

// Exercise the same private Studio report path as an ordinary local project.
// The second task gets the random marker only through the first report.
export async function verifyTeamReport({ context, workspace, configDir, model, credentialEnv, settings, marker, selection }) {
  const settingsFile = await context.writeStateJson('real-model-config/settings.json', {
    ...settings, max_tokens: 8192, max_duration_secs: 300, max_retries: 0,
    history_enabled: true, permission_mode: 'ask', goal_max_auto_continuations: 0,
    continuous_work: { dispatch_enabled: false }, session_memory: { enabled: false },
    auto_memory_enabled: false, auto_tool_memory_enabled: false, tools: { profile: 'none' },
  }, 0o400);
  await context.writeStateJson('real-model-config/trusted-folders.json', { trusted: [workspace], never: [] }, 0o400);
  const open = async name => {
    const child = context.spawnOwned(name, model.kcoderBin,
      ['--cwd', workspace, '--settings-file', settingsFile, 'app-server', '--training-mode'], {
        cwd: workspace, stdin: 'pipe', env: context.isolatedEnvironment({
          ...credentialEnv, KCODER_CONFIG_DIR: configDir, KCODER_TEAM_PREPARE: '1',
          KCODER_TEAM_STUDIO_PARENT: String(process.pid), KCODER_TEAM_STUDIO_ROOT: configDir,
          KCODER_MAX_RETRIES: '0', KCODER_MAX_DURATION_SECS: '300',
        }),
      });
    const rpc = new AppServerStdioClient(name, child);
    context.addCleanup('close ' + name + ' reader', () => rpc.closeReader());
    const call = async (method, params) => {
      const reply = await rpc.request(method, params);
      assert.ok(!reply.error, method + ' failed ' + reply.error?.code);
      return reply.result;
    };
    const flags = ['continuousWorkReadV1', 'teamWorkReadV1', 'teamWorkCreateV1', 'teamWorkPlanV1',
      'teamWorkRunV1', 'teamWorkReviewV1', 'teamWorkPrepareV1', 'threadCreationReceiptsV1',
      'teamWorkDeferredMembersV1', 'threadRunSummaryV1', 'teamWorkExecutionV1'];
    const init = await call('initialize', { protocolVersion: '2026-07-27',
      clientInfo: { name: 'owned-report-limit', version: '1' },
      capabilities: { experimental: Object.fromEntries(flags.map(key => [key, true])) } });
    for (const key of ['teamWorkCreateV1','teamWorkDeferredMembersV1','teamWorkExecutionV1'])
      assert.equal(init.capabilities.experimental[key], true, key);
    return { call, close: async () => {
      const closing = waitForStdioChildClose(child, 12000, name);
      child.stdin.end();
      await closing;
    } };
  };
  const first = await open('owned-long-team-report');
  const { thread } = await first.call('thread/start', { clientRequestId: 'project-owned-test' });
  const root = await first.call('team/work/create', {
    threadId: thread.id, workId: 'team-project-owned-test', requestId: 'project-owned-test', title: '中文报告回读测试',
  });
  const prompts = [
    '写一篇供城市图书馆新员工使用的完整中文服务手册。分成20个编号小节，每节写约170个汉字，正文至少3200个汉字，讲清借还、无障碍服务、现场问答和应急处置。最后一行原样写验收代号 ' + marker,
    '只输出上游报告最后一行中的验收代号。不要添加任何解释。',
  ];
  const nodes = prompts.map((title, index) => ({
    nodeId: 'node-' + index, title, workId: 'slot-node-' + index, sourceThreadId: 'slot-node-' + index,
    scopeRef: 'prepare', dependsOn: index ? ['node-0'] : [],
  }));
  const { graph } = await first.call('team/plan/save', { ...root, requestId: 'save', title: '中文长报告', nodes });
  const ref = { ...root, graphId: graph.graphId };
  await first.call('team/start', { ...ref, requestId: 'start', graphRevision: graph.graphRevision });
  const result = await waitFor(async () => {
    const { graph: current } = await first.call('team/read', ref);
    return current.state === 'running' ? null : current;
  }, 620000, 'isolated long report', 400);
  const progress = { model: model.model, state: result.state, attempts: result.attempts.map(
    ({ state, nodeId, failureCode }) => ({ state, nodeId, failureCode })) };
  await context.writeArtifactJson('report-progress.json', progress);
  assert.equal(result.state, 'waiting_review');
  assert.equal(result.attempts.length, 2);
  const { outputs } = await first.call('team/result/read', ref);
  const texts = new Map(outputs.map(o => [o.nodeId, o.text]));
  const note = texts.get('node-0');
  const bytes = Buffer.byteLength(note);
  const measured = { ...progress, bytes, matches: note.includes(marker), dependency: texts.get('node-1').includes(marker),
    digest: createHash('sha256').update(note).digest('hex') };
  const approved = await first.call('team/review/record', { ...ref, requestId: 'accept', action:'approve',
    resultId: result.resultId, graphRevision: result.graphRevision });
  assert.equal(approved.graph.state, 'completed');
  await first.close();
  const next = await open('owned-long-team-reload');
  await next.call('thread/resume', { threadId: root.threadId });
  const reloaded = await next.call('team/result/read', ref);
  assert.deepEqual(reloaded.outputs, outputs);
  await next.close();
  await context.writeArtifactJson('report-readback.json', { ...measured, reopened: true });
  assert.ok(measured.matches && measured.dependency, 'missing marker in the report or handoff');
  assert.ok(bytes > 8192 && bytes <= 65536, 'the model did not exercise the requested byte range');
  return { ...selection, ...measured, reopened: true };
}
