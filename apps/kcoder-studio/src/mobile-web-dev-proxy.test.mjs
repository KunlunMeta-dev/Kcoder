import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createMobileWebDevProxy } from './mobile-web-dev-proxy.js';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test('Mobile development uses the mounted bundle path and forwards no Gateway credentials', async t => {
  const requests = [];
  const upstream = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'metro=ignored' });
    response.end('<link rel="preload" href="/src/entry.ts.bundle?platform=web"><script src="/src/entry.ts.bundle?platform=web"></script><link href="/assets/styles.css" rel="stylesheet">');
  });
  const port = await listen(t, upstream);
  const gateway = createServer((request, response) => {
    void proxy.handle(request, response, new URL(request.url, 'http://localhost'));
  });
  const gatewayPort = await listen(t, gateway);
  const address = `http://127.0.0.1:${gatewayPort}`;
  const access = new URL(`${address}/g/dev`);
  const proxy = createMobileWebDevProxy({
    port: String(port), rendererMode: 'vite', publicAccessUrl: access,
    allowedOrigin: (origin, host) => origin === access.origin && host === access.host,
  });
  const headers = { host: access.host, origin: access.origin, cookie: 'kcoder_studio_session=private',
    authorization: 'Bearer private', 'x-kcoder-mobile-mount-proof': 'private' };
  const result = await fetch(`${address}/mobile/`, { headers });
  assert.equal(result.status, 200);
  assert.equal(await result.text(), '<link rel="preload" href="/g/dev/mobile/src/entry.ts.bundle?platform=web"><script src="/g/dev/mobile/src/entry.ts.bundle?platform=web"></script><link href="/g/dev/mobile/assets/styles.css" rel="stylesheet">');
  const csp = result.headers.get('content-security-policy');
  assert.match(csp, /form-action 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
  assert.match(csp, /connect-src 'self';/);
  assert.equal(result.headers.get('set-cookie'), null);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/');
  for (const key of ['cookie', 'authorization', 'x-kcoder-mobile-mount-proof']) assert.equal(requests[0].headers[key], undefined);
  const controls = await fetch(`${address}/mobile/open-editor`, { headers });
  assert.equal(controls.status, 404);
  const write = await fetch(`${address}/mobile/`, { headers, method: 'POST' });
  assert.equal(write.status, 405);
  const crossOrigin = await fetch(`${address}/mobile/`, { headers: { ...headers, origin: 'https://other.example' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(requests.length, 1);
  assert.equal(proxy.isUpgrade('/mobile/hot'), true);
  assert.equal(proxy.isUpgrade('/mobile/message'), true);
  assert.equal(proxy.isUpgrade('/hot'), false);
  assert.equal(proxy.isUpgrade('/mobile/inspector'), false);
});

test('Mobile development proxy requires Vite and a numeric loopback port', () => {
  assert.equal(createMobileWebDevProxy({ rendererMode: 'static' }), null);
  assert.throws(() => createMobileWebDevProxy({ port: '14175', rendererMode: 'static' }), /requires Vite/);
  assert.throws(() => createMobileWebDevProxy({ port: 'http://example.com:14175', rendererMode: 'vite' }), /loopback port/);
});

test('public Mobile entry loads without a desktop login and cannot select Metro internals', async t => {
  const requests = [];
  const upstream = createServer((request, response) => {
    requests.push({ path: request.url, headers: request.headers });
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<script src="/src/entry.ts.bundle?platform=web"></script>');
  });
  const port = await listen(t, upstream);
  const gateway = createServer(async (request, response) => {
    if (await proxy.handlePublic(request, response, new URL(request.url, 'http://localhost'))) return;
    response.writeHead(401); response.end();
  });
  const address = `http://127.0.0.1:${await listen(t, gateway)}`;
  const proxy = createMobileWebDevProxy({ port: String(port), rendererMode: 'vite',
    publicAccessUrl: new URL(`${address}/g/owned`), allowedOrigin: () => false });
  assert.equal((await fetch(`${address}/mobile/connect?gateway=${encodeURIComponent(address)}&token=legacy`)).status, 200);
  assert.equal(requests[0].path, `/connect?gateway=${encodeURIComponent(address)}`);
  assert.equal((await fetch(`${address}/mobile/src/entry.ts.bundle?platform=node&transform.routerRoot=../../private&custom=file`)).status, 200);
  assert.equal(requests[1].path, '/src/entry.ts.bundle?platform=web&dev=true&hot=false&transform.asyncRoutes=true&transform.baseUrl=%2Fg%2Fowned%2Fmobile&transform.routerRoot=src%2Fapp');
  assert.equal((await fetch(`${address}/mobile/assets/icon.png?unstable_path=../../private`)).status, 200);
  assert.equal(requests[2].path, '/assets/icon.png?platform=web');
  for (const path of ['/mobile/src/entry.ts.map', '/mobile/open-editor', '/mobile/hot', '/mobile/message',
    '/mobile/assets/private.env', '/mobile/assets/%252e%252e/settings.json', '/mobile/private.config.json', '/api/servers']) {
    assert.equal((await fetch(address + path)).status, 401, path);
  }
  assert.equal((await fetch(`${address}/mobile/connect`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${address}/mobile/connect`, { headers: { origin: 'https://other.example' } })).status, 403);
  assert.equal(requests.length, 3);
  assert.equal((await fetch(`${address}/mobile/settings/connection`)).status, 200);
  assert.equal(requests[3].path, '/+not-found');
  assert.equal((await fetch(`${address}/mobile/assets/?unstable_path=${encodeURIComponent('./../shared/assets/fonts/noto-sans-sc/NotoSansSC-Regular.otf')}`)).status, 200);
  assert.equal(requests[4].path, '/assets/?platform=web&unstable_path=..%2Fshared%2Fassets%2Ffonts%2Fnoto-sans-sc%2FNotoSansSC-Regular.otf');
  for (const value of ['../../private/key.otf', '../shared/settings.json', '/etc/private.json', '../shared/assets/%2e%2e/private.otf']) {
    assert.equal((await fetch(`${address}/mobile/assets/?unstable_path=${encodeURIComponent(value)}`)).status, 401);
  }
  assert.equal(requests.length, 5);
  for (const [path, expected] of [
    ['/h/https---49.234.36.54-8451-demo-1', '/h/https---49.234.36.54-8451-demo-1'],
    ['/h/opaque.id/new', '/h/opaque.id/new'],
    ['/h/profile/task/local/thread.with.dot', '/h/profile/task/local/thread.with.dot'],
    ['/favicon.ico', '/favicon.ico?platform=web'],
  ]) {
    assert.equal((await fetch(`${address}/mobile${path}`)).status, 200, path);
    assert.equal(requests.at(-1).path, expected);
  }
  assert.equal(requests.length, 9);
});
