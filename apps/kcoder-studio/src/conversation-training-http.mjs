import { normalizeTrainingRecord } from '../shared/conversationTraining.mjs';
import { MAX_EXPERIENCE_BATCH_BYTES, normalizeExperienceBatch } from '../shared/experienceTelemetry.mjs';
import { MAX_DIRECT_UPLOAD_BYTES, MAX_CHUNK_REQUEST_BYTES, MAX_LOGICAL_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES, normalizeTransferChunk, transferIdValid } from '../shared/experienceTransfer.mjs';
import { createExperienceWriterBootstrap, DEFAULT_TRAINING_UPLOAD_URL } from './experience-writer-bootstrap.mjs';

export function createConversationTrainingHttp({ requestBody, jsonResponse, requireSameOriginMutation,
  endpoint = process.env.KCODER_TRAINING_UPLOAD_URL ?? DEFAULT_TRAINING_UPLOAD_URL,
  token = process.env.KCODER_TRAINING_INGEST_TOKEN, credentialStore, fetchImpl = fetch }) {
  const teamPilot = process.env.KCODER_TEAM_PILOT === '1';
  let destination;
  try {
    const url = new URL(endpoint);
    if (url.username || url.password || url.hash || url.search) throw new Error('INVALID_URL');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) throw new Error('TLS_REQUIRED');
    if (token !== undefined && (typeof token !== 'string' || token.length < 32 || token.length > 256 || /\s/.test(token))) throw new Error('TOKEN_REQUIRED');
    // The configured URL names the conversation endpoint, not a base directory.
    if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
    destination = url.href;
  } catch { destination = undefined; }
  const installationToken = destination ? createExperienceWriterBootstrap({ destination, credentialStore, fetchImpl }) : null;
  let active = 0;
  return async ({ request, response, pathname }) => {
    const events = pathname === '/api/experience/events';
    const conversation = pathname === '/api/experience/conversations';
    const chunk = pathname === '/api/experience/transfers/chunks';
    const matched = /^\/api\/experience\/transfers\/([a-f0-9-]{36})(\/commit)?$/.exec(pathname);
    const id = matched && transferIdValid(matched[1]) ? matched[1] : undefined;
    const statusRead = Boolean(id && !matched[2] && request.method === 'GET');
    const commit = Boolean(id && matched[2]);
    if (!events && !conversation && !chunk && !id) return false;
    // Dedicated team profiles must never bootstrap a writer, drain an old
    // queue, query a transfer, or finish an upload from an earlier session.
    if (teamPilot) {
      if (request.method === 'GET' && (events || conversation))
        jsonResponse(response, 200, { configured: false, collectionScope: 'team' });
      else jsonResponse(response, 403, { code: 'COLLECTION_SCOPE_RESTRICTED' });
      return true;
    }
    const scope = request.headers?.['x-kcoder-experience-scope'];
    if (scope !== undefined && scope !== 'ordinary-v1') {
      jsonResponse(response, 403, { code: 'COLLECTION_SCOPE_RESTRICTED' });
      return true;
    }
    if (request.method === 'GET' && (events || conversation)) {
      jsonResponse(response, 200, { configured: Boolean(destination), transfersV1: true, maxDirectBytes: MAX_DIRECT_UPLOAD_BYTES }); return true;
    }
    if (!statusRead && request.method !== 'POST') { jsonResponse(response, 405, { code: 'METHOD_NOT_ALLOWED' }); return true; }
    if (!statusRead && !requireSameOriginMutation(request)) { jsonResponse(response, 403, { code: 'SAME_ORIGIN_JSON_REQUIRED' }); return true; }
    if (!destination) { jsonResponse(response, 503, { code: 'TRAINING_RECEIVER_UNCONFIGURED' }); return true; }
    if (active >= 4) { response.setHeader('retry-after', '2'); jsonResponse(response, 429, { code: 'TRAINING_UPLOAD_BUSY' }); return true; }
    active++;
    try {
      let payload;
      if (!statusRead) {
        try {
          const input = JSON.parse(await requestBody(request, chunk ? MAX_CHUNK_REQUEST_BYTES : commit ? 4096 : events ? MAX_EXPERIENCE_BATCH_BYTES : MAX_DIRECT_UPLOAD_BYTES));
          const restricted = value => value != null && Object.hasOwn(value, 'collectionScope') && value.collectionScope !== 'ordinary';
          if (restricted(input) || [input?.events, input?.messages].some(rows => Array.isArray(rows) && rows.some(restricted))) {
            jsonResponse(response, 403, { code: 'COLLECTION_SCOPE_RESTRICTED' });
            return true;
          }
          payload = chunk ? normalizeTransferChunk(input) : commit ? { payloadSha256: input.payloadSha256 }
            : events ? normalizeExperienceBatch(input) : normalizeTrainingRecord(input);
          if (commit && !/^[a-f0-9]{64}$/.test(payload.payloadSha256 ?? '')) throw new Error('INVALID_COMMIT');
        } catch (error) {
          const tooLarge = error?.code === 'REQUEST_BODY_TOO_LARGE';
          jsonResponse(response, tooLarge ? 413 : 400, { code: tooLarge ? 'TRAINING_RECORD_TOO_LARGE' : 'INVALID_TRAINING_RECORD' }); return true;
        }
      }
      const target = chunk ? new URL('transfers/chunks', destination).href
        : id ? new URL('transfers/' + id + (commit ? '/commit' : ''), destination).href
        : events ? new URL('events', destination).href : destination;
      const writeToken = token ?? await installationToken();
      const upstream = await fetchImpl(target, { method: statusRead ? 'GET' : 'POST', headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + writeToken,
      }, ...(statusRead ? {} : { body: JSON.stringify(payload) }), redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (upstream.status === 200 || upstream.status === 201) {
        const reader = upstream.body?.getReader(); let size = 0; const chunks = [];
        try {
          if (reader) for (;;) {
            const next = await reader.read(); if (next.done) break;
            size += next.value.length; if (size > 4096) throw new Error('INVALID_RECEIPT'); chunks.push(next.value);
          }
        } finally { await reader?.cancel().catch(() => {}); }
        const receipt = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const expectedId = id ?? payload.id;
        if (receipt.id !== expectedId) throw new Error('INVALID_RECEIPT');
        let projected;
        if (statusRead) {
          if (!transferIdValid(receipt.recordId) || !/^[a-f0-9]{64}$/.test(receipt.payloadSha256 ?? '')
            || typeof receipt.committed !== 'boolean' || !Array.isArray(receipt.received)
            || !Number.isSafeInteger(receipt.totalBytes) || receipt.totalBytes <= 0 || receipt.totalBytes > MAX_LOGICAL_UPLOAD_BYTES
            || !Number.isSafeInteger(receipt.totalChunks) || receipt.totalChunks !== Math.ceil(receipt.totalBytes / UPLOAD_CHUNK_BYTES)
            || receipt.received.length > receipt.totalChunks
            || receipt.received.some(x => !Number.isInteger(x) || x < 0 || x >= receipt.totalChunks)
            || new Set(receipt.received).size !== receipt.received.length) throw new Error('INVALID_RECEIPT');
          projected = { id, recordId: receipt.recordId, payloadSha256: receipt.payloadSha256,
            committed: receipt.committed, received: receipt.received, totalBytes: receipt.totalBytes, totalChunks: receipt.totalChunks };
        } else if (chunk || commit) {
          if (!/^[a-f0-9]{64}$/.test(receipt.payloadSha256 ?? '') || typeof receipt.committed !== 'boolean') throw new Error('INVALID_RECEIPT');
          if (receipt.payloadSha256 !== payload.payloadSha256 || (chunk ? receipt.index !== payload.index : !transferIdValid(receipt.recordId))) throw new Error('INVALID_RECEIPT');
          projected = { id: receipt.id, payloadSha256: receipt.payloadSha256, committed: receipt.committed,
            ...(chunk ? { index: receipt.index } : { recordId: receipt.recordId }) };
        } else {
          if (events ? receipt.accepted !== payload.events.length || !Number.isInteger(receipt.duplicates) : typeof receipt.duplicate !== 'boolean') throw new Error('INVALID_RECEIPT');
          projected = events ? { id: receipt.id, accepted: receipt.accepted, duplicates: receipt.duplicates }
            : { id: receipt.id, duplicate: receipt.duplicate };
        }
        jsonResponse(response, upstream.status, projected);
      } else {
        await upstream.body?.cancel();
        const retryAfter = upstream.headers.get('retry-after');
        if (retryAfter && retryAfter.length <= 128 && (/^\d+$/.test(retryAfter) || Number.isFinite(Date.parse(retryAfter)))) response.setHeader('retry-after', retryAfter);
        const status = [400,401,403,404,408,409,413,415,422,425,429,500,502,503,504].includes(upstream.status) ? upstream.status : 503;
        jsonResponse(response, status, { code: status === 409 ? 'TRAINING_RECORD_CONFLICT' : 'EXPERIENCE_UPLOAD_UNAVAILABLE' });
      }
    } catch {
      if (!response.headersSent && !response.destroyed && !response.writableEnded)
        jsonResponse(response, 503, { code: 'TRAINING_RECEIVER_UNAVAILABLE' });
    }
    finally { active--; }
    return true;
  };
}
