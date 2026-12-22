// Test-only stand-in for llama-server, run as `process.execPath fake-llama-server.mjs <args>`
// so every OS exercises the real spawn path. Launch env is filtered by launch-args.mjs,
// so control and evidence paths derive from the `-m <model>` path:
//   <model>.control.json   optional { mode, healthDelayMs, nCtx, chunkDelayMs, speculativeAvailable }
//   <model>.evidence.jsonl one line per launch: argv, env KEY NAMES, LLAMA_API_KEY presence
//   <model>.events.jsonl   request observations (chat, stream completion/close)
// Modes: normal | crash-on-start | crash-mid-stream | hang | cuda-oom | exit-after-ready.
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const argv = process.argv.slice(2);
function flag(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}
const modelPath = flag('-m');
const host = flag('--host');
const port = Number(flag('--port'));
const alias = flag('--alias') ?? 'fake-model';
const ctx = Number(flag('-c') ?? 4096);
const apiKey = process.env.LLAMA_API_KEY ?? '';

if (!modelPath) {
  process.stderr.write('error: -m is required\n');
  process.exit(2);
}

let control = {};
try { control = JSON.parse(readFileSync(`${modelPath}.control.json`, 'utf8')); } catch {}
const mode = control.mode ?? 'normal';
const healthDelayMs = Number(control.healthDelayMs ?? 300);
const nCtx = Number(control.nCtx ?? ctx);
const chunkDelayMs = Number(control.chunkDelayMs ?? 20);

function appendJson(suffix, value) {
  try { appendFileSync(`${modelPath}.${suffix}`, `${JSON.stringify(value)}\n`); } catch {}
}

appendJson('evidence.jsonl', {
  argv,
  envKeys: Object.keys(process.env).sort(),
  llamaApiKeyPresent: apiKey.length > 0,
  pid: process.pid,
});

process.stderr.write(`main: fake llama-server for ${alias} (ctx ${ctx})\n`);

if (mode === 'crash-on-start') {
  process.stderr.write('llama_model_load: error loading model: unknown model architecture: \'fakearch\'\n');
  process.exit(1);
}
if (mode === 'cuda-oom') {
  process.stderr.write('ggml_backend_cuda_buffer_type_alloc_buffer: allocating 24000.00 MiB on device 0: cudaMalloc failed: out of memory\n');
  process.stderr.write('CUDA error: out of memory\n');
  process.exit(1);
}

const startedAt = Date.now();
function json(res, status, value, extra = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...extra });
  res.end(body);
}
function authorized(req) {
  return apiKey.length > 0 && req.headers.authorization === `Bearer ${apiKey}`;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const server = createServer(async (req, res) => {
  const path = String(req.url ?? '').split('?')[0];
  if (path === '/health') {
    if (mode === 'hang' || Date.now() - startedAt < healthDelayMs) {
      return json(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
    }
    if (mode === 'exit-after-ready') setTimeout(() => process.exit(7), 200);
    return json(res, 200, { status: 'ok' });
  }
  if (!authorized(req)) return json(res, 401, { error: { code: 401, message: 'Invalid API Key', type: 'authentication_error' } });
  if (path === '/props') return json(res, 200, { default_generation_settings: { n_ctx: nCtx }, total_slots: 1 });
  if (path === '/slots') {
    appendJson('events.jsonl', { event: 'slots-probe', authorization: 'internal-key' });
    return json(res, 200, [{ id: 0, speculative: control.speculativeAvailable === true }]);
  }
  if (path === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: alias, object: 'model', meta: { n_ctx: nCtx } }] });
  if (path === '/v1/chat/completions' && req.method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    appendJson('events.jsonl', { event: 'chat', model: body.model ?? null, stream: body.stream === true, authorization: 'internal-key' });
    if (body.stream !== true) {
      return json(res, 200, { id: 'chatcmpl-fake', object: 'chat.completion', model: alias, choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
    let finished = false;
    res.on('close', () => appendJson('events.jsonl', { event: finished ? 'stream-finished' : 'stream-closed' }));
    const events = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] },
      { choices: [{ index: 0, delta: { content: 'lo' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    for (const [index, event] of events.entries()) {
      if (res.destroyed) return undefined;
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', model: alias, ...event })}\n\n`);
      if (mode === 'crash-mid-stream' && index === 0) {
        await sleep(50);
        process.exit(3);
      }
      await sleep(Number(control.slowStream ? 1000 : chunkDelayMs));
    }
    res.write('data: [DONE]\n\n');
    finished = true;
    res.end();
    return undefined;
  }
  return json(res, 404, { error: { code: 404, message: 'File Not Found', type: 'not_found_error' } });
});

server.on('error', error => {
  if (error?.code === 'EADDRINUSE') {
    process.stderr.write(`couldn't bind HTTP server socket, hostname: ${host}, port: ${port}\n`);
  } else {
    process.stderr.write(`server error: ${error?.code ?? error}\n`);
  }
  process.exit(1);
});
server.listen(port, host, () => process.stderr.write(`main: server is listening on http://${host}:${port}\n`));
process.on('SIGTERM', () => process.exit(0));
