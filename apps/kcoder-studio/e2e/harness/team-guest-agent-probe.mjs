// This script lives only in the test guest. No user paths, service credentials,
// personal history or command-line prompts are accepted.
import { spawn } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const agent = process.argv[2];
const scenario = process.argv[3];
assert.ok(['codex', 'claude'].includes(agent));
assert.equal(process.getuid(), 1000);
assert.equal((await readFile('/proc/sys/kernel/hostname', 'utf8')).trim(), 'kcoder-guest');
assert.equal(
  (await readFile('/proc/net/route', 'utf8')).split('\n').some((row) => row.split(/\s+/)[1] === '00000000'),
  false
);
const program = '/opt/' + agent;
const codex = agent === 'codex';
const approved = codex ? 'gpt-5.4' : 'claude-sonnet-4-5';
const expected = 'SYNTHETIC_REPORT_731';
const cleanup = 'kcoder-owned-cleanup/v1\nconfirmed\n';
let sequence = 0;
const probes = [];
const options = codex
  ? [
      '--model',
      '--json',
      '--ephemeral',
      '--ignore-user-config',
      '--sandbox',
      '--config',
      '--skip-git-repo-check',
    ]
  : [
      '--model',
      '--bare',
      '--print',
      '--output-format',
      '--max-turns',
      '--tools',
      '--strict-mcp-config',
      '--mcp-config',
      '--no-session-persistence',
    ];
const command = codex
  ? [
      'exec',
      '--model',
      approved,
      '--ephemeral',
      '--ignore-user-config',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'web_search="disabled"',
      '-c',
      'approval_policy="never"',
      '-',
    ]
  : [
      '--bare',
      '--model',
      approved,
      '--print',
      '--output-format',
      'json',
      '--max-turns',
      '1',
      '--tools',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--no-session-persistence',
    ];

async function invoke(
  label,
  flags,
  { network = false, values = {}, input = '', timeout = 90000, started } = {}
) {
  const file = '/home/pilot/receipt-' + agent + '-' + ++sequence;
  const receipt = await open(file, 'wx+', 0o600);
  const id = await receipt.stat();
  const args = [
    '--internal-command-owner-receipt-v1',
    String(process.pid),
    '3',
    '/usr/bin/bwrap',
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home/agent',
    '--tmpfs',
    '/work',
    '--chdir',
    '/work',
  ];
  for (const p of ['/usr/lib', '/usr/lib64', '/lib', '/lib64', '/etc/ssl/certs'])
    args.push('--ro-bind', p, p);
  if (network) args.push('--share-net');
  args.push('--ro-bind', program, program, '--', program, ...flags);
  const begin = performance.now();
  const child = spawn('/usr/bin/kcoder', args, {
    cwd: '/home/pilot',
    stdio: ['pipe', 'pipe', 'pipe', receipt.fd],
    env: { HOME: '/home/agent', PATH: '/opt', LANG: 'C.UTF-8', ...values },
  });
  let cancelled = false,
    overflow = false;
  const cancel = () => {
    cancelled = true;
    child.kill('SIGTERM');
  };
  const timer = setTimeout(cancel, timeout);
  if (started) started(cancel);
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  let size = 0;
  const collect = (stream) => {
    const chunks = [];
    stream.on('data', (data) => {
      size += data.length;
      if (size > 1024 * 1024) {
        overflow = true;
        cancel();
        return;
      }
      chunks.push(data);
    });
    return () => Buffer.concat(chunks).toString('utf8');
  };
  const stdout = collect(child.stdout),
    stderr = collect(child.stderr);
  const [exit, signal] = await once(child, 'close');
  clearTimeout(timer);
  const after = await receipt.stat();
  const confirmed =
    id.dev === after.dev &&
    id.ino === after.ino &&
    after.nlink === 1 &&
    (await readFile(file, 'utf8')) === cleanup;
  await receipt.close();
  const out = stdout(),
    err = stderr();
  const diagnostics = {
    namespace: /bwrap:/.test(err),
    missingLibrary: /shared librar|not found/i.test(err),
    authorization: /unauthorized|not logged in|api key|authentication/i.test(out + err),
    invalidFlags: /unexpected argument|unknown option|invalid argument|unrecognized option/i.test(err),
    noRoute: /connection refused|connect error|name resolution|request failed|network is unreachable/i.test(
      err
    ),
  };
  probes.push({
    label,
    exit,
    signal,
    cancelled,
    overflow,
    confirmed,
    elapsedMs: Math.round(performance.now() - begin),
    bytes: size,
    diagnostics: Object.keys(diagnostics).filter((k) => diagnostics[k]),
  });
  return { out, err, exit };
}
const version = await invoke('version', ['--version']);
const help = await invoke('options', codex ? ['exec', '--help'] : ['--help']);
const declarations = new Set(
  help.out.split('\n').map((line) => line.trim().match(/^(?:-[a-zA-Z],\s+)?(--[a-zA-Z0-9-]+)(?:\s|$)/)?.[1])
);
const missing = options.filter((o) => !declarations.has(o));
const login = await invoke('empty-profile', codex ? ['login', 'status'] : ['auth', 'status']);
const rawVersion = version.out.trim();
const versionVerified =
  version.exit === 0 &&
  (codex ? /^codex-cli \d+\.\d+\.\d+$/ : /^\d+\.\d+\.\d+ \(Claude Code\)$/).test(rawVersion);
const digest = createHash('sha256');
for await (const chunk of createReadStream(program)) digest.update(chunk);
const report = {
  agent,
  version: versionVerified ? rawVersion : null,
  versionVerified,
  missing,
  binarySha256: digest.digest('hex'),
  emptyProfileLoginRefused: login.exit !== 0,
  resumed: false,
  externalAccount: false,
  platform: 'linux-x64-guest',
  probes,
};
const requests = [],
  paths = [];
report.transport = paths;
const modes = ['success', 'rejected', 'cancel'];
let mode, requestArrived;
const token = 'fixture-' + (await import('node:crypto')).randomUUID();
const server = createServer(async (req, res) => {
  const path = req.url?.split('?')[0];
  const endpoint = path?.endsWith('/responses')
    ? 'responses'
    : path?.endsWith('/messages')
      ? 'messages'
      : 'other';
  const encoding = req.headers['content-encoding'];
  paths.push({ mode, endpoint, encoding: encoding ?? 'identity' });
  if (endpoint === 'other' || req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }
  let body;
  try {
    const collected = [];
    let length = 0;
    for await (const b of req) {
      length += b.length;
      if (length > 2 * 1024 ** 2) throw Error('large input');
      collected.push(b);
    }
    const compressed = Buffer.concat(collected);
    const { zstdDecompressSync, gunzipSync } = await import('node:zlib');
    const decoded =
      encoding === 'zstd'
        ? zstdDecompressSync(compressed, { maxOutputLength: 2 * 1024 ** 2 })
        : encoding === 'gzip'
          ? gunzipSync(compressed, { maxOutputLength: 2 * 1024 ** 2 })
          : compressed;
    body = JSON.parse(decoded.toString());
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (mode === 'success') {
    report.shape = {
      exact:
        (body.input ?? body.messages ?? []).at(-1)?.content?.at(-1)?.text?.trim() === 'SYNTHETIC_REQUEST_731',
      keys: Object.keys(body).map(sanitize),
      items: (body.input ?? body.messages ?? [])
        .slice(0, 12)
        .map((item) => [
          sanitize(item.role),
          sanitize(item.type),
          Array.isArray(item.content) ? item.content.map((part) => sanitize(part.type)) : typeof item.content,
        ]),
    };
  }
  requests.push({
    mode,
    endpoint,
    testHeader: req.headers.authorization === 'Bearer ' + token || req.headers['x-api-key'] === token,
    prompt: JSON.stringify(body).includes('SYNTHETIC_REQUEST_731'),
    model: body.model === approved,
    stream: !!body.stream,
    toolNames: (body.tools ?? []).slice(0, 20).map((t) => sanitize(t.name ?? t.type)),
    tools: Array.isArray(body.tools) ? body.tools.length : 0,
  });
  if (mode === 'cancel') {
    requestArrived?.();
    return;
  }
  if (mode === 'rejected') {
    res
      .writeHead(401, { 'Content-Type': 'application/json' })
      .end(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'Fixture authorization denied' },
        })
      );
    return;
  }
  if (endpoint === 'responses') {
    const item = {
      type: 'message',
      id: 'msg_fixture',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: expected, annotations: [] }],
    };
    const response = {
      id: 'resp_fixture',
      object: 'response',
      status: 'completed',
      model: approved,
      created_at: Math.floor(Date.now() / 1000),
      output: [item],
      usage: {
        input_tokens: 31,
        output_tokens: 7,
        total_tokens: 38,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    };
    const stream = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, content: [], status: 'in_progress' },
      },
      {
        type: 'response.content_part.added',
        output_index: 0,
        content_index: 0,
        item_id: item.id,
        part: { type: 'output_text', text: '', annotations: [] },
      },
      {
        type: 'response.output_text.delta',
        output_index: 0,
        content_index: 0,
        item_id: item.id,
        delta: expected,
      },
      {
        type: 'response.output_text.done',
        output_index: 0,
        content_index: 0,
        item_id: item.id,
        text: expected,
      },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    for (const [i, entry] of stream.entries())
      res.write(
        'event: ' + entry.type + '\ndata: ' + JSON.stringify({ ...entry, sequence_number: i }) + '\n\n'
      );
    res.end();
    return;
  }
  const result = {
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    model: approved,
    content: [{ type: 'text', text: expected }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 31, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
  if (!body.stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  const frames = [
    {
      type: 'message_start',
      message: { ...result, content: [], stop_reason: null, usage: { ...result.usage, output_tokens: 0 } },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: expected } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 7 },
    },
    { type: 'message_stop' },
  ];
  for (const frame of frames) res.write('event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n');
  res.end();
});
server.on('upgrade', (_, socket) => {
  paths.push({ mode, endpoint: 'upgrade' });
  socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port;
const values = codex
  ? { CODEX_HOME: '/home/agent', CODEX_API_KEY: token, OPENAI_BASE_URL: url + '/v1' }
  : {
      ANTHROPIC_API_KEY: token,
      ANTHROPIC_BASE_URL: url,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
    };
const sanitize = (s) => (typeof s === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(s) ? s : null);
try {
  if (!codex) {
    const missingArg = await invoke('missing-turn-bound', ['--bare', '--print', '--max-turns']);
    report.turnFlagRecognized =
      missingArg.exit !== 0 &&
      /--max-turns/.test(missingArg.err) &&
      /argument missing|requires an argument/i.test(missingArg.err);
    report.turnFlagUnknown = /unknown option/i.test(missingArg.err);
  }
  if (codex) {
    command.splice(
      1,
      0,
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture={name="Guest",base_url="' +
        url +
        '/v1",wire_api="responses",env_key="CODEX_API_KEY",request_max_retries=0,stream_max_retries=0}'
    );
  } else {
    values.CLAUDE_CODE_MAX_RETRIES = '0';
  }
  for (mode of scenario === 'success' ? modes : []) {
    const start = requests.length;
    const response = await invoke(mode, command, {
      network: true,
      values,
      input: 'SYNTHETIC_REQUEST_731\n',
      timeout: 22000,
      started: (cancel) => {
        requestArrived = cancel;
      },
    });
    requestArrived = undefined;
    let events = [];
    try {
      events = response.out
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    } catch {
      /* No raw CLI output leaves the guest. */
    }
    const last = events.at(-1);
    const early = events.find((f) => f.item?.type === 'error')?.item;
    if (early) {
      const msg = String(early.message ?? '').toLowerCase();
      report.fallbackMatch = /^model metadata for .{1,72} not found\..{0,130}fallback metadata/.test(msg);
      const hints = [
        'failed',
        'warning',
        'error',
        'directory',
        'system',
        'local',
        'config',
        'disabled',
        'network',
        'model',
        'settings',
        'sandbox',
        'permission',
        'cache',
        'access',
        'update',
        'migration',
        'denied',
        'workspace',
        'command',
        'shell',
        'features',
        'experimental',
        'reasoning',
        'credentials',
        'profile',
        'root',
        'temporary',
        'state',
        'tools',
        'under development',
        'security',
        'project',
        'file',
        'sqlite',
        'database',
        'missing',
        'path',
        'found',
        'unknown',
        'home',
        'cannot',
        'mode',
        'app',
        'unexpected',
        'startup',
        'registry',
        'shell snapshot',
        'trusted',
        'user',
        'not supported',
        'failed to load',
        'could not',
        'policy',
        'notifications',
        'api',
        'git',
        'terminal',
        'invalid',
        'token',
        'fallback',
        'mcp',
        'timeout',
        'metadata',
        'source',
        'unavailable',
        'client',
        'versions',
        'restrictions',
        'read-only',
        'provider',
        'no such',
      ];
      report.preTurn = {
        fields: Object.keys(early).map(sanitize),
        hints: hints.filter((s) => msg.includes(s)),
        length: msg.length,
      };
    }
    if (!codex && mode === 'success') report.claudeResultKeys = Object.keys(last ?? {}).map(sanitize);
    if (mode === 'success')
      report.safeSequence = events.map((e) => ({
        type: sanitize(e.type),
        item: sanitize(e.item?.type),
        keys: Object.keys(e).map(sanitize),
      }));
    report[mode] = {
      calls: requests.slice(start),
      exit: response.exit,
      diagnostics: [
        'denied',
        'Unauthorized',
        'connect',
        'responses',
        '127.0.0.1',
        'unexpected',
        'config',
        'loopback',
        'network',
        'refused',
        'api.openai.com',
        'Could not resolve',
        'reconnect',
        'SSL',
        'workspace',
        'sandbox',
      ].filter((v) => (response.out + response.err).toLowerCase().includes(v.toLowerCase())),
      items: events.flatMap((f) => (f?.item ? [sanitize(f.item.type)] : [])),
      frames: events.slice(0, 14).map((v) => sanitize(v?.type)),
      output: events.some((event) => event?.item?.text === expected || event?.result === expected),
      inputCount: last?.usage?.input_tokens ?? null,
      outputCount: last?.usage?.output_tokens ?? null,
      toolDenials: last?.permission_denials?.length ?? null,
      turns: last?.num_turns ?? null,
      stop: sanitize(last?.stop_reason),
      subtype: sanitize(last?.subtype),
    };
    if (mode === 'success' && !report.success.output) break;
  }
} finally {
  server.closeAllConnections();
  server.close();
}
report.cleaned = probes.every((row) => row.confirmed);
if (report.cleaned && report.versionVerified) {
  const { nativeTrial } = await import('./team-guest-native-agent.mjs');
  report.native = await nativeTrial(agent, program, report.binarySha256, report.version, approved, scenario);
}
console.log(JSON.stringify(report));
