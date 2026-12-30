import assert from 'node:assert/strict';
import test from 'node:test';
import { createServerInventoryRoutes } from './server-inventory-routes.js';
import { createRuntimeServerInventory } from './server-runtime-inventory.mjs';

function fixture(overrides = {}) {
  const state = { servers: [{ id: 'local' }], calls: [], sameOrigin: true, body: '{}' };
  const response = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } };
  const session = { allowedServerIds: new Set(['local']) };
  const route = createServerInventoryRoutes({
    getServers: () => state.servers,
    sshConnections: { list: async () => [], upsert: async profile => { state.calls.push(profile); return profile; } },
    jsonResponse: (res, status, body) => { res.status = status; res.body = body; },
    requireSameOriginMutation: () => state.sameOrigin,
    requestBody: async (_request, limit) => { assert.equal(limit, 32 * 1024); return state.body; },
    requestLoginOwner: () => 'owner',
    publicServerInventory: (scope, owner) => ({ servers: state.servers.filter(target => scope.allowedServerIds.has(target.id)), owner }),
    serverHealthScopeKey: (target, owner) => `${target.id}:${owner}`,
    probeServerHealthBounded: async (targets, owner) => { state.calls.push({ targets, owner }); return []; },
    respondWithServerStatusSnapshot: async options => { state.snapshot = options; },
    loginContexts: { identity: (owner, id) => ({ owner, id }) },
    gatewayRuntimeVersion: 'fixture',
    ...overrides,
  });
  return { state, response, session, route };
}

test('SSH catalog management checks current full access and same-origin authority before mutation', async () => {
  const { state, response, session, route } = fixture();
  state.servers.push({ id: 'peer' });
  assert.equal(await route({ method: 'GET' }, response, '/api/ssh-connections', session), true);
  assert.equal(response.status, 403);
  session.allowedServerIds.add('peer');
  state.sameOrigin = false;
  await route({ method: 'PUT' }, response, '/api/ssh-connections/remote', session);
  assert.equal(response.status, 403);
  assert.deepEqual(state.calls, []);
  state.sameOrigin = true;
  state.body = JSON.stringify({ id: 'other' });
  await route({ method: 'PUT' }, response, '/api/ssh-connections/remote', session);
  assert.equal(response.status, 400);
  assert.deepEqual(state.calls, []);
  state.body = JSON.stringify({ id: 'remote' });
  await route({ method: 'PUT' }, response, '/api/ssh-connections/remote', session);
  assert.equal(response.status, 200);
  assert.deepEqual(state.calls, [{ id: 'remote' }]);
});

test('public catalog retains request scope, no-store headers and unrelated-route fallthrough', async () => {
  const { state, response, session, route } = fixture();
  state.servers.push({ id: 'peer' });
  assert.equal(await route({ method: 'GET' }, response, '/api/servers', session), true);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(response.body), { servers: [{ id: 'local' }], owner: 'owner' });
  assert.equal(await route({ method: 'POST' }, response, '/api/servers', session), false);
  assert.equal(await route({ method: 'GET' }, response, '/api/other', session), false);
});

test('status captures the authorized targets and scope before probing and retains live identity callbacks', async () => {
  const { state, response, session, route } = fixture();
  state.servers = [{ id: 'local', security: {} }, { id: 'peer' }];
  await route({ method: 'GET' }, response, '/api/servers/status', session);
  assert.deepEqual(state.calls, [{ targets: [state.servers[0]], owner: 'owner' }]);
  assert.equal(state.snapshot.statusScopes.get('local'), 'local:owner');
  assert.equal(state.snapshot.currentScopeFor(state.servers[0]), 'local:owner');
  assert.deepEqual(state.snapshot.accountIdentityFor('local'), { owner: 'owner', id: 'local' });
  assert.equal(state.snapshot.gatewayRuntimeVersion, 'fixture');
});

test('a targeted directory read preserves the owner and ordinary and mobile catalog limits', async () => {
  const { publicServerInventory } = createRuntimeServerInventory({
    getServers: () => state.servers, publicServer: ({ id }) => ({ id }),
    targetSignature: target => target.id, observationIdentity: value => value, authorityIdFor: () => 'authority',
    loginContexts: { identity: owner => owner === 'owner' ? { principalId: 'current' } : null, generation: () => 3 },
    getBrokers: () => Array.from({ length: 100 }, (_, i) => ({
      serverId: 'peer', targetId: 'peer', agentMessageTargetSignature: 'peer',
      loginOwner: 'owner', agentMessageAccountGeneration: 3, child: { exitCode: null, signalCode: null },
      initializeResponse: { result: { cwd: `/native/dir-${i}` } },
    })),
  });
  const { state, response, session, route } = fixture({ publicServerInventory });
  state.servers.push({ id: 'peer', security: {}, transport: 'ssh' });
  session.allowedServerIds.add('peer');
  const get = query => route({ method: 'GET', url: '/api/servers' + query }, response, '/api/servers', session);
  await get('?workspaceHintsFor=peer');
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const scoped = JSON.parse(response.body);
  assert.equal(scoped.workspaceHintsFor, 'peer');
  assert.deepEqual(scoped.servers.map(target => target.id), ['peer']);
  assert.equal(scoped.servers[0].workspaceHints.paths.length, 100);
  for (const deviceId of [undefined, 'mobile']) {
    session.deviceId = deviceId;
    await get('');
    const regular = JSON.parse(response.body);
    assert.deepEqual(regular.servers.map(target => target.id), ['local', 'peer']);
    assert.equal(regular.workspaceHintsFor, undefined);
    assert.equal(regular.servers[1].workspaceHints.paths.length, 64);
    assert.equal(regular.servers[1].workspaceHints.truncated, true);
  }
  await get('?workspaceHintsFor=peer');
  assert.equal(response.status, 403);
});

test('bad selectors, missing targets and unauthorized targets disclose no directory or login data', async () => {
  let calls = 0;
  const { state, response, session, route } = fixture({ publicServerInventory: () => {
    calls++;
    return { servers: [] };
  } });
  state.servers.push({ id: 'private' });
  const get = query => route({ method: 'GET', url: '/api/servers?' + query }, response, '/api/servers', session);
  for (const query of ['workspaceHintsFor', 'workspaceHintsFor=', 'workspaceHintsFor=../private',
    'workspaceHintsFor=local%00', 'workspaceHintsFor=local&workspaceHintsFor=local',
    'workspaceHintsFor=local&%77orkspaceHintsFor=private', 'workspaceHintsFor=local&limit=999',
    'workspaceHintsFor=' + 'a'.repeat(65)]) {
    await get(query);
    assert.equal(response.status, 400);
    assert.doesNotMatch(JSON.stringify(response.body), /local|private|owner/);
  }
  await get('workspaceHintsFor=private');
  assert.equal(response.status, 403);
  const forbidden = response.body;
  session.allowedServerIds.add('removed');
  await get('workspaceHintsFor=removed');
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, forbidden);
  assert.equal(calls, 0);
  await get('workspaceHintsFor=local');
  assert.equal(response.status, 403);
  assert.equal(calls, 1);
  assert.deepEqual(response.body, forbidden);
});

test('expanded inventory does not bypass the configuration publication fence', async () => {
  const { response, session, route } = fixture({ publicServerInventory: () => {
    throw Object.assign(new Error('private detail'), { code: 'CONFIG_FILE_PUBLISH_UNCONFIRMED' });
  } });
  await route({ method: 'GET', url: '/api/servers?workspaceHintsFor=local' }, response, '/api/servers', session);
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'CONFIG_FILE_PUBLISH_UNCONFIRMED');
  assert.doesNotMatch(JSON.stringify(response.body), /private detail/);
});
