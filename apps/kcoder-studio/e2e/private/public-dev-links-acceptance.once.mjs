import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startChromium } from '../harness/chromium.mjs';
import { repoRoot, runE2E, waitFor } from '../harness/run-context.mjs';

if (process.env.KCODER_E2E_PUBLIC_DEV_LINKS !== '1') throw new Error('Explicit public dev acceptance is required');
process.umask(0o077);
await runE2E(import.meta.url, {
  testId: 'public-dev-mobile-workspace-connection', tier: 'manual-live', retainSuccessEvidence: true,
  modelPolicy: 'User-authorized existing dev deployment; isolated Chromium contexts, real HTTPS/login/UI reads; no turns, model calls, personal history opens or configuration changes',
}, async context => {
  const state = resolve(repoRoot, 'target/worktree/dev/target/studio');
  const launch = JSON.parse(await readFile(resolve(state, 'launch.json'), 'utf8'));
  const browser = await startChromium(context, { label: 'public-dev-links', headless: true, noSandbox: true });
  let ownedMobileAccessToken;
  const evidence = { cleanup: [] };
    let cookie;
    try {
      let saved = (await readFile(resolve(state, 'studio-login-url.txt'), 'utf8')).trim();
      const login = async link => {
        const code = new URLSearchParams(new URL(link).hash.slice(1)).get('code');
        context.registerSecret(code);
        return fetch(launch.publicGateway + '/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ticket: code }), signal: AbortSignal.timeout(10_000) });
      };
      let response = await login(saved);
      if (response.status === 401) {
        await waitFor(async () => (await readFile(resolve(state, 'studio-login-url.txt'), 'utf8')).trim() !== saved, 125_000, 'fresh login ticket');
        saved = (await readFile(resolve(state, 'studio-login-url.txt'), 'utf8')).trim();
        response = await login(saved);
      }
      assert.equal(response.status, 303, 'Owned diagnostic login');
      cookie = response.headers.get('set-cookie').split(';')[0];
      context.registerSecret(cookie); context.registerSecret(cookie.slice(cookie.indexOf('=') + 1));
      const pairing = await (await fetch(launch.publicGateway + '/api/mobile/pairing', { headers: { cookie }, signal: AbortSignal.timeout(10_000) })).json();
      context.registerSecret(pairing.token); context.registerSecret(pairing.webToken);
      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const equals = cookie.indexOf('=');
      await mobile.context().addCookies([{ name: cookie.slice(0, equals), value: cookie.slice(equals + 1), url: new URL(launch.publicGateway).origin, httpOnly: true, secure: true, sameSite: 'Lax' }]);
      await mobile.addInitScript(() => {
        const NativePeer = globalThis.RTCPeerConnection;
        globalThis.__kcoderDiagnosticPeers = [];
        if (NativePeer) globalThis.RTCPeerConnection = new Proxy(NativePeer, { construct(target, args) {
          const peer = Reflect.construct(target, args); globalThis.__kcoderDiagnosticPeers.push(peer); return peer;
        } });
      });
      const rpcEvents = [];
      mobile.on('websocket', socket => {
        const methods = new Map();
        socket.on('framesent', frame => { try { const d = JSON.parse(String(frame.payload)); if (d.id !== undefined) methods.set(d.id, d.method); } catch {} });
        socket.on('framereceived', frame => { try { const d = JSON.parse(String(frame.payload)); if (d.id !== undefined) rpcEvents.push({ method: methods.get(d.id), ...(d.error ? { error: context.redactValue(d.error) } : { success: true }) }); } catch {} });
      });
      const pairLink = new URL(launch.publicMobile + 'connect');
      pairLink.searchParams.set('gateway', launch.publicGateway); pairLink.searchParams.set('gatewayId', new URL(launch.publicGateway).pathname.split('/').pop());
      pairLink.hash = new URLSearchParams({ token: pairing.webToken ?? pairing.token }).toString();
      const grant = mobile.waitForResponse(r => new URL(r.url()).pathname.endsWith('/api/mobile/session') && r.request().method() === 'POST' && r.status() === 200, { timeout: 120_000 }).then(async r => {
        const v = await r.json(); ownedMobileAccessToken = v.accessToken;
        context.registerSecret(v.accessToken); context.registerSecret(v.refreshToken); context.registerSecret(v.rpcToken);
      });
      void grant.catch(() => {});
      await mobile.goto(pairLink.href, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await grant;
      await mobile.locator('[data-testid^="new-workspace-"]').first().click({ timeout: 60_000 });
      await mobile.getByTestId('draft-model-selector').waitFor({ timeout: 45_000 });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline && !await mobile.getByTestId('draft-model-selector').isEnabled()) await mobile.waitForTimeout(500);
      evidence.draft = await mobile.evaluate(() => ({ title: document.querySelector('[data-testid="new-task-draft-title"]')?.textContent,
        expert: document.querySelector('[data-testid="composer-expert-selector"]')?.outerHTML,
        hints: [...document.querySelectorAll('[id^="react-native-web"], [role="alert"]')].map(el => el.textContent),
        modelDisabled: document.querySelector('[data-testid="draft-model-selector"]')?.getAttribute('aria-disabled') }));
      evidence.draft.connection = await mobile.evaluate(() => {
        const el = document.querySelector('[data-testid="composer-expert-selector"]');
        let fiber = el?.[Object.keys(el).find(key => key.startsWith('__reactFiber'))];
        const rows = [];
        while (fiber) {
          const props = fiber.memoizedProps;
          if (props && ('availabilityMessage' in props || 'accessibilityHint' in props)) rows.push({ component: fiber.type?.name, availability: props.availability, message: props.availabilityMessage, hint: props.accessibilityHint });
          fiber = fiber.return;
        }
        return rows;
      });
      evidence.draft.modelReady = await mobile.getByTestId('draft-model-selector').isEnabled();
      evidence.draft.rpcEvents = rpcEvents;
      evidence.draft.peerStates = await mobile.evaluate(() => (globalThis.__kcoderDiagnosticPeers ?? []).map(peer => peer.connectionState));
      await context.writeArtifactJson('draft.json', evidence.draft);
      const status = await fetch(launch.publicGateway + '/api/servers/status', { headers: { cookie }, signal: AbortSignal.timeout(10_000) });
      evidence.status = { status: status.status, ...(status.ok ? await status.json() : {}) };
      assert.equal(evidence.draft.modelReady, true, 'The actual public Mobile draft must initialize and enable model selection');
      return evidence;
    } finally {
      if (ownedMobileAccessToken) evidence.cleanup.push({ revoke: (await fetch(launch.gateway + '/api/mobile/session', { method: 'DELETE', headers: { authorization: 'Bearer ' + ownedMobileAccessToken }, signal: AbortSignal.timeout(10_000) })).status });
      if (cookie) evidence.cleanup.push({ logout: (await fetch(launch.publicGateway + '/logout', { method: 'POST', headers: { cookie }, redirect: 'manual', signal: AbortSignal.timeout(10_000) })).status });
      await context.writeArtifactJson('entry-checks.json', evidence); await browser.close();
    }
});
