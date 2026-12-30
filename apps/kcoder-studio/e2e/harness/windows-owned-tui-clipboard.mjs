// Runs inside the existing ordinary SID, private station and kill-on-close Job.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AppServerStdioClient, waitForStdioChildClose } from './app-server-stdio.mjs';

const runFile = promisify(execFile);
const require = createRequire(import.meta.url);
const columns = 110, rows = 36;
const marker = 'KCODER_RAW_MARKER';
const sentinel = 'KCODER_OWNED_TUI_EMPTY_CONTROL';
const ownedRoot = /^D:\\kcoder-installer-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\\fixture$/;
const patterns = {
  starts: /Ask KCoder/i,
  copied: /Copied last message to clipboard/,
  outline: /Conversation outline/,
  copyView: /Copy view · fixed snapshot/,
  quit: /ctrl \+ c again to quit/i,
};

export async function runWindowsOwnedTuiClipboard(root) {
  assert.equal(process.platform, 'win32');
  const scope = ownedRoot.exec(root);
  assert.ok(scope);
  assert.equal(root, process.env.KCODER_E2E_ORDINARY_ROOT);
  const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
  const parent = dirname(root);
  const owner = scope[1];
  const account = await readJson(join(parent, 'authority', 'actor.json'));
  assert.equal(account.root, parent);
  assert.equal(account.username, 'kc_e2e_' + owner.slice(0, 8));
  assert.equal(basename(process.env.USERPROFILE), account.username);
  const identity = await readJson(join(root, 'actor-identity.json'));
  assert.ok(identity.ordinary && !identity.elevated && identity.realOsProfile && identity.sessionId === 0);
  const pins = await readJson(join(root, 'case.json'));
  assert.equal(pins.ownedTerminalClipboard, true);
  assert.ok([undefined, 'unicode-draft', 'resize-copy'].includes(pins.terminalVariant));
  const unicode = pins.terminalVariant === 'unicode-draft';
  const resizeCopy = pins.terminalVariant === 'resize-copy';
  const message = 'KCODER_OWNED_TUI_REQUEST' + (unicode ? ' 中文输入Ω' : '');
  const replyText = 'KCODER_OWNED_TUI_剪贴板Ω';
  const reply = replyText + ' **' + marker + '**' + (unicode ? ' 甲乙🙂e\u0301' : '');
  const draft = '草稿Ω_保留';
  async function pinnedFile(leaf, pin, maximum) {
    const path = join(root, leaf);
    const entry = await lstat(path);
    assert.ok(entry.isFile() && !entry.isSymbolicLink() && entry.size <= maximum);
    const actual = createHash('sha256').update(await readFile(path)).digest('hex');
    assert.equal(actual, pin);
    return path;
  }
  const helper = await pinnedFile('owned-clipboard.exe', pins.clipboardSha256, 4 * 1024 * 1024);
  const binary = await pinnedFile('kcoder.exe', pins.nativeSha256, 900 * 1024 * 1024);
  const xterm = await pinnedFile('xterm.cjs', pins.xtermSha256, 2 * 1024 * 1024);
  const clipboard = (operation, text) => runFile(helper,
    [operation, 'KCoderE2E_' + owner.replaceAll('-', ''), account.sid, ...(text ? [text] : [])],
    { cwd: root, windowsHide: true, maxBuffer: 4096, timeout: 4000 });
  assert.equal((await clipboard('probe')).stdout.trim(), 'OWNED_CLIPBOARD_SCOPE_CONFIRMED');

  const result = { passed: false, platform: 'win32', privateClipboardScope: true, physicalAltGr: 'not-exercised',
    keyInput: 'encoded terminal controls through actual Native ConPTY', phases: {}, nativeSha256: pins.nativeSha256,
    xtermSha256: pins.xtermSha256, modelRequests: 0, catalogReads: 0, requestKinds: [] };
  if (pins.terminalVariant) result.terminalVariant = pins.terminalVariant;
  const workspace = join(root, unicode ? "中文 项目 O'Brien" : 'clipboard-workspace');
  const profile = join(root, unicode ? '工作配置 Ω' : 'clipboard-profile');
  await mkdir(workspace); await mkdir(profile);
  let modelFailure = null;
  const server = createServer((request, response) => {
    void (async () => {
      const route = new URL(request.url, 'http://127.0.0.1').pathname;
      const safeRoute = /^\/[a-z0-9/_-]{0,80}$/i.test(route) ? route : '[unexpected]';
      assert.ok(result.requestKinds.length < 8, 'Owned loopback request budget exceeded');
      result.requestKinds.push(`${request.method} ${safeRoute}`);
      if (request.method === 'GET' && ['/models', '/v1/models'].includes(route)) {
        assert.ok(++result.catalogReads <= 4, 'Owned model catalog read budget exceeded');
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'owned-terminal', object: 'model' }] }));
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        response.writeHead(404).end();
        return;
      }
      assert.ok(request.method === 'POST' && route === '/v1/chat/completions', 'Unexpected loopback model route');
      assert.equal(++result.modelRequests, 1, 'Only the explicitly submitted turn may reach the model');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) { bytes += chunk.length; assert.ok(bytes <= 1024 * 1024); chunks.push(chunk); }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.ok(JSON.stringify(input.messages.at(-1)).includes(message));
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: reply } }] })}\n\n` +
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    })().catch(error => { modelFailure = error; response.destroy(); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { Terminal } = require(xterm);
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true });
  const settingsFile = join(profile, 'settings.json');
  const visible = () => {
    const buffer = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, index) => buffer.getLine(buffer.baseY + index)?.translateToString(true) ?? '').join('\n');
  };
  // Alt+R silently changes Markdown rendering. Only /raw emits a notice.
  const richReplyVisible = () => {
    const text = visible();
    return text.includes(replyText) && text.includes(marker) && !text.includes('**' + marker + '**');
  };
  let child, client, terminalId, responseFailure;
  let phase = 'private-clipboard-readback';
  const outgoing = new Set();
  async function wait(predicate, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (modelFailure || responseFailure) throw modelFailure ?? responseFailure;
      if (await predicate()) return;
      await sleep(25);
    }
    throw Error(label);
  }

  try {
    assert.equal((await clipboard('set', sentinel)).stdout.trim(), 'OWNED_CLIPBOARD_SEEDED');
    assert.equal((await clipboard('match', sentinel)).stdout.trim(), 'OWNED_CLIPBOARD_MATCHED');
    result.phases.privateClipboardReadback = true;
    phase = 'settings';
    await writeFile(settingsFile, JSON.stringify({ active_provider: 'fixture', credential_store: 'file', max_retries: 0,
      integrations: { connectivity: { enabled: false }, office: { enabled: false } },
      session_memory: { enabled: false }, tools: { profile: 'none' },
      providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
        endpoint: `http://127.0.0.1:${server.address().port}/v1`, default_model: 'owned-terminal',
        context_window_tokens: 32768, max_output_tokens: 1024, output_headroom_tokens: 1024, no_proxy: true, discover_models: false } },
    }), { flag: 'wx' });
    const allowed = ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
      'COMSPEC', 'PATHEXT', 'SystemDrive', 'ProgramData', 'TEMP', 'TMP'];
    const env = Object.fromEntries(allowed.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    child = spawn(binary, ['--cwd', workspace, 'app-server'], { cwd: workspace, windowsHide: true,
      env: { ...env, KCODER_CONFIG_DIR: profile, KCODER_HOME: profile, KCODER_TRAINING_UPLOAD_URL: 'disabled-for-test' },
      stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.resume();
    client = new AppServerStdioClient('owned Windows terminal', child, { notificationHistoryLimit: 512 });
    const rpc = async (method, params = {}) => {
      const reply = await client.request(method, params, 15_000);
      if (reply.error) throw Error(`${method} failed with code ${reply.error.code}`);
      return reply.result;
    };
    phase = 'native-handshake';
    const handshake = await rpc('initialize', { protocolVersion: '2026-07-27', clientInfo: { name: 'owned-terminal-clipboard', version: '1' },
      capabilities: { experimental: { terminalSessions: true, terminalKcoderTuiV1: true } } });
    assert.equal(handshake.capabilities?.experimental?.terminalSessions, true);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
    assert.deepEqual((await rpc('terminal/list')).sessions, []);
    const send = data => rpc('terminal/write', { session_id: terminalId, data });
    async function resize(cols, rows) {
      terminal.resize(cols, rows);
      await rpc('terminal/resize', { session_id: terminalId, cols, rows });
      const { sessions } = await rpc('terminal/list');
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].session_id, terminalId);
      assert.equal(sessions[0].cols, cols);
      assert.equal(sessions[0].rows, rows);
    }
    let vtResponses = 0;
    terminal.onData(data => {
      if (!terminalId || ++vtResponses > 32) {
        responseFailure = Error('Owned terminal VT response budget exceeded');
        return;
      }
      const response = send(data);
      outgoing.add(response);
      void response.catch(error => { responseFailure = error; }).finally(() => outgoing.delete(response));
    });
    const capture = frame => {
      if (frame.method === 'terminal/output' && frame.params?.session_id === terminalId) terminal.write(frame.params.data);
    };
    phase = 'native-terminal-start';
    terminalId = (await rpc('terminal/start', { cwd: workspace, cols: columns, rows })).session_id;
    result.phases.nativeTerminalOpened = true;
    client.reader.on('line', line => { try { capture(JSON.parse(line)); } catch {} });
    for (const frame of client.notificationHistory) capture(frame);
    await wait(() => /PS [^\r\n]*>\s*$/.test(visible().trimEnd()), 'The owned PowerShell prompt did not appear');
    result.phases.ownedPowerShellPrompt = true;
    phase = 'native-tui-launch';
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    await send(`& ${quote(binary)} --cwd ${quote(workspace)} --max-retries 0\r`);
    await wait(() => patterns.starts.test(visible()), 'Native TUI composer did not appear', 25_000);
    assert.equal(result.modelRequests, 0, 'Startup may read the catalog without submitting a turn');
    result.phases.nativeTuiComposer = true;

    phase = 'synthetic-turn';
    await send(message + '\r');
    await wait(() => richReplyVisible() && patterns.starts.test(visible()), 'Controlled TUI answer unavailable', 20_000);
    result.phases.syntheticTurn = true;

    async function verifyCopy(input, notice = patterns.copied) {
      assert.equal((await clipboard('set', sentinel)).stdout.trim(), 'OWNED_CLIPBOARD_SEEDED');
      assert.equal((await clipboard('match', sentinel)).stdout.trim(), 'OWNED_CLIPBOARD_MATCHED');
      await send(input);
      await wait(async () => (await clipboard('match', reply).catch(() => null))?.stdout.trim() === 'OWNED_CLIPBOARD_MATCHED',
        'The isolated native clipboard did not contain the exact Unicode reply');
      await wait(() => notice.test(visible()), 'Native copy did not acknowledge the successful clipboard write');
    }
    phase = 'command-copy';
    await verifyCopy('/copy\r');
    result.phases.nativeUnicodeClipboard = true;
    phase = 'ctrl-o';
    await verifyCopy('\x0f');
    result.phases.ctrlOCopiedUnicode = true;
    if (unicode) {
      phase = 'unicode-draft';
      await send(draft);
      await wait(() => visible().includes(draft), 'Unicode draft did not appear');
      result.phases.unicodeRequestAndDraft = true;
    }
    phase = 'f8-outline';
    await send('\x1b[19~');
    await wait(() => patterns.outline.test(visible()), 'F8 did not open the conversation outline');
    await send('\x1b');
    await wait(() => !patterns.outline.test(visible()), 'Escape did not close the conversation outline');
    result.phases.f8OutlineAndEscape = true;
    phase = 'f9-copy-view';
    await send('\x1b[20~');
    await wait(() => patterns.copyView.test(visible()), 'F9 did not open the fixed copy view');
    if (resizeCopy) {
      phase = 'resize-copy';
      await resize(73, 24);
      await send('\x01');
      await verifyCopy('\x03', /Copied source text/);
      await resize(columns, rows);
      await wait(() => patterns.copyView.test(visible()), 'Resizing lost the fixed copy view');
      result.phases.resizeSelectAllAndCopy = true;
    }
    await send('\x1b');
    await wait(() => !patterns.copyView.test(visible()), 'Escape did not close the fixed copy view');
    result.phases.f9CopyViewAndEscape = true;
    if (unicode) {
      phase = 'draft-restore';
      await wait(() => visible().includes(draft), 'Closing F9 did not restore the Unicode draft');
      await send('\x15');
      await wait(() => !visible().includes(draft) && patterns.starts.test(visible()), 'Ctrl+U did not clear the draft');
      result.phases.unicodeDraftRestoredAndCleared = true;
    }
    phase = 'alt-r';
    await wait(() => richReplyVisible() && patterns.starts.test(visible()), 'Rich transcript did not return after Escape');
    await send('\x1br');
    await wait(() => visible().includes(replyText + ' **' + marker + '**'), 'Alt+R did not reveal the literal Markdown');
    result.phases.altRRevealedMarkdown = true;
    await send('\x1br');
    await wait(richReplyVisible, 'Alt+R did not restore rich Markdown');
    result.phases.altRToggledRawMode = true;
    phase = 'ctrl-c';
    await send('\x03');
    await wait(() => patterns.quit.test(visible()), 'Ctrl+C did not show the first-press quit hint');
    result.phases.ctrlCIdleQuitHint = true;
    phase = 'native-terminal-close';
    await Promise.all([...outgoing]);
    await rpc('terminal/close', { session_id: terminalId });
    terminalId = undefined;
    await wait(async () => (await rpc('terminal/list')).sessions.length === 0, 'Owned Native terminal was not removed');
    result.phases.ownedTerminalClosed = true;
    assert.equal(result.modelRequests, 1);
    result.passed = true;
  } catch (error) {
    result.failure = { phase, message: String(error.message).split('\n', 1)[0].slice(0, 220) };
  } finally {
    terminal.dispose();
    try {
      if (child) {
        child.stdin.end();
        try { await waitForStdioChildClose(child, 10_000, 'owned Windows Native'); }
        finally { if (child.exitCode === null) child.kill(); client?.closeReader(); }
      }
    } finally {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.env.KCODER_E2E_ORDINARY_ROOT;
  assert.equal(process.platform, 'win32');
  assert.match(root, ownedRoot);
  const owned = await lstat(root);
  assert.ok(owned.isDirectory() && !owned.isSymbolicLink());
  const result = await runWindowsOwnedTuiClipboard(root).catch(error => ({ passed: false,
    failure: { phase: 'ownership-or-cleanup', message: String(error.message).split('\n', 1)[0].slice(0, 220) },
    physicalAltGr: 'not-exercised' }));
  await writeFile(join(root, 'actor-result.json'), JSON.stringify(result), { flag: 'wx' });
  if (!result.passed) process.exitCode = 1;
}
