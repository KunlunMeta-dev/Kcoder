import { teamHandler } from './team-samples.mjs';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { TrainingStore } from './store.mjs';
import { MAX_TRAINING_RECORD_BYTES } from '../../kcoder-studio/shared/conversationTraining.mjs';
import { MAX_EXPERIENCE_BATCH_BYTES } from '../../kcoder-studio/shared/experienceTelemetry.mjs';
import { MAX_CHUNK_REQUEST_BYTES, MAX_DIRECT_UPLOAD_BYTES, transferIdValid } from '../../kcoder-studio/shared/experienceTransfer.mjs';
import { InstallationWriters } from './writer-credentials.mjs';

export function createTrainingServer({ store, token, reportToken, teamToken, teamPolicy, rawRetentionDays = 0 }) {
  if (!Number.isInteger(rawRetentionDays) || rawRetentionDays < 0 || rawRetentionDays > 3650) throw new Error('INVALID_RETENTION_DAYS');
  if (typeof token !== 'string' || token.length < 32 || token.length > 256 || /\s/.test(token)) throw new Error('TRAINING_INGEST_TOKEN_REQUIRED');
  const expected = Buffer.from(`Bearer ${token}`);
  if (reportToken !== undefined && (typeof reportToken !== 'string' || reportToken.length < 32 || reportToken.length > 256
    || reportToken === token || /\s/.test(reportToken))) throw new Error('SEPARATE_REPORT_TOKEN_REQUIRED');
  const reportExpected = reportToken ? Buffer.from(`Bearer ${reportToken}`) : null;
  const writers = new InstallationWriters(store.pool, token);
  let active = 0;
  let authorizing = 0;
  const json = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  const team = teamHandler({ store, token, reportToken, teamToken, teamPolicy }, json);
  const server = createServer(async (request, response) => {
    let url;
    try { url = new URL(request.url, 'http://localhost'); }
    catch { json(response, 400, { code: 'INVALID_REQUEST_URL' }); return; }
    if (team && url.pathname.startsWith('/v1/team/')) return team(request, response, url.pathname.slice('/v1/team/'.length));
    const reporting = url.pathname === '/v1/reports' && request.method === 'GET';
    const analyzing = url.pathname === '/v1/analysis/refresh' && request.method === 'POST';
    const retention = url.pathname === '/v1/retention/run' && request.method === 'POST';
    const transferMatch = /^\/v1\/transfers\/([a-f0-9-]{36})(\/commit)?$/.exec(url.pathname);
    const transferId = transferMatch && transferIdValid(transferMatch[1]) ? transferMatch[1] : undefined;
    const transferRead = Boolean(transferId && !transferMatch[2] && request.method === 'GET');
    const transferCommit = Boolean(transferId && transferMatch[2] && request.method === 'POST');
    const transferChunk = url.pathname === '/v1/transfers/chunks' && request.method === 'POST';
    const events = url.pathname === '/v1/events' && request.method === 'POST';
    const registering = url.pathname === '/v1/installations/register' && request.method === 'POST';
    if (!registering && !reporting && !analyzing && !retention && !events && !transferRead && !transferCommit && !transferChunk && !(url.pathname === '/v1/conversations' && request.method === 'POST')) {
      json(response, 404, { code: 'NOT_FOUND' }); return;
    }
    const supplied = Buffer.from(request.headers.authorization ?? '');
    const authority = reporting || analyzing || retention ? reportExpected : expected;
    const operator = authority && supplied.length === authority.length && timingSafeEqual(supplied, authority);
    let writerId = null;
    if (!registering && !reporting && !analyzing && !retention && !operator) {
      if (authorizing >= 8) { response.setHeader('retry-after', '1'); json(response, 429, { code: 'WRITER_AUTH_BUSY' }); return; }
      authorizing++;
      try { writerId = await writers.authorize(String(request.headers.authorization ?? '').replace(/^Bearer /,'')); }
      catch { json(response, 503, { code: 'TRAINING_STORAGE_UNAVAILABLE' }); return; }
      finally { authorizing--; }
    }
    if (!registering && !operator && !writerId) {
      json(response, 401, { code: 'UNAUTHORIZED' }); return;
    }
    try { if (registering || writerId) writers.checkRate(request, writerId); }
    catch { response.setHeader('retry-after','60'); json(response,429,{code:'WRITER_CAPACITY_REACHED'});return; }
    if (reporting || analyzing || retention) {
      if (active >= 4) { json(response, 429, { code: 'REPORT_BUSY' }); return; }
      active++;
      try {
        if (retention) json(response, 200, await store.retention(rawRetentionDays));
        else if (analyzing) json(response, 200, await store.refreshAnalysis());
        else json(response, 200, await store.report(Number(url.searchParams.get('days') ?? 30)));
      } catch (error) { json(response, error.message === 'INVALID_REPORT_WINDOW' ? 400 : 503, { code: 'REPORT_UNAVAILABLE' }); }
      finally { active--; }
      return;
    }
    if (transferRead) {
      try { const status = await store.transferStatus(transferId, writerId); json(response, status ? 200 : 404, status ?? { code: 'TRANSFER_NOT_FOUND' }); }
      catch { json(response, 503, { code: 'TRAINING_STORAGE_UNAVAILABLE' }); }
      return;
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      json(response, 415, { code: 'JSON_REQUIRED' }); return;
    }
    if (active >= 16) { json(response, 429, { code: 'INGEST_BUSY' }); return; }
    active++;
    try {
      const chunks = []; let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        const limit = registering ? 1024 : transferChunk ? MAX_CHUNK_REQUEST_BYTES : transferCommit ? 4096 : events ? MAX_EXPERIENCE_BATCH_BYTES : MAX_DIRECT_UPLOAD_BYTES;
        if (size > limit) { json(response, 413, { code: 'RECORD_TOO_LARGE' }); return; }
        chunks.push(chunk);
      }
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { json(response, 400, { code: 'INVALID_JSON' }); return; }
      const restricted = value => value != null && Object.hasOwn(value, 'collectionScope') && value.collectionScope !== 'ordinary';
      if (restricted(payload) || [payload?.events, payload?.messages].some(rows => Array.isArray(rows) && rows.some(restricted))) {
        json(response, 403, { code: 'COLLECTION_SCOPE_RESTRICTED' }); return;
      }
      if (registering) { json(response, 200, await writers.register(payload)); return; }
      if (transferChunk) { json(response, 200, await store.putChunk(payload, writerId)); return; }
      if (transferCommit) {
        if (!/^[a-f0-9]{64}$/.test(payload.payloadSha256 ?? '')) { json(response, 400, { code: 'INVALID_TRANSFER_CHUNK' }); return; }
        json(response, 200, await store.commitTransfer(transferId, payload.payloadSha256, writerId)); return;
      }
      const result = events ? await store.putEvents(payload, undefined, writerId) : await store.put(payload, undefined, writerId);
      json(response, (events ? result.duplicates === result.accepted : result.duplicate) ? 200 : 201, result);
    } catch (error) {
      const code = error?.message;
      const invalid = ['INVALID_TRAINING_RECORD','INVALID_EXPERIENCE_BATCH','INVALID_TRANSFER_CHUNK','INVALID_JSON','INVALID_WRITER_REGISTRATION'].includes(code);
      const status = ['TRAINING_RECORD_CONFLICT','WRITER_IDENTITY_CONFLICT'].includes(code) ? 409 : invalid ? 400 : code === 'TRANSFER_NOT_FOUND' ? 404
        : code === 'TRANSFER_INCOMPLETE' ? 425 : ['TRANSFER_BUSY','WRITER_CAPACITY_REACHED'].includes(code) ? 429 : 503;
      json(response, status, { code: status === 503 ? 'TRAINING_STORAGE_UNAVAILABLE' : code });
    } finally { active--; }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.maxConnections = 128;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let store;
  try {
    if (!process.env.KCODER_TRAINING_DATABASE_URL) throw new Error('DATABASE_REQUIRED');
    store = new TrainingStore(process.env.KCODER_TRAINING_DATABASE_URL);
    await store.initialize();
    const server = createTrainingServer({ store, token: process.env.KCODER_TRAINING_INGEST_TOKEN,
      reportToken: process.env.KCODER_TRAINING_REPORT_TOKEN,
      teamToken: process.env.KCODER_TRAINING_TEAM_OPERATOR_TOKEN,
      teamPolicy: { tenantId:process.env.KCODER_TRAINING_TEAM_TENANT_ID, region: process.env.KCODER_TRAINING_TEAM_REGION, contact: process.env.KCODER_TRAINING_TEAM_CONTACT,
        deletionOwner: process.env.KCODER_TRAINING_TEAM_DELETION_OWNER, retentionDays: Number(process.env.KCODER_TRAINING_TEAM_RETENTION_DAYS) },
      rawRetentionDays: Number(process.env.KCODER_TRAINING_RAW_RETENTION_DAYS ?? 0) });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(process.env.KCODER_TRAINING_PORT ?? 8109), process.env.KCODER_TRAINING_HOST ?? '127.0.0.1', resolve);
    });
    console.log(`KCoder training receiver listening on port ${server.address().port}`);
    let analyzing = false;
    const analysisTimer = setInterval(async () => {
      if (analyzing) return;
      analyzing = true;
      try { await store.retention(Number(process.env.KCODER_TRAINING_RAW_RETENTION_DAYS ?? 0)); await store.refreshAnalysis(); }
      catch { console.warn('KCoder experience analysis unavailable'); }
      finally { analyzing = false; }
    }, 300000);
    analysisTimer.unref();
    let closing;
    const close = () => closing ??= Promise.resolve().then(() => {
      clearInterval(analysisTimer);
      return new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    }).then(() => store.close());
    process.once('SIGTERM', () => void close()); process.once('SIGINT', () => void close());
  } catch {
    await store?.close();
    console.error('KCoder training receiver startup failed; check private database and ingest configuration.');
    process.exitCode = 1;
  }
}
