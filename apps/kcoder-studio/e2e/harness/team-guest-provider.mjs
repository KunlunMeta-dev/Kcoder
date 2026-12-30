// A short-lived pass-through for the protected Linux-guest test. The guest
// receives only a one-test allowance. The real model key and
// approved TLS roots never enter the filesystem image or a command line.
import { createServer, request as tlsRequest } from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { modelTrustEnvironment } from './real-model.mjs';

function requireCheck(value) {
  if (!value) throw Error('Protected team provider boundary rejected the request');
}

// Issue a new local certificate for this run's private virtual link. No
// fixture CA is installed or trusted on the host's upstream connection.
async function guestTls(context) {
  const cwd = context.pathInState('guest-tls');
  await mkdir(cwd, { mode: 0o700 });
  const openssl = (...args) =>
    promisify(execFile)('/usr/bin/openssl', args, {
      cwd,
      env: { PATH: '/usr/bin:/bin', HOME: cwd },
      timeout: 10000,
    });
  const generate = ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  await openssl(
    ...generate,
    '-x509',
    '-days',
    '1',
    '-subj',
    '/CN=KCoder guest test authority',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-keyout',
    'local.key',
    '-out',
    'local.pem'
  );
  await openssl(...generate, '-subj', '/CN=127.0.0.1', '-keyout', 'link.key', '-out', 'link.csr');
  await writeFile(
    join(cwd, 'extensions'),
    'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
    { flag: 'wx', mode: 0o600 }
  );
  await openssl(
    'x509',
    '-req',
    '-in',
    'link.csr',
    '-CA',
    'local.pem',
    '-CAkey',
    'local.key',
    '-CAcreateserial',
    '-out',
    'link.pem',
    '-days',
    '1',
    '-extfile',
    'extensions'
  );
  for (const key of ['local.key', 'link.key'])
    context.registerSecret((await readFile(join(cwd, key), 'utf8')).trim());
  return {
    cert: await readFile(join(cwd, 'link.pem')),
    key: await readFile(join(cwd, 'link.key')),
    anchor: await readFile(join(cwd, 'local.pem'), 'utf8'),
  };
}

export function admitGuestRequest(value, model, marker, count) {
  requireCheck(
    value?.model === model &&
      value?.stream === true &&
      Array.isArray(value?.messages) &&
      value.messages.length > 0 &&
      count < 5
  );
  const last = value.messages.at(-1);
  const text = JSON.stringify(last?.content);
  const root = 'Verify synthetic release notes';
  const leaf = 'Summarize synthetic release ' + marker;
  const cap = value.max_completion_tokens ?? value.max_tokens;
  if (cap !== undefined) requireCheck(Number.isSafeInteger(cap) && cap > 0 && cap <= 1024);
  if (count === 4) {
    requireCheck(
      last.role === 'user' &&
        text.includes(marker) &&
        text.includes('priorReports') &&
        !value.tools?.length &&
        value.messages.length === 2 &&
        value.messages[0].role === 'system' &&
        !/PRIVATE_FILE|PRIVATE_ENV|client_metadata|prompt_cache_key|exec_command|multi_agent_v1/.test(
          JSON.stringify(value)
        )
    );
  } else if (count % 2 === 0) {
    requireCheck(
      last.role === 'user' && text.includes(count === 0 ? root : leaf) && text.includes('CreateGoal')
    );
  } else
    requireCheck(
      last.role === 'tool' && typeof last.tool_call_id === 'string' && last.tool_call_id.length > 0
    );
  // Only the named goal operation can be requested during foreground setup.
  const tools =
    count < 4 ? value.tools?.filter((t) => t?.type === 'function' && t.function?.name === 'CreateGoal') : [];
  requireCheck(count === 4 || (Array.isArray(tools) && tools.length === 1));
  return {
    model,
    stream: true,
    messages: value.messages,
    max_tokens: 1024,
    stream_options: { include_usage: true },
    ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
  };
}

export async function guestProviderLink(context, model, versions) {
  const approved = new URL(model.providerConfig.endpoint);
  requireCheck(
    approved.protocol === 'https:' &&
      !approved.username &&
      !approved.password &&
      !approved.search &&
      !approved.hash &&
      model.providerConfig.api_format === 'openai_chat_completions' &&
      process.env.KCODER_E2E_REAL_MODEL === '1' &&
      model.providerConfig.endpoint === process.env.KCODER_E2E_MODEL_ENDPOINT &&
      model.model === process.env.KCODER_E2E_MODEL_NAME &&
      model.profile === process.env.KCODER_E2E_MODEL_PROFILE
  );
  const name = process.env.KCODER_E2E_MODEL_CREDENTIAL_ENV;
  requireCheck(model.credentialEnv.includes(name) && process.env[name]);
  const bearer = process.env[name];
  context.registerSecret(bearer);
  const { SSL_CERT_FILE } = await modelTrustEnvironment();
  const ca = SSL_CERT_FILE ? await readFile(SSL_CERT_FILE) : undefined;
  approved.pathname = approved.pathname.replace(/\/$/, '') + '/chat/completions';
  const entries = {},
    charges = {};
  for (const agent of Object.keys(versions)) {
    const identity = randomBytes(32).toString('hex');
    context.registerSecret(identity);
    entries[agent] = { identity, marker: 'CHECK-' + randomBytes(6).toString('hex'), ...versions[agent] };
    charges[agent] = { submitted: 0, completed: 0, pending: false, refused: 0, elapsedMs: [] };
  }
  let active, deadline;
  const requests = new Set();
  const { cert, key, anchor } = await guestTls(context);
  const server = createServer({ maxHeaderSize: 16384, cert, key }, async (req, res) => {
    const entry = entries[active],
      stats = charges[active];
    let current = false;
    try {
      requireCheck(
        req.socket.remoteAddress === '127.0.0.1' &&
          entry &&
          req.headers.authorization === 'Bearer ' + entry.identity &&
          !context.abortSignal.aborted &&
          performance.now() < deadline
      );
      if (req.method === 'GET' && req.url === '/ready') {
        res.writeHead(204).end();
        return;
      }
      requireCheck(
        req.method === 'POST' &&
          req.url === '/v1/chat/completions' &&
          stats.submitted === stats.completed &&
          !stats.pending &&
          stats.submitted < 5 &&
          req.headers['content-type']?.startsWith('application/json')
      );
      stats.pending = true;
      current = true;
      const buffers = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        requireCheck(size <= 512 * 1024);
        buffers.push(part);
      }
      const body = admitGuestRequest(
        JSON.parse(Buffer.concat(buffers)),
        model.model,
        entry.marker,
        stats.submitted
      );
      const bytes = Buffer.from(JSON.stringify(body));
      const start = performance.now();
      stats.submitted++;
      const signal = AbortSignal.any([context.abortSignal, AbortSignal.timeout(70000)]);
      const upstream = tlsRequest(approved, {
        method: 'POST',
        agent: false,
        ca,
        signal,
        headers: {
          authorization: 'Bearer ' + bearer,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'accept-encoding': 'identity',
          'content-length': bytes.length,
        },
      });
      requests.add(upstream);
      upstream.once('close', () => requests.delete(upstream));
      res.once('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      const ready = once(upstream, 'response');
      upstream.end(bytes);
      const [response] = await ready;
      if (response.statusCode !== 200 || !response.headers['content-type']?.includes('text/event-stream')) {
        stats.status = response.statusCode;
        response.destroy();
        throw Error('Provider refused');
      }
      let total = 0;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      for await (const part of response) {
        total += part.length;
        requireCheck(total <= 2 * 1024 * 1024);
        if (!res.write(part)) await once(res, 'drain', { signal });
      }
      requireCheck(response.complete && total > 0);
      stats.completed++;
      stats.elapsedMs.push(Math.round(performance.now() - start));
      res.end();
    } catch {
      if (stats) stats.refused++;
      if (!res.headersSent) res.writeHead(403).end();
      else res.destroy();
    } finally {
      if (current) stats.pending = false;
    }
  });
  server.requestTimeout = 80000;
  server.headersTimeout = 7000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.addCleanup(
    'close protected model link',
    () =>
      new Promise((resolve) => {
        for (const request of requests) request.destroy();
        server.close(resolve);
        server.closeAllConnections();
      })
  );
  const port = server.address().port;
  context.registerPort('guest-provider', port);
  const allowance = { model: model.model, provider: model.provider, entries, anchor };
  return {
    port,
    allowance,
    charges,
    activate(agent) {
      requireCheck(!active && Object.hasOwn(entries, agent) && charges[agent].submitted === 0);
      active = agent;
      deadline = performance.now() + 200000;
    },
    disable() {
      active = undefined;
    },
  };
}
