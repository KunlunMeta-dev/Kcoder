import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { once } from 'node:events';

const LIMIT_FIELDS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'];

export function inspectRequest(body) {
  const value = JSON.parse(body);
  return { model: value.model, outputLimits: Object.fromEntries(LIMIT_FIELDS.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])),
    thinkingDisabled: value.chat_template_kwargs?.enable_thinking === false,
    toolFeedbackCodes: [...new Set((value.messages ?? []).filter(message => message.role === 'tool')
      .flatMap(message => typeof message.content === 'string' ? message.content.match(/\bGROUP_CHAT_[A-Z_]{1,80}\b/g) ?? [] : []))],
    tools: (value.tools ?? []).map(tool => tool.name ?? tool.function?.name).filter(Boolean) };
}

/** Byte-preserving real upstream relay. Only non-content request/terminal metadata is retained. */
export async function startWireRelay(context, { upstream, models, certificate, profileWirePolicy = false, outputTokens }) {
  const target = new URL(upstream);
  assert.ok(['http:', 'https:'].includes(target.protocol) && !target.username && !target.password && !target.search);
  const ca = certificate ? await readFile(certificate) : undefined;
  if (ca) {
    const leaf = new X509Certificate(ca);
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    assert.ok(target.protocol === 'https:' && !leaf.ca && (isIP(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname)),
      'The approved gateway certificate must identify the selected HTTPS endpoint');
  }
  const records = [], active = new Set();
  const server = http.createServer(async (request, response) => {
    const abort = new AbortController(); active.add(abort);
    const record = { sequence: records.length + 1, startedAt: new Date().toISOString(), path: request.url, state: 'reading' };
    records.push(record);
    response.once('close', () => { if (!response.writableEnded) abort.abort(); });
    try {
      assert.ok(['/v1/responses', '/v1/chat/completions', '/v1/models'].includes(request.url));
      const pieces = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; assert.ok(size <= 2 * 1024 * 1024); pieces.push(chunk); }
      const body = Buffer.concat(pieces);
      if (request.method === 'POST') {
        Object.assign(record, inspectRequest(body));
        assert.ok(models.includes(record.model), 'Only approved scenario models may be invoked');
        if (outputTokens !== undefined) assert.deepEqual(Object.values(record.outputLimits), [outputTokens], 'Native must send the exact configured output limit');
        if (!profileWirePolicy) assert.equal(Object.keys(record.outputLimits).length, 0, 'Group wire requests must omit every output token limit field');
      }
      const headers = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (!['host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization'].includes(name) && value !== undefined) headers[name] = value;
      }
      if (headers.authorization) context.registerSecret(String(headers.authorization));
      const path = request.url.replace(/^\/v1\/?/, '');
      const destination = new URL(`${target.pathname.replace(/\/$/, '')}/${path}`, target.origin);
      record.state = 'forwarding';
      const options = { method: request.method, headers, signal: abort.signal };
      const upstreamResponse = ca ? await new Promise((resolve, reject) => {
        const outgoing = https.request(destination, { ...options, ca, allowPartialTrustChain: true }, incoming => {
          if (incoming.statusCode < 200) { incoming.resume(); reject(new Error('Unexpected upstream status')); return; }
          const empty = [204, 205, 304].includes(incoming.statusCode);
          if (empty) incoming.resume();
          resolve(new Response(empty ? null : Readable.toWeb(incoming), { status: incoming.statusCode, headers: incoming.headers }));
        });
        outgoing.on('error', reject);
        outgoing.end(body);
      }) : await fetch(destination, { ...options, body: body.length ? body : undefined, redirect: 'error' });
      record.status = upstreamResponse.status;
      const contentType = upstreamResponse.headers.get('content-type') ?? 'application/json';
      response.writeHead(upstreamResponse.status, { 'content-type': contentType, 'cache-control': 'no-store' });
      const streaming = contentType.includes('text/event-stream'); let pending = '';
      let errorBody = '';
      const inspect = text => {
        pending += text;
        if (pending.length > 1024 * 1024) { record.inspectionOverflow = true; pending = ''; return; }
        const lines = pending.split('\n'); pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const value = JSON.parse(line.slice(6));
            if (value.usage) record.usage = value.usage;
            for (const choice of value.choices ?? []) {
              if (['stop', 'tool_calls', 'length', 'content_filter'].includes(choice.finish_reason)) record.finishReason = choice.finish_reason;
              for (const call of choice.delta?.tool_calls ?? []) {
                const name = call.function?.name;
                if (record.tools?.includes(name)) {
                  record.calledTools ??= [];
                  if (!record.calledTools.includes(name)) record.calledTools.push(name);
                }
              }
            }
            if (['response.completed', 'response.incomplete', 'response.failed'].includes(value.type)) {
              record.terminal = value.type; record.usage = value.response?.usage;
              record.incompleteReason = value.response?.incomplete_details?.reason;
              record.errorType = value.response?.error?.type;
            }
          } catch { /* Non-JSON SSE terminators carry no recordable metadata. */ }
        }
      };
      const decoder = new TextDecoder();
      for await (const chunk of upstreamResponse.body ?? []) {
        if (!upstreamResponse.ok && errorBody.length < 8192) errorBody += decoder.decode(chunk, { stream: true });
        if (streaming) inspect(decoder.decode(chunk, { stream: true }));
        if (!response.write(chunk)) await once(response, 'drain', { signal: abort.signal });
      }
      if (streaming) inspect(decoder.decode() + '\n');
      if (!upstreamResponse.ok) {
        try {
          const value = JSON.parse(errorBody);
          record.upstreamError = context.redactValue(value.error ?? Object.fromEntries(['object', 'message', 'type', 'code', 'param', 'detail'].filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])));
        }
        catch { record.upstreamError = 'unparseable upstream error'; }
      }
      response.end(); record.state = 'completed';
    } catch (error) {
      record.state = abort.signal.aborted ? 'aborted' : 'failed';
      record.errorType = error.name;
      if (!response.headersSent) { response.writeHead(502, { 'content-type': 'application/json' }); response.end('{"error":{"type":"scenario_relay_failed"}}'); }
      else response.destroy();
    } finally {
      active.delete(abort); record.endedAt = new Date().toISOString();
      if (!context.finishing && !context.abortSignal?.aborted) await context.writeArtifactJson(`wire/${record.sequence}.json`, record);
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  context.registerPort('scenario-model-wire', port);
  context.addCleanup('close scenario model relay', async () => {
    for (const controller of active) controller.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { endpoint: `http://127.0.0.1:${port}/v1`, records };
}
