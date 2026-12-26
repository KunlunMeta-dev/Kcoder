import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { modelEventFromDataLine } from '../../e2e/harness/live-model-observer.mjs';
import { realModelPreflight, prepareIsolatedRealModelConfig } from '../../e2e/harness/real-model.mjs';
import { gatewayRpcUrl, initializeRpc, openRpc } from '../../e2e/harness/rpc.mjs';
import { runIntegration, waitFor } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { privateWikiReviewCheckpoint, readWikiProviderBody, wikiOriginalInput, wikiWireStage } from './wiki-cost-budget.mjs';

const outputFields = ['max_tokens', 'max_output_tokens', 'max_completion_tokens'];

// Real Provider calls only. This relay observes public quota fields and stage
// boundaries in memory; it never persists request bodies or authorization.
await runIntegration(import.meta.url, {
  testId: 'real-model-wiki-stage-cache-citations-and-finite-wire-budget', tier: 'nightly-credentialed',
  modelPolicy: 'approved real provider; one owned source through the file contract, at most 20 calls, 128 KiB per request and explicit deadlines. Isolated relay can opt in to omitting output fields. Provider retries disabled.',
  retainSuccessLogs: true,
}, async context => {
  const model = await realModelPreflight(process.env.KCODER_E2E_MODEL_PROFILE || 'kunlunmeta');
  const omitOutputFields = process.env.KCODER_E2E_WIKI_OMIT_OUTPUT_FIELDS === '1';
  const wireOutputMode = omitOutputFields ? 'omitted' : 'configured';
  const completionAllowance = model.providerConfig.models?.[model.model]?.max_output_tokens
    ?? model.providerConfig.max_output_tokens;
  assert.ok(Number.isInteger(completionAllowance) && completionAllowance > 0, 'read the configured output allowance');
  const isolated = await prepareIsolatedRealModelConfig(context, model);
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'real-wiki' });
  const sourcePath = 'wiki-stage-fixture.md';
  const source = [
    '# 星桥沙箱发布记录',
    '星桥是一套虚构的收据归档服务。试运行只对验证组开放，发布号为 R17。值班人员在周二上午十点完成发布并回读账本中的完成回执。验证组保留回执编号与发布号的对应关系。',
    '## 失败恢复',
    '归档工作分为收集、索引和核对三个阶段。索引中断后，值班人员先读取最后一次确认的水位，再使用原任务编号续跑。已确认的条目继续保留。所有来源文档由验证组在隔离目录生成。',
    '## 验收',
    '检查报告需要列出最后确认的水位、保留条目的数量和抽查记录。每条结论都关联原始记录中的可核对片段。验收结束后，使用原任务编号关闭试运行并归档回执。',
  ].join('\n\n');
  assert.ok(Buffer.byteLength(source) > 400 && Buffer.byteLength(source) < 6000);
  const requestTimeoutSeconds = Number(process.env.KCODER_E2E_MODEL_TIMEOUT_SECS ?? 120);
  assert.ok(Number.isSafeInteger(requestTimeoutSeconds) && requestTimeoutSeconds > 0);
  const started = Date.now(), wallLimitMs = requestTimeoutSeconds * 3_500, callLimit = 20, requestLimit = 128 * 1024;
  const perCallTimeoutMs = requestTimeoutSeconds * 1_000;
  const upstream = new URL(model.providerConfig.endpoint);
  let calls = 0, heldGeneration = false, releaseGeneration = false;
  const stages = [], quotas = [], relayFailures = [], aborts = new Set(), handlers = new Set();
  let lastJob = null, receivedRequests = 0;
  const quotaEvidencePath = context.pathInArtifacts('real-model-quota-facts.json');
  context.addCleanup('retain safe real-model quota facts', () => writeFile(quotaEvidencePath, JSON.stringify({
    upstreamCalls: calls, receivedRequests, stages, quotas, relayFailures, wireOutputMode, requestTimeoutSeconds, wallLimitMs,
    jobStatus: lastJob?.status, jobErrorCode: lastJob?.errorCode, progress: lastJob?.progress,
    validation: safeWikiValidation(lastJob?.errorDetail),
  }), { mode: 0o600 }));
  const relay = createServer((request, response) => {
    if (request.method === 'HEAD') { response.writeHead(200); response.end(); return; }
    if (request.method !== 'POST') { response.writeHead(405); response.end(); return; }
    const controller = new AbortController();
    aborts.add(controller);
    response.once('close', () => controller.abort());
    let deadline;
    const handler = (async () => {
      receivedRequests++;
      let bytes = 0; const chunks = [];
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > requestLimit) {
          relayFailures.push({ type: 'test_request_budget_exhausted', bytes });
          throw Error('Finite real-model request byte budget exceeded');
        }
        chunks.push(chunk);
      }
      const nativeBody = Buffer.concat(chunks);
      const body = JSON.parse(nativeBody.toString('utf8'));
      const requested = body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens;
      assert.ok(Number.isInteger(requested) && requested > 0 && requested <= completionAllowance, 'Native output allowance');
      const messages = body.messages ?? body.input ?? [];
      const user = messages.findLast(item => item.role === 'user');
      const text = typeof user?.content === 'string' ? user.content : user?.content?.map(item => item.text || '').join('');
      const tools = (body.tools ?? []).map(tool => tool.name ?? tool.function?.name);
      const stage = wikiStage(text, tools);
      if (stage === 'generation' && !releaseGeneration) {
        heldGeneration = true;
        await new Promise(done => controller.signal.addEventListener('abort', done, { once: true }));
        return;
      }
      if (calls >= callLimit || Date.now() - started >= wallLimitMs) {
        relayFailures.push({ type: 'test_budget_exhausted', stage });
        throw Error('Finite real-model call/wall budget exceeded');
      }
      calls++;
      const target = new URL(upstream);
      const base = upstream.pathname.replace(/\/$/, '');
      const suffix = model.providerConfig.api_format === 'anthropic_messages' ? '/v1/messages'
        : model.providerConfig.api_format === 'openai_responses' ? '/responses' : '/chat/completions';
      target.pathname = base.endsWith(suffix) ? base : base + suffix;
      const headers = { ...request.headers }; delete headers.host; delete headers.connection; delete headers['content-length'];
      const historyBlocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
      if (omitOutputFields) {
        // Only the owned fixture relay changes the outgoing request. Native
        // keeps its regular admission and records the Provider's actual usage.
        for (const field of outputFields) delete body[field];
      }
      const wireBody = omitOutputFields ? JSON.stringify(body) : nativeBody;
      const sentOutputFields = outputFields.filter(field => Object.hasOwn(body, field));
      const quota = { stage, maxOutputTokens: requested, sentOutputFields, requestBytes: bytes,
        thinkingMode: body.thinking?.type ?? 'omitted', toolNames: tools, calledTools: [], textBytes: 0, reasoningBytes: 0,
        replayedReasoningBytes: historyBlocks.reduce((total, block) => total
          + (block.type === 'thinking' ? Buffer.byteLength(block.thinking ?? '') : 0), 0) };
      stages.push(stage); quotas.push(quota);
      const remainingMs = Math.max(1, wallLimitMs - (Date.now() - started));
      deadline = setTimeout(() => {
        quota.deadlineReached = true;
        controller.abort(new DOMException('Real Wiki request deadline exceeded', 'TimeoutError'));
        response.destroy();
      }, Math.min(perCallTimeoutMs, remainingMs));
      const result = await fetch(target, { method: request.method, headers, body: wireBody, redirect: 'error',
        signal: controller.signal });
      quota.httpStatus = result.status;
      response.writeHead(result.status, { 'content-type': result.headers.get('content-type') || 'text/event-stream' });
      const decoder = new StringDecoder('utf8');
      const requestStarted = Date.now();
      let pending = '', visibleText = '';
      const observe = line => {
        const event = modelEventFromDataLine(line);
        if (!event) return;
        const choice = event.choices?.[0];
        const textDelta = event.delta?.text ?? event.content_block?.text ?? choice?.delta?.content;
        const thinkingDelta = event.delta?.thinking ?? event.content_block?.thinking ?? choice?.delta?.reasoning_content;
        if (typeof textDelta === 'string') visibleText += textDelta;
        if (typeof thinkingDelta === 'string') quota.reasoningBytes += Buffer.byteLength(thinkingDelta);
        const calls = [
          event.content_block?.type === 'tool_use' ? event.content_block.name : undefined,
          event.item?.type === 'function_call' ? event.item.name : undefined,
          ...(choice?.delta?.tool_calls ?? []).map(call => call.function?.name),
        ];
        for (const name of calls) {
          if (name && quota.calledTools.length < 32) quota.calledTools.push(['read', 'edit', 'write'].includes(name) ? name : 'other');
        }
        const outputTokens = event.usage?.output_tokens ?? event.usage?.completion_tokens;
        if (Number.isInteger(outputTokens)) quota.reportedOutputTokens = outputTokens;
        const stop = event.delta?.stop_reason ?? choice?.finish_reason;
        if (stop) quota.stopReason = stop;
        if (event.type === 'message_stop' || choice?.finish_reason) observeJson(visibleText, quota);
      };
      try {
        await readWikiProviderBody(result.body, controller.signal, chunk => {
          pending += decoder.write(Buffer.from(chunk));
          const lines = pending.split('\n'); pending = lines.pop();
          lines.forEach(observe);
          if (!response.destroyed) response.write(chunk);
        });
        pending += decoder.end();
        if (pending) observe(pending);
        if (!response.destroyed) response.end();
      } finally {
        observeJson(visibleText, quota);
        quota.responseStreamMs = Date.now() - requestStarted;
      }
    })().catch(error => {
      relayFailures.push({ type: error.name, code: error.cause?.code });
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end('Real-model quota/transport failed');
    }).finally(() => {
      clearTimeout(deadline);
      aborts.delete(controller);
    });
    handlers.add(handler); void handler.finally(() => handlers.delete(handler));
  });
  await new Promise(done => relay.listen(0, '127.0.0.1', done));
  const port = relay.address().port;
  context.registerPort('bounded-real-model-relay', port);
  context.addCleanup('close bounded real-model relay', async () => {
    for (const controller of aborts) controller.abort();
    const closing = new Promise(done => relay.close(done)); relay.closeAllConnections();
    await Promise.allSettled([...handlers]); await closing;
  });
  const provider = { ...model.providerConfig, endpoint: `http://127.0.0.1:${port}${model.providerConfig.api_format === 'anthropic_messages' ? '' : '/v1'}`, no_proxy: true,
    request_timeout_secs: perCallTimeoutMs / 1000 };
  // The owned overlay sets test quotas and reuses the approved credential source.
  delete provider.extra_body;
  const settingsFile = await context.writeStateJson('real-model-config/bounded-wiki.json', {
    active_provider: model.provider, providers: { [model.provider]: provider }, max_retries: 0,
    tools: { disabled: ['*'] }, knowledge: { enabled: true,
      organization_model: `${model.provider}::${model.model}`, organization_reasoning_effort: 'none' },
  }, 0o400);
  await context.writeStateJson('real-model-config/settings.json', { knowledge: { enabled: true,
    organization_model: `${model.provider}::${model.model}`, organization_reasoning_effort: 'none' } });
  const serversFile = await context.writeStateJson('servers.json', [{ id: 'local', label: 'Bounded real Wiki', transport: 'local',
    command: model.kcoderBin, workspace, settingsFile }]);
  const gateway = await startGateway(context, { workspace, serversFile, kcoderBin: model.kcoderBin,
    env: { KCODER_CONFIG_DIR: isolated.configDir }, passEnv: model.credentialEnv });
  const rpc = await openRpc(gatewayRpcUrl(gateway, 'local', await waitForGatewayRpcToken(context, gateway)));
  context.addCleanup('close bounded real Wiki RPC', () => rpc.close());
  await initializeRpc(rpc, 'real-model-wiki-stage-budget');
  const library = await rpc.request('knowledge/create', { idempotencyKey: 'real-corpus-library', name: 'Real Wiki audit corpus', purpose: 'Use the source as evidence for one concise concept page and a short navigation overview. Avoid repetitive pages; preserve exact source citations.' });
  const imported = await rpc.request('knowledge/source/importText', { libraryId: library.id, idempotencyKey: 'real-document', title: sourcePath, text: source });
  const job = await rpc.request('knowledge/job/start', { libraryId: library.id, sourceId: imported.sourceId,
    revisionId: imported.revisionId, idempotencyKey: 'finite-real-organization', language: 'zh-CN' });
  const identity = { libraryId: library.id, jobId: job.id };
  await waitFor(async () => {
    lastJob = await rpc.request('knowledge/job/get', identity);
    if (['failed','paused','awaiting_review'].includes(lastJob.status)) throw Error(`Real analysis stopped: ${lastJob.status}/${lastJob.errorCode}`);
    return heldGeneration;
  }, Math.max(1000, wallLimitMs - (Date.now() - started)), 'real analysis completed before held generation', 200, context.abortSignal);
  assert.equal(stages.filter(stage=>stage==='analysis').length,1);
  assert.ok(stages.every(stage => ['analysis', 'analysis_retry', 'format_repair'].includes(stage)),
    'only analysis and bounded repairs precede held generation');
  await rpc.request('knowledge/job/pause', identity);
  assert.equal((await rpc.request('knowledge/job/get', identity)).status, 'paused');
  releaseGeneration = true;
  await rpc.request('knowledge/job/resume', identity);
  const finished = await waitFor(async () => {
    const current = await rpc.request('knowledge/job/get', identity);
    lastJob = current;
    if (current.status === 'failed') throw Error(`Real Wiki failed: ${current.errorCode}`);
    return ['completed', 'awaiting_review'].includes(current.status) ? current : null;
  }, Math.max(1000, wallLimitMs - (Date.now() - started)), 'bounded real Wiki terminal status', 200, context.abortSignal);
  assert.equal(stages.filter(stage => stage === 'analysis').length, 1, 'persisted analysis cache must prevent another real analysis request');
  const budget = await rpc.request('knowledge/job/budget', identity);
  assert.ok(budget.reservedCalls >= calls && calls <= callLimit);
  if (omitOutputFields) {
    assert.ok(quotas.every(quota => quota.sentOutputFields.length === 0));
  } else {
    assert.ok(budget.outputTokens <= calls * completionAllowance);
  }
  assert.ok(quotas.some(quota => quota.calledTools.includes('write') || quota.calledTools.includes('edit')),
    'real Provider must attempt a draft mutation');
  const pages = await rpc.request('knowledge/page/list', { libraryId: library.id });
  const reviewRequired = finished.status === 'awaiting_review';
  let reviewPageCount = 0;
  let drafts;
  if (reviewRequired) {
    assert.equal(finished.errorCode,'review_required');
    assert.equal(pages.items.length,0,'review must block automatic publication');
    const review = await rpc.request('knowledge/review/read',identity);
    context.registerSecret(review.token);
    assert.ok(review.notes.length > 0 && review.pages.length > 0);
    reviewPageCount = review.pages.length;
    const database = new DatabaseSync(resolve(isolated.configDir, 'knowledge/state.sqlite'), { readOnly: true });
    try { drafts = privateWikiReviewCheckpoint(database, library.id, job.id).proposal.pages; }
    finally { database.close(); }
    assert.equal(drafts.length, reviewPageCount);
    for (const draft of drafts) {
      assert.ok(review.pages.some(page => page.pageId === draft.pageId));
      const excerpt = await rpc.request('knowledge/review/page', { ...identity, token: review.token, pageId: draft.pageId, offset: 0 });
      assert.equal(excerpt.proposed, [...draft.markdown].slice(0, 16384).join(''));
    }
  } else {
    assert.ok(pages.items.length > 0, 'real model organization publishes grounded pages');
    drafts = await Promise.all(pages.items.map(async page =>
      (await rpc.request('knowledge/page/read', { libraryId: library.id, pageId: page.pageId })).draft));
  }
  let citations = 0;
  for (const draft of drafts) {
    for (const citation of draft.citations ?? []) {
      const resolved = await rpc.request('knowledge/citation/resolve', { libraryId: library.id, sourceId: citation.sourceId,
        revisionId: citation.revisionId, chunkId: citation.chunkId });
      assert.ok(resolved.chunk.text.includes(citation.quote), 'actual source revision must contain every retained quote');
      assert.ok(source.includes(citation.quote)); citations++;
    }
  }
  assert.ok(citations > 0);
  await context.writeArtifactJson('real-wiki-evidence.json', { profile: model.profile, model: model.model, apiFormat: model.providerConfig.api_format,
    sourcePath, sourceSha256: createHash('sha256').update(source).digest('hex'), sourceBytes: Buffer.byteLength(source),
    durationMs: Date.now() - started, upstreamCalls: calls, wireOutputMode,
    finiteBudget: { calls: callLimit, completionAllowance, unit: 'tokens', requestBytesPerCall: requestLimit, perCallTimeoutMs, wallMs: wallLimitMs },
    stages, quotas: quotas.map(({maxOutputTokens, ...facts})=>({...facts,completionAllowance:maxOutputTokens,unit:'tokens'})),
    usage: { reservedCalls:budget.reservedCalls,completedCalls:budget.completedCalls,usageReportedCalls:budget.usageReportedCalls,
      inputUnits:budget.inputTokens,outputUnits:budget.outputTokens,unit:'tokens' },
    pageCount: pages.items.length, reviewPageCount, reviewRequired, publicationPassed: !reviewRequired, resolvedCitations: citations,
    stageCacheReusedAfterPause: true, terminalStatus: finished.status,
    evidenceScope: 'one synthetic document, real Provider, source citation checks, and staged publication receipts' });
  return { passed: true, realProvider: true, stageCacheReused: true, wireOutputMode, reviewRequired, publicationPassed: !reviewRequired, resolvedCitations: citations };
});

function wikiStage(text, tools) {
  // The current file contract generates pages with an owned virtual tool registry.
  if (['read', 'edit', 'write'].every(name => tools.includes(name))) return 'generation';
  try {
    const value = JSON.parse(text);
    const input = wikiOriginalInput(value);
    if (/\/truncation-retry(?:-reasoning-only)?$/.test(input.pipeline?.nodeId ?? '')) return 'analysis_retry';
    return wikiWireStage(value);
  } catch {
    return 'format_repair';
  }
}

function observeJson(text, quota) {
  quota.textBytes = Buffer.byteLength(text);
  const support = quota.stage === 'source_support';
  if (!support && !['analysis', 'analysis_retry', 'format_repair'].includes(quota.stage)) return;
  try {
    const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    if (support) {
      quota.supportJsonParsed = true;
      quota.supportUnitCount = Array.isArray(parsed?.units) ? parsed.units.length : null;
      quota.supportCoverage = ['complete', 'incomplete', 'uncertain'].includes(parsed?.sourceCoverage)
        ? parsed.sourceCoverage : null;
      return;
    }
    quota.analysisJsonParsed = true;
    quota.analysisBounds = {
      summaryBytes: typeof parsed.summary === 'string' ? Buffer.byteLength(parsed.summary) : null,
      queryCount: Array.isArray(parsed.queries) ? parsed.queries.length : null,
      conflictCount: Array.isArray(parsed.conflicts) ? parsed.conflicts.length : null,
    };
  } catch {
    if (support) quota.supportJsonParsed = false;
    else quota.analysisJsonParsed = false;
  }
}

function safeWikiValidation(detail) {
  try {
    const value = JSON.parse(detail);
    if (/^[a-z_]{1,40}$/.test(value.stage) && /^wiki_[a-z_]{1,64}$/.test(value.errorType)
      && typeof value.field === 'string' && /^\/[a-zA-Z0-9_./-]{0,180}$/.test(value.field)) {
      return { stage: value.stage, errorType: value.errorType, field: value.field };
    }
  } catch { /* Untyped provider diagnostics are not retained here. */ }
  return null;
}
