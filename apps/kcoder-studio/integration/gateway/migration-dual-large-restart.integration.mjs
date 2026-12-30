import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, open, readlink, realpath, rename, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { AppServerStdioClient, waitForStdioChildClose } from '../../e2e/harness/app-server-stdio.mjs';
import { startApprovalModelFixture } from '../../e2e/harness/approval-model.mjs';
import { hashHistoryFile, linuxAvailableMemory, linuxReadCharacters } from '../../e2e/harness/migration-large-history.mjs';
import { repoRoot, requireExecutable, runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.env.KCODER_E2E_MIGRATION_LARGE_HISTORY, '1', 'Explicit large-history fixture consent is required');
assert.match(process.env.KCODER_E2E_KCODER_BIN_SHA256 ?? '', /^[a-f0-9]{64}$/);
const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'pinned Native app-server');
const sourceBytes = 256 * 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sharedTitle = 'Owned history that shares a UUID across source formats';

async function materializeSource(home, sessionId, kind, marker) {
  const codex = kind === 'codex';
  const path = codex ? resolve(home, `.codex/sessions/2026/10/18/rollout-2026-10-18T00-00-00-${sessionId}.jsonl`)
    : resolve(home, `.claude/projects/owned-project/${sessionId}.jsonl`);
  const payloadKey = 'OWNED_STREAM_PAYLOAD_REPLACEMENT';
  const attachment = Buffer.from(codex ? [12, 39, 57, 78, 90] : [11, 38, 56, 77, 89]);
  const encoded = attachment.toString('base64');
  const command = `printf injected > '${marker}'`;
  const response = value => ({ type: 'response_item', payload: value });
  const codexUser = text => response({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const claudeUser = (uuid, parentUuid, content) => ({ type: 'user', uuid, parentUuid, sessionId, message: { role: 'user', content } });
  const rows = codex ? [
    { timestamp: '2026-10-18T00:00:00Z', type: 'session_meta', payload: { id: sessionId, source: 'cli', cli_version: '0.64.0', cwd: '/owned/codex' } },
    codexUser(sharedTitle),
    response({ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${encoded}` }] }),
    response({ type: 'function_call', name: 'shell', call_id: 'old-tool', arguments: JSON.stringify({ command }) }),
    response({ type: 'function_call_output', call_id: 'old-tool', output: 'Historical tool receipt' }),
  ] : [
    claudeUser('title', null, sharedTitle),
    claudeUser('attachment', 'title', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: encoded } }]),
    { type: 'assistant', uuid: 'tool', parentUuid: 'attachment', sessionId,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'old-tool', name: 'Bash', input: { command } }] } },
    claudeUser('tool-output', 'tool', [{ type: 'tool_result', tool_use_id: 'old-tool', content: 'Historical tool receipt' }]),
  ];
  const sentinel = codex ? 'OWNED_CODEX_LARGE_BODY' : 'OWNED_CLAUDE_LARGE_BODY';
  const text = `${sentinel} ${payloadKey}`;
  const longRecord = JSON.stringify(codex ? codexUser(text) : claudeUser('long', 'tool-output', text));
  const offset = longRecord.indexOf(payloadKey);
  const begin = Buffer.from(rows.map(row => `${JSON.stringify(row)}\n`).join('') + longRecord.slice(0, offset));
  const end = Buffer.from(`${longRecord.slice(offset + payloadKey.length)}\n`);
  const chunk = Buffer.alloc(64 * 1024, codex ? 'x' : 'y');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(begin);
    for (let left = sourceBytes - begin.length - end.length; left > 0; left -= Math.min(left, chunk.length))
      await handle.writeFile(chunk.subarray(0, Math.min(left, chunk.length)));
    await handle.writeFile(end);
    await handle.sync();
  } finally {
    await handle.close();
  }
  assert.equal((await stat(path)).size, sourceBytes);
  return { kind, path, sentinel, attachment, hash: await hashHistoryFile(path) };
}

await runIntegration(import.meta.url, {
  testId: 'migration-dual-large-history-native-restart', tier: 'manual-live',
  modelPolicy: 'real Linux app-server, two cross-volume source formats, actual owned process interruption and attachment receipts; no model turns',
  budgets: { modelRequests: 0, wallClockMs: 300_000 },
}, async context => {
  const binarySha256 = await hashHistoryFile(binary);
  assert.equal(binarySha256, process.env.KCODER_E2E_KCODER_BIN_SHA256);
  const availableMemoryBytes = await linuxAvailableMemory();
  const srcDisk = await context.createOwnedScratchDirectory('dual-sources', { baseDirectory: '/tmp',
    requiredBytes: 1024n ** 3n, reserveBytes: 1024n ** 3n, requiredMemoryBytes: 2n * 1024n ** 3n, availableMemoryBytes });
  const dstDisk = await context.createOwnedScratchDirectory('dual-target', { baseDirectory: resolve(repoRoot, 'target'),
    requiredBytes: 4n * 1024n ** 3n, reserveBytes: 2n * 1024n ** 3n, requiredMemoryBytes: 2n * 1024n ** 3n, availableMemoryBytes });
  const devices = [(await stat(srcDisk.path)).dev, (await stat(dstDisk.path)).dev];
  assert.notEqual(devices[0], devices[1], 'the test needs two actual disk devices');
  for (const disk of [srcDisk, dstDisk]) assert.notEqual((await statfs(disk.path)).type, 0x1021994, 'the workload needs a disk filesystem');
  const home = resolve(srcDisk.path, 'home');
  const profile = resolve(dstDisk.path, 'config');
  const marker = resolve(dstDisk.path, 'source-tool-must-not-run');
  const sessionId = randomUUID();
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'dual-large-history' });
  const sources = await Promise.all(['claude-code', 'codex'].map(kind => materializeSource(home, sessionId, kind, marker)));
  const provider = await startApprovalModelFixture(context, { textOnly: true, textOnlyResponse: 'UNEXPECTED_MODEL_REQUEST' });
  await mkdir(profile, { mode: 0o700 });
  await writeFile(resolve(profile, 'settings.json'), JSON.stringify({
    active_provider: 'history-fixture', credential_store: 'file', hooks: {}, mcp_servers: [],
    providers: { 'history-fixture': {
      api_format: 'openai_chat_completions', authentication: { mode: 'none' }, endpoint: provider.baseUrl,
      default_model: 'history-fixture', context_window_tokens: 128_000, max_output_tokens: 1024,
      output_headroom_tokens: 8192, no_proxy: true, discover_models: false,
    } },
  }), { mode: 0o600 });
  const evidence = { sessionId, devices, binarySha256, sources: sources.map(source => ({ source: source.kind, bytes: sourceBytes, sha256: source.hash })), phase: 'start' };
  let worker;
  const openNative = async label => {
    const env = context.isolatedEnvironment({ HOME: home, USERPROFILE: home, CODEX_HOME: resolve(home, '.codex'),
      CLAUDE_CONFIG_DIR: resolve(home, '.claude'), KCODER_HOME: profile, KCODER_CONFIG_DIR: profile });
    const child = context.spawnOwned(label, binary, ['--cwd', workspace, 'app-server'], { cwd: workspace, env, stdin: 'pipe' });
    const client = new AppServerStdioClient(label, child, { defaultTimeoutMs: 45_000 });
    const invoke = async (method, params) => {
      const frame = await client.request(method, params);
      assert.ok(!frame.error, `${method}: ${frame.error?.message}`);
      return frame.result;
    };
    await invoke('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: label, version: '1' },
      capabilities: { experimental: { migrationHistoryAttachmentsV1: true, migrationHistoryWorkerStateV1: true, migrationHistorySourceTitleV1: true } } });
    assert.equal(await readlink(`/proc/${child.pid}/exe`), await realpath(binary));
    return { invoke, child };
  };
  const readJob = async source => worker.invoke('migration/history/read', { jobId: source.jobId });
  const discovery = async source => {
    const catalog = await worker.invoke('migration/history/discover', { source: source.kind });
    const selected = catalog.items.find(item => item.sourceSessionId === sessionId);
    assert.equal(catalog.items.length, 1, 'only this test’s sources are discoverable');
    assert.ok(selected?.sourceHandle);
    assert.equal(selected.title, sharedTitle);
    return { catalogId: catalog.catalogId, sourceHandle: selected.sourceHandle, requestId: source.jobId };
  };
  try {
    worker = await openNative('dual-history-original');
    evidence.originalPid = worker.child.pid;
    for (const source of sources) {
      source.jobId = randomUUID();
      const created = await worker.invoke('migration/history/create', await discovery(source));
      assert.equal(created.job.jobId, source.jobId);
      source.createSequence = created.job.sequence;
    }
    evidence.phase = 'concurrent-archive';
    const ioBefore = await linuxReadCharacters(worker.child.pid);
    await Promise.all(sources.map(source => worker.invoke('migration/history/run', { jobId: source.jobId, expectedSequence: source.createSequence })));
    const active = await waitFor(async () => {
      const observed = await Promise.all(sources.map(readJob));
      assert.ok(!observed.some(entry => entry.job.stage === 'normalized'), 'must terminate while both workers are active');
      const bytesRead = await linuxReadCharacters(worker.child.pid) - ioBefore;
      return observed.every(entry => entry.workerRunning && entry.workerState === 'running' &&
        entry.progress?.phase === 'capturing' && entry.progress.unit === 'bytes' &&
        entry.progress.processed >= 8 * 1024 * 1024 && entry.progress.processed < sourceBytes) && bytesRead >= 16 * 1024 * 1024
        ? { observed, bytesRead } : null;
    }, 45_000, 'both original owned migration workers are active', 20, context.abortSignal);
    evidence.interrupted = active.observed.map(observed => ({ jobId: observed.job.jobId,
      stage: observed.job.stage, sequence: observed.job.sequence, progress: observed.progress }));
    evidence.bytesReadBeforeKill = active.bytesRead;
    const killed = waitForStdioChildClose(worker.child, 10_000, 'owned migration SIGKILL');
    assert.equal(worker.child.kill('SIGKILL'), true);
    assert.equal((await killed).signal, 'SIGKILL');

    evidence.phase = 'restart-original-ids';
    worker = await openNative('dual-history-reopened');
    evidence.reopenedPid = worker.child.pid;
    assert.notEqual(evidence.originalPid, evidence.reopenedPid);
    evidence.coldJobs = [];
    for (const source of sources) {
      const cold = await readJob(source);
      assert.equal(cold.job.jobId, source.jobId);
      assert.equal(cold.workerRunning, false);
      assert.equal(cold.workerState, 'stopped');
      assert.notEqual(cold.job.stage, 'normalized');
      evidence.coldJobs.push({ jobId: source.jobId, stage: cold.job.stage, sequence: cold.job.sequence });
      const dedup = await worker.invoke('migration/history/create', await discovery(source));
      assert.equal(dedup.job.jobId, source.jobId);
      assert.equal(dedup.job.sequence, cold.job.sequence);
    }
    const listed = await worker.invoke('migration/history/jobs', {});
    assert.deepEqual(listed.jobs.map(value => value.job.jobId).sort(), sources.map(source => source.jobId).sort());
    await Promise.all(sources.map((source, index) => worker.invoke('migration/history/run', {
      jobId: source.jobId, expectedSequence: evidence.coldJobs[index].sequence,
    })));
    await waitFor(async () => {
      const observed = await Promise.all(sources.map(readJob));
      assert.ok(!observed.some(entry => entry.job.stage === 'failed'), 'a resumed job failed');
      return observed.every(entry => !entry.workerRunning && entry.job.stage === 'normalized');
    }, 140_000, 'both original jobs normalized after restart', 100, context.abortSignal);

    evidence.phase = 'read-archives-and-original-attachments';
    evidence.outputs = [];
    for (const source of sources) {
      assert.equal(await hashHistoryFile(source.path), source.hash);
      await rename(source.path, `${source.path}.held`);
      const page = await worker.invoke('migration/history/transcript', { jobId: source.jobId });
      assert.equal(page.source, source.kind);
      assert.equal(page.sourceSessionId, sessionId);
      assert.equal(page.normalizationComplete, true);
      assert.equal(page.totalRecords, source.kind === 'codex' ? 6 : 5);
      assert.equal(page.items.length, page.totalRecords);
      assert.equal(page.items.filter(row => row.blocks.some(block => block.kind === 'attachment')).length, 1);
      const attachmentRow = page.items.find(row => row.blocks.some(block => block.kind === 'attachment'));
      const largeRow = page.items.find(row => row.blocks.some(block => block.preview?.includes(source.sentinel)));
      assert.ok(attachmentRow && largeRow);
      const bodyBlock = largeRow.blocks.find(block => block.preview?.includes(source.sentinel));
      const text = await worker.invoke('migration/history/text', { jobId: source.jobId, record: largeRow.record, blockIndex: bodyBlock.index });
      assert.ok(text.text.includes(source.sentinel));
      assert.ok(Buffer.byteLength(text.text) <= 65_536 && text.nextCursor);
      const selection = { jobId: source.jobId, position: attachmentRow.record, blockIndex: attachmentRow.blocks.find(block => block.kind === 'attachment').index };
      await worker.invoke('migration/history/attachment/run', { selection });
      await waitFor(async () => {
        const read = await worker.invoke('migration/history/attachment/read', { selection });
        assert.ok(read.job?.stage !== 'failed', 'original archive attachment extraction failed');
        return !read.workerRunning && read.job?.stage === 'ready';
      }, 30_000, 'original embedded bytes available from the owned archive', 75, context.abortSignal);
      const original = await worker.invoke('migration/history/attachment/chunk', { selection, offset: 0 });
      const bytes = Buffer.from(original.dataBase64, 'base64');
      assert.deepEqual(bytes, source.attachment);
      assert.equal(original.dataSha256, sha(bytes));
      assert.equal(original.receipt.sha256, sha(bytes));
      assert.equal(original.nextOffset, null);
      evidence.outputs.push({ source: source.kind, jobId: source.jobId, records: page.totalRecords,
        payloadBodyBytes: Buffer.byteLength(text.text), attachmentBytes: bytes.length, attachmentSha256: sha(bytes), archivedReadWhileSourceUnavailable: true });
    }
    await assert.rejects(access(marker), { code: 'ENOENT' });
    assert.equal(provider.requests.length, 0);
    const finished = waitForStdioChildClose(worker.child, 10_000, 'reopened owned migration process');
    worker.child.stdin.end();
    assert.deepEqual(await finished, { code: 0, signal: null });
    evidence.phase = 'complete';
    return evidence;
  } finally {
    await context.writeArtifactJson('migration-dual-large-restart.json', { ...evidence, modelRequests: provider.requests.length });
  }
});
