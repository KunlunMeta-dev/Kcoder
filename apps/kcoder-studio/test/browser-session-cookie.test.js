import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserSessionCookies } from '../src/browser-session-cookie.js';
import { createGatewayLoginRoutes } from '../src/gateway-login-routes.mjs';

test('logout expires the original cookie at its issued path for a prefix mount and a public host', async () => {
  const cookies = createBrowserSessionCookies({ publicOrigins: new Set(['https://gateway.example']) });
  for (const [host, prefix, expected] of [['127.0.0.1:4186', '', '/'],
    ['127.0.0.1:4186', '/g/owned', '/g/owned/'], ['gateway.example', '/g/owned', '/']]) {
    const removed = [];
    const request = { method: 'POST', headers: { host, origin: 'https://' + host } };
    request.headers.cookie = cookies.header(request, 'owned', 120, prefix + '/').split(';')[0];
    const logout = createGatewayLoginRoutes({
      authRequired: true, cookies, cookiePath: () => prefix + '/',
      prefixedLocation: (_, path) => prefix + path, isAllowedOrigin: origin => origin === request.headers.origin,
      deleteSession: async id => { removed.push(id); },
    });
    const response = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end() {} };
    assert.equal(await logout(request, response, new URL('/logout', request.headers.origin)), true);
    assert.deepEqual(removed, ['owned']);
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, prefix + '/login');
    assert.equal(response.headers['set-cookie'], cookies.header(request, '', 0, expected));
  }
});

test('public HTTPS sessions reject parent-domain legacy cookies and keep __Host scope on issue and expiry', () => {
  const policy = createBrowserSessionCookies({ publicOrigins: new Set(['https://gateway.example']) });
  const request = { headers: { host: 'gateway.example', cookie: 'kcoder_studio_session=parent-forgery' } };
  assert.equal(policy.read(request), null);
  const issued = policy.header(request, 'private-session', 100, '/g/a/');
  assert.match(issued, /^__Host-kcoder_studio_session=private-session;/);
  assert.ok(issued.includes('Path=/;'));
  assert.ok(issued.endsWith('; Secure'));
  assert.ok(!issued.includes('Domain='));
  request.headers.cookie += '; __Host-kcoder_studio_session=real-session';
  assert.equal(policy.read(request), 'real-session');
  request.headers.cookie += '; __Host-kcoder_studio_session=ambiguous';
  assert.equal(policy.read(request), null);
  assert.ok(policy.header(request, '', 0).includes('Max-Age=0; Secure'));
  const local = { headers: { host: '127.0.0.1:4186', cookie: 'kcoder_studio_session=local-session' } };
  assert.equal(policy.read(local), 'local-session');
  assert.match(policy.header(local, 'local-session', 100), /^kcoder_studio_session=/);
});
