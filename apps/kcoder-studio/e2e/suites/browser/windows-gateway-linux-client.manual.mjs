import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startChromium } from '../../harness/chromium.mjs';
import { closeRpcAndWait, initializeRpc, isTurnCompletion, openPageGatewayRpc } from '../../harness/rpc.mjs';
import { runE2E } from '../../harness/run-context.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.env.KCODER_E2E_WINDOWS_GATEWAY_LINUX_CLIENT, '1');
let handoff;
try {
  handoff = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  throw new Error('Expected a valid private Gateway handoff on stdin');
}
const { port, loginToken, workspace } = handoff;
assert.ok(Number.isSafeInteger(port) && port > 1024 && port <= 65_535);
assert.ok(typeof loginToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(loginToken), 'Expected an ephemeral Gateway fixture token');
assert.ok(/^D:\\kcoder-installer-[a-f0-9-]{36}\\fixture\\state\\workspace$/i.test(workspace));
const baseUrl = `http://127.0.0.1:${port}`;
const gateway = { baseUrl, wsUrl: `ws://127.0.0.1:${port}` };

function checkWinPath(path) {
  assert.equal(typeof path, 'string');
  const normalize = value => value.replace(/^\\\\\?\\/, '').replaceAll('/', '\\').toLowerCase();
  assert.ok(normalize(path) === normalize(workspace), 'The native thread workspace must be the owned Windows directory');
}

await runE2E(import.meta.url, {
  testId: 'windows-gateway-linux-client-manual',
  tier: 'diagnostic',
  modelPolicy: 'Real Linux Chromium and Windows Gateway with controlled loopback SSE for native Windows file tools. No external model calls.',
}, async context => {
  context.registerSecret(loginToken);
  const chromium = await startChromium(context, { label: 'linux-browser', headless: true });
  const page = await chromium.newPersistentPage();
  const locked = await page.request.get(baseUrl, { maxRedirects: 0 });
  assert.equal(locked.status(), 401, 'An unauthenticated API client must be rejected');
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const login = page.locator('#gateway-login');
  await login.locator('input[name="token"]').fill(loginToken);
  await Promise.all([page.waitForURL(`${baseUrl}/`), login.locator('button[type="submit"]').click()]);
  const started = performance.now();
  const first = await openPageGatewayRpc(context, page, gateway, 'Linux initial Gateway session');
  const initial = await initializeRpc(first, 'linux-windows-cross-host');
  assert.equal(initial.serverInfo.name, 'kcoder-app-server');
  first.socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }));
  const { thread } = await first.request('thread/start', { cwd: workspace });
  checkWinPath(thread.cwd);
  assert.match(thread.id, /^[a-zA-Z0-9_-]+$/);

  async function runTurn(rpc, prompt, marker) {
    const { turn } = await rpc.request('turn/start', {
      threadId: thread.id, clientMessageId: randomUUID(), input: [{ type: 'text', text: prompt }],
    });
    const done = await rpc.waitFor(frame => isTurnCompletion(frame, thread.id, turn.id), 60_000, 'Original Windows thread completion');
    assert.equal(done.params.turn.status, 'completed');
    const stored = await rpc.request('thread/read', { threadId: thread.id });
    assert.equal(stored.thread.id, thread.id);
    assert.ok(stored.messages.some(message => message.role === 'assistant' && message.content.includes(marker)),
      'The persisted transcript must include the reply after the native tool call');
  }

  await runTurn(first, 'CROSS_HOST_WRITE', 'CROSS_HOST_WRITE_CONFIRMED');
  await closeRpcAndWait(first, 'first Linux connection');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const second = await openPageGatewayRpc(context, page, gateway, 'Linux reconnected Gateway session');
  await initializeRpc(second, 'linux-windows-cross-host-reconnected');
  second.socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }));
  const original = await second.request('thread/resume', { threadId: thread.id });
  assert.equal(original.thread.id, thread.id);
  checkWinPath(original.thread.cwd);
  await runTurn(second, 'CROSS_HOST_READ', 'CROSS_HOST_READ_CONFIRMED');
  await closeRpcAndWait(second, 'second Linux connection');
  return {
    authenticatedChromium: true, crossHostGatewayRpc: true, ownedWindowsWorkspace: true,
    syntheticWriteAndRead: true, preservedOriginalThreadId: true, transcriptPersisted: true,
    elapsedMs: Math.round(performance.now() - started),
  };
});
