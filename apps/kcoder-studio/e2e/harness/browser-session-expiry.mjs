import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { startApprovalModelFixture } from './approval-model.mjs';
import { startChromium } from './chromium.mjs';
import { startGateway } from './gateway.mjs';
import { startGatewayPrefixMountProxy } from './gateway-prefix-mount-proxy.mjs';
import { assertRendererBuildFresh } from './renderer-build.mjs';
import { requireExecutable, waitFor } from './run-context.mjs';
import { materializeWorkspace } from './workspace-fixture.mjs';

const ttlMs = 24_000;
const prompts = ['OWNED_BROWSER_TTL_A', 'OWNED_BROWSER_TTL_B'];
const responses = ['OWNED_SESSION_REPLY_A', 'OWNED_SESSION_REPLY_B'];

export async function runBrowserSessionExpiry(context) {
  await assertRendererBuildFresh();
  const binary = await requireExecutable(process.env.KCODER_E2E_KCODER_BIN, 'owned Native');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(binary)) digest.update(chunk);
  assert.equal(digest.digest('hex'), process.env.KCODER_E2E_KCODER_BIN_SHA256);
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'browser-expiry' });
  const model = await startApprovalModelFixture(context, {
    textOnly: true, textOnlyResponse: ({ requestNumber }) => responses[requestNumber - 1] ?? 'EXTRA_REQUEST',
  });
  const home = context.pathInState('home');
  const profile = context.pathInState('config');
  const data = context.pathInState('gateway-data');
  const temporary = context.pathInState('temporary');
  for (const path of [home, profile, data, temporary]) await mkdir(path, { mode: 0o700, recursive: true });
  await context.writeStateJson('config/settings.json', {
    active_provider: 'fixture', credential_store: 'file', max_retries: 0,
    session_memory: { enabled: false }, auto_memory_enabled: false, auto_tool_memory_enabled: false,
    integrations: { connectivity: { enabled: false }, office: { enabled: false } },
    providers: { fixture: { api_format: 'openai_chat_completions', authentication: { mode: 'none' },
      endpoint: model.baseUrl, no_proxy: true, discover_models: false, default_model: 'fixture',
      context_window_tokens: 64000, output_headroom_tokens: 1024, max_output_tokens: 1024 } },
  });
  const proxy = context.variantId === 'browser-expiry-task-prefix'
    ? await startGatewayPrefixMountProxy(context, { label: 'owned-ttl-prefix', prefix: '/g/auth-test' }) : null;
  const launch = (label, previous) => startGateway(context, {
    label, workspace, auth: true, authToken: previous?.authToken, port: previous?.port, kcoderBin: binary,
    env: { HOME: home, USERPROFILE: home, TMPDIR: temporary, TEMP: temporary, TMP: temporary,
      KCODER_HOME: profile, KCODER_CONFIG_DIR: profile, KCODER_STUDIO_DATA_DIR: data,
      ...(proxy ? { KCODER_STUDIO_PUBLIC_ORIGINS: proxy.origin, KCODER_STUDIO_PUBLIC_ACCESS_URL: proxy.publicAccessUrl } : {}),
      KCODER_STUDIO_AUTH_SESSION_TTL_MS: String(ttlMs), KCODER_STUDIO_RENDERER_MODE: 'static', KCODER_STUDIO_P2P: '0' },
  });

  let gateway = await launch('browser-ttl-initial');
  proxy?.setGateway(gateway);
  const origin = proxy?.origin ?? gateway.baseUrl;
  const prefix = proxy?.prefix ?? '';
  const base = origin + prefix;
  const browser = await startChromium(context, { label: 'owned-ttl-chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  context.addCleanup('close owned expiry page', () => page.close());
  page.setDefaultTimeout(12_000);
  const starts = [], resumes = [];
  let unexpectedOrigin = false;
  page.on('websocket', socket => {
    const endpoint = new URL(socket.url());
    if (endpoint.origin !== origin.replace(/^http:/, 'ws:') || !endpoint.pathname.startsWith(prefix + '/')) { unexpectedOrigin = true; return; }
    const target = endpoint.searchParams.get('server');
    const directory = endpoint.searchParams.get('workspace');
    socket.on('framesent', frame => {
      let request;
      try { request = JSON.parse(String(frame.payload)); } catch { return; }
      const record = { target, directory, thread: request.params?.threadId, message: request.params?.clientMessageId };
      if (request.method === 'turn/start') starts.push(record);
      if (request.method === 'thread/resume') resumes.push(record);
    });
  });
  const check = { ttlMs, mounted: Boolean(proxy), stages: [], logins: 0, unauthorizedChecks: 0, restores: 0, loginResponses: [] };
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin !== origin || !url.pathname.startsWith(prefix + '/')) return;
    const pathname = url.pathname.slice(prefix.length);
    if (['/login', '/logout'].includes(pathname) && check.loginResponses.length < 20)
      check.loginResponses.push({ endpoint: pathname.slice(1), method: response.request().method(), status: response.status() });
    if (pathname === '/logout' && response.request().method() === 'POST') {
      const sentOrigin = response.request().headers().origin;
      check.logoutOrigin = sentOrigin === origin ? 'same' : sentOrigin === 'null' ? 'null' : 'other';
    }
  });
  const begin = Date.now();
  let phase = 'start', loginAt, taskUrl, taskId;
  const stage = value => {
    phase = value;
    check.stages.push({ phase, elapsedMs: Date.now() - begin, sent: starts.length, posts: model.requests.length });
  };
  const sessionPresent = async () => {
    const cookies = await page.context().cookies(base + '/');
    for (const value of cookies) context.registerSecret(value.value);
    const sessions = cookies.filter(value => value.name === 'kcoder_studio_session');
    assert.ok(sessions.length <= 1);
    if (!sessions.length) return false;
    assert.ok(sessions[0].httpOnly && sessions[0].sameSite === 'Strict' && sessions[0].path === prefix + '/');
    return true;
  };
  const assertPosts = count => {
    assert.equal(starts.length, count);
    assert.equal(model.requests.length, count);
    assert.ok(!unexpectedOrigin);
  };
  const login = async () => {
    const input = page.locator('input[name="token"]');
    await input.waitFor();
    assert.ok(new URL(page.url()).origin === origin);
    loginAt = Date.now();
    await input.fill(gateway.authToken);
    await Promise.all([
      page.waitForURL(url => url.origin === origin && url.pathname !== prefix + '/login'),
      page.locator('button[type="submit"]').click(),
    ]);
    await page.getByTestId('chat-message-input').waitFor();
    assert.ok(await sessionPresent());
    check.logins++;
  };
  const sameTask = () => {
    const url = new URL(page.url());
    return url.origin === origin && url.pathname === prefix + '/runtime-tasks' &&
      url.searchParams.get('taskId') === taskId && url.searchParams.get('deviceId') === 'local';
  };
  const restored = async count => {
    await waitFor(sameTask, 10_000, 'original task route');
    for (let index = 0; index < count; index++) {
      for (const [id, text] of [['message-user', prompts[index]], ['message-assistant', responses[index]]]) {
        const message = page.getByTestId(id).filter({ hasText: text });
        await message.waitFor();
        assert.equal(await message.count(), 1);
      }
    }
    assertPosts(count);
    check.restores++;
  };
  const send = async index => {
    assertPosts(index);
    await page.getByTestId('chat-message-input').fill(prompts[index]);
    await page.getByTestId('send-message-button').click();
    await page.getByTestId('message-assistant').filter({ hasText: responses[index] }).waitFor();
    assertPosts(index + 1);
    assert.equal(starts[index].target, 'local');
    assert.ok(starts[index].thread && starts[index].message);
  };
  const denied = async () => {
    const sessionStillStored = await sessionPresent();
    // The login document disallows outgoing fetches. Use the same browser
    // context's request client to verify HTTP denial without changing its CSP.
    const response = await page.request.get(base + '/api/servers', { maxRedirects: 0 });
    check.lastAccessCheck = { sessionStillStored, status: response.status(), loginFormError: await page.getByRole('alert').isVisible() };
    try { assert.equal(response.status(), 401); assert.ok(!sessionStillStored); }
    finally { await response.dispose(); }
    check.unauthorizedChecks++;
  };
  try {
    stage('login-initial');
    await page.goto(base + '/');
    await login();
    stage('send-initial');
    await send(0);
    taskId = 'kcoder:local:' + starts[0].thread;
    await waitFor(sameTask, 8000, 'first task route');
    taskUrl = page.url();
    stage('refresh');
    await page.reload();
    await restored(1);

    // Clean shutdown of this single owned Gateway, retaining its own storage and origin.
    stage('restart');
    await page.goto('about:blank');
    await context.stopOwned('browser-ttl-initial');
    const previous = gateway;
    gateway = await launch('browser-ttl-restarted', previous);
    assert.equal(gateway.port, previous.port);
    await page.goto(taskUrl);
    await restored(1);
    assert.ok(await sessionPresent());
    check.beforeExpiryMs = Date.now() - loginAt;
    assert.ok(check.beforeExpiryMs < ttlMs);

    stage('expire');
    await waitFor(async () => !await sessionPresent(), ttlMs + 2500, 'browser cookie expiry', 125, context.abortSignal);
    check.observedExpiryMs = Date.now() - loginAt;
    // A socket expiry may already be navigating to the deep-link login page.
    await page.waitForURL(url => url.pathname === prefix + '/login', { timeout: 1800 }).catch(() => {});
    check.expiryRedirected = new URL(page.url()).pathname === prefix + '/login';
    if (!check.expiryRedirected) await page.goto(taskUrl);
    await page.locator('input[name="token"]').waitFor();
    stage('expired-access');
    await denied();
    assertPosts(1);
    stage('relogin-expired');
    await login();
    await restored(1);
    stage('send-follow-up');
    await send(1);
    assert.ok(starts[1].thread === starts[0].thread && starts[1].directory === starts[0].directory);
    assert.ok(starts[1].message !== starts[0].message);
    assert.ok(JSON.stringify(model.requests[1].messages).includes(prompts[0]));
    await restored(2);

    stage('logout');
    await page.getByTestId('settings-button').click();
    await page.getByTestId('logout-menu-button').click();
    await page.locator('input[name="token"]').waitFor();
    stage('logout-access');
    await denied();
    assert.ok(new URL(page.url()).origin === origin && new URL(page.url()).pathname === prefix + '/login');
    check.logoutAtLogin = true;
    assert.equal(check.logoutOrigin, 'same');
    assert.equal(check.loginResponses.filter(item => item.endpoint === 'logout' && item.status === 303).length, 1);
    stage('relogin-logout');
    await page.goto(taskUrl);
    await login();
    await restored(2);
    assert.ok(resumes.length >= 3 && resumes.every(item => item.target === 'local' &&
      item.thread === starts[0].thread && item.directory === starts[0].directory));
    stage('replay-guard');
    await page.waitForTimeout(1600);
    await restored(2);
    assert.equal(check.logins, 3);
    assert.equal(check.unauthorizedChecks, 2);
    stage('complete');
    return { ...check, sameWorkspaceAndThread: true, resumeCount: resumes.length, distinctSubmissions: true,
      noReplay: true, sends: starts.length, posts: model.requests.length };
  } catch (error) {
    await context.writeArtifactJson('expiry-checks.json', { ...check, phase,
      observedSends: starts.length, posts: model.requests.length, resumeCount: resumes.length,
      onLogin: new URL(page.url()).pathname === prefix + '/login', sameTask: sameTask(), unexpectedOrigin,
      reason: error?.name === 'TimeoutError' ? 'timeout' : error?.code === 'ERR_ASSERTION' ? 'assertion' : 'unconfirmed' });
    throw new Error('Browser session verification did not complete at ' + phase);
  }
}
