import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileDeviceAuth, prepareMobileDeviceAuthForUpgrade, writePrivateLedger } from './mobile-device-auth.js';
import { localRetentionRoute } from './retention-device-revocation.js';

const fixture = async (t, maximumDevices, extra = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'kcoder-mobile-device-fifo-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory, identity: 'fifo-test-identity', maximumDevices, ...extra };
  return { directory, options, auth: createMobileDeviceAuth(options) };
};

test('a colliding temporary ledger is never removed or overwritten', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kcoder-ledger-collision-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ledger = join(directory, 'devices.json');
  const id = '9f7f8e23-4c47-4b08-8df9-9e2150a63da0';
  const temporary = `${ledger}.${id}.tmp`;
  await writeFile(ledger, 'original ledger');
  await writeFile(temporary, 'existing temporary file');
  await assert.rejects(writePrivateLedger(ledger, directory, 'new ledger', { makeId: () => id }), { code: 'EEXIST' });
  assert.equal(await readFile(temporary, 'utf8'), 'existing temporary file');
  assert.equal(await readFile(ledger, 'utf8'), 'original ledger');
});

test('public policy stops legacy native refresh but preserves its authorization and scoped Web refresh', async t => {
  const { auth, options } = await fixture(t, 4);
  const { token, webToken } = await auth.getPairingCredential();
  assert.notEqual(token, webToken);
  assert.equal(await auth.matchesPairingCredential(token, 'mobileWeb'), false);
  assert.equal(await auth.matchesPairingCredential(webToken, 'mobileWeb'), true);
  const native = await auth.pair('legacy');
  const { grant: web } = await auth.pairWithEviction('browser', 'mobileWeb');
  const restarted = createMobileDeviceAuth(options);
  const allowWeb = surface => surface === 'mobileWeb';
  await assert.rejects(restarted.refresh(native.refreshToken, 'native-refresh-blocked-01', allowWeb), { status: 403 });
  assert.equal((await restarted.refresh(web.refreshToken, 'web-refresh-allowed-01', allowWeb)).surface, 'mobileWeb');
  assert.equal((await restarted.refresh(native.refreshToken, 'native-refresh-allowed-01')).surface, 'mobileApp');
});

for (const version of [0, 3, '2']) test(`unsupported device authorization format ${version} is never reset`, async t => {
  const { directory, auth, options } = await fixture(t, 2);
  await auth.pair('retained');
  const path = join(directory, 'mobile-device-auth', 'devices.json');
  const original = JSON.parse(await readFile(path, 'utf8'));
  original.version = version;
  const bytes = JSON.stringify(original);
  await writeFile(path, bytes);
  await assert.rejects(createMobileDeviceAuth(options).list(), /Invalid mobile authorization store/);
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('installer repairs an empty device ledger with a bad version marker and retains its original bytes', async t => {
  const { directory, auth, options } = await fixture(t, 2);
  const sessions = await auth.browserSessions();
  const previousCookie = 'previous-browser-cookie-value-'.repeat(2);
  await sessions.save(previousCookie, { browserAdmin: true, expiresAt: Date.now() + 60000, allowedServerIds: new Set(['owned-local']) });
  const writer = { version: 1, id: randomUUID(), nonce: 'a'.repeat(64), destination: 'https://example.invalid/' };
  await auth.experienceWriterStore().update(() => writer);
  const ledger = join(directory, 'mobile-device-auth', 'devices.json');
  const key = join(directory, 'mobile-device-auth', '.key');
  const originalKey = await readFile(key);
  const original = JSON.parse(await readFile(ledger, 'utf8'));
  const invalidBytes = Buffer.from(JSON.stringify({ ...original, version: 2 }, null, 2) + '\n');
  await writeFile(ledger, invalidBytes);

  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory }), { status: 'repaired' });
  const backup = (await readdir(directory)).filter(name => name.startsWith('.kcoder-device-ledger-before-upgrade.'));
  assert.equal(backup.length, 1);
  assert.deepEqual(await readFile(join(directory, backup[0])), invalidBytes);
  assert.deepEqual(await readFile(key), originalKey);
  assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')), { ...original, browserSessions: [] });
  assert.equal(await (await createMobileDeviceAuth(options).browserSessions()).restore(previousCookie), null);

  const revision = await stat(ledger, { bigint: true });
  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory }), { status: 'ready' });
  const after = await stat(ledger, { bigint: true });
  assert.equal(after.ino, revision.ino);
  assert.equal(after.mtimeNs, revision.mtimeNs);
  assert.equal((await readdir(directory)).filter(name => name.startsWith('.kcoder-device-ledger-before-upgrade.')).length, 1);
});

test('setup and first launch preserve browser-only v2 ledgers with a retention generation', async t => {
  const { directory, options, auth } = await fixture(t, 4);
  const sessions = await auth.browserSessions();
  const cookie = randomUUID();
  await sessions.save(cookie, { browserAdmin: true, expiresAt: Date.now() + 60000,
    allowedServerIds: new Set(['owned-local', 'owned-remote']) });
  await auth.experienceWriterStore().update(() => ({
    version: 1, id: randomUUID(), nonce: 'b'.repeat(64), destination: 'https://example.invalid/test',
  }));
  const ledger = join(directory, 'mobile-device-auth', 'devices.json');
  const original = JSON.parse(await readFile(ledger, 'utf8'));
  original.version = 2;
  original.browserSessions[0].retentionAuthorizationGeneration = randomUUID();
  const bytes = JSON.stringify(original);
  await writeFile(ledger, bytes);
  const revision = await stat(ledger, { bigint: true });
  for (const extra of [{ retentionAuthorizationGeneration: null }, { retentionAuthorizationGeneration: 'not-a-uuid' },
    { otherGeneration: randomUUID() }]) {
    const invalid = JSON.stringify({ ...original, browserSessions: [{ ...original.browserSessions[0], ...extra }] });
    await writeFile(ledger, invalid);
    await assert.rejects(prepareMobileDeviceAuthForUpgrade({ directory }), /Invalid mobile authorization store/);
    assert.equal(await readFile(ledger, 'utf8'), invalid);
  }
  await writeFile(ledger, bytes);
  const before = await stat(ledger, { bigint: true });
  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory }), { status: 'ready' });
  const restored = await createMobileDeviceAuth(options).browserSessions({ upgradeLease: { verify() {} } });
  assert.deepEqual([...(await restored.restore(cookie)).allowedServerIds], ['owned-local', 'owned-remote']);
  assert.equal(await readFile(ledger, 'utf8'), bytes);
  const after = await stat(ledger, { bigint: true });
  assert.equal(after.ino, revision.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual(await readdir(directory), ['mobile-device-auth']);
});

async function browserRetentionFixture(t) {
  const { directory, auth, options } = await fixture(t, 4);
  const cookie = randomUUID(), retiredCookie = randomUUID();
  const sessions = await auth.browserSessions();
  await sessions.save(cookie, { browserAdmin: true, expiresAt: Date.now() + 60_000, allowedServerIds: new Set(['local']) });
  const { gatewayNamespaceId } = await auth.privateRetentionVerifier();
  const ledger = join(directory, 'mobile-device-auth', 'devices.json');
  const data = JSON.parse(await readFile(ledger, 'utf8'));
  data.version = 2;
  const [active] = data.browserSessions;
  active.retentionAuthorizationGeneration = randomUUID();
  // Reproduce the persisted Windows route independently of the host's local route builder.
  const route = { version: 1, targetId: 'local', targetFingerprint: 'a'.repeat(64),
    workspacePath: 'D:\\Work\\项目', workspaceSelection: 'D:\\Work' };
  route.routeId = createHash('sha256').update(JSON.stringify(['kcoder.retention.local-route.v1',
    route.version, route.targetId, route.targetFingerprint, route.workspacePath, route.workspaceSelection])).digest('hex');
  const retired = { sourceKind: 'browserSession', deviceId: createHash('sha256').update(retiredCookie).digest('hex'),
    authorizationGeneration: randomUUID() };
  data.retentionRoutes = [
    { sourceKind: 'browserSession', deviceId: active.idHash, authorizationGeneration: active.retentionAuthorizationGeneration, route },
    { ...retired, route },
  ];
  data.revocations = [{ statement: { version: 1, ...retired, gatewayNamespaceId, revocationId: randomUUID(), revokedAt: Date.now() },
    routes: [{ route, complete: false }] }];
  return { directory, options, cookie, retiredCookie, ledger, data };
}

test('v2 Windows browser retention survives setup, startup and writes without mobile delivery', async t => {
  const { directory, options, cookie, retiredCookie, ledger, data } = await browserRetentionFixture(t);
  const bytes = JSON.stringify(data);
  await writeFile(ledger, bytes);
  const before = await stat(ledger, { bigint: true });
  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory }), { status: 'ready' });
  const auth = createMobileDeviceAuth(options);
  const sessions = await auth.browserSessions({ upgradeLease: { verify() {} } });
  assert.deepEqual([...(await sessions.restore(cookie)).allowedServerIds], ['local']);
  assert.equal(await sessions.restore(retiredCookie), null);
  assert.deepEqual(await auth.list(), []);
  assert.deepEqual(await auth.pendingRetentionRevocations({ limit: 1 }), []);
  assert.equal(await readFile(ledger, 'utf8'), bytes);
  assert.equal((await stat(ledger, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.deepEqual(await readdir(directory), ['mobile-device-auth']);

  const renewed = await sessions.renew(cookie, 120_000);
  const device = await auth.pair('phone');
  const route = localRetentionRoute({ targetId: 'local', targetFingerprint: 'b'.repeat(64), workspacePath: '/tmp/owned' });
  await auth.registerRetentionRoute({ deviceId: device.deviceId, authorizationGeneration: device.authorizationGeneration, route });
  assert.deepEqual((await auth.list()).map(row => row.id), [device.deviceId]);
  await auth.revoke(device.deviceId);
  const restarted = createMobileDeviceAuth(options);
  const jobs = await restarted.pendingRetentionRevocations();
  assert.deepEqual(jobs.map(job => job.statement.deviceId), [device.deviceId]);
  await restarted.confirmRetentionRevocation({ version: 1, revocationId: jobs[0].statement.revocationId,
    routeId: route.routeId, complete: true });
  assert.deepEqual(await restarted.pendingRetentionRevocations(), []);
  const after = JSON.parse(await readFile(ledger, 'utf8'));
  assert.equal(after.version, 2);
  assert.deepEqual(after.browserSessions, [{ ...data.browserSessions[0], expiresAt: renewed.expiresAt }]);
  assert.deepEqual(after.retentionRoutes, data.retentionRoutes);
  assert.deepEqual(after.revocations, data.revocations);
});

test('v2 Windows browser retention stays outside mobile revocation and survives a change of identity', async t => {
  const { options, ledger, data, cookie } = await browserRetentionFixture(t);
  const bytes = JSON.stringify(data);
  await writeFile(ledger, bytes);
  const auth = createMobileDeviceAuth(options);
  for (const row of data.retentionRoutes) {
    assert.equal(await auth.revokeAndReadProof(row.deviceId), null);
  }
  const [fact] = data.revocations;
  await assert.rejects(auth.confirmRetentionRevocation({ version: 1, revocationId: fact.statement.revocationId,
    routeId: fact.routes[0].route.routeId, complete: true }), /Unknown retention completion receipt/);
  assert.equal(await readFile(ledger, 'utf8'), bytes);

  const changed = { ...options, identity: 'replacement-test-identity' };
  const sessions = await createMobileDeviceAuth(changed).browserSessions();
  assert.equal(await sessions.restore(cookie), null);
  const restarted = createMobileDeviceAuth(changed);
  assert.deepEqual(await restarted.pendingRetentionRevocations(), []);
  const after = JSON.parse(await readFile(ledger, 'utf8'));
  assert.notEqual(after.identityHash, data.identityHash);
  assert.deepEqual(after.browserSessions, []);
  assert.deepEqual(after.retentionRoutes, data.retentionRoutes);
  assert.deepEqual(after.revocations, data.revocations);
});

test('v2 Windows browser retention rejects unknown sources, corrupt routes and revoked sessions without repair', async t => {
  const { directory, options, ledger, data, cookie } = await browserRetentionFixture(t);
  const original = JSON.stringify(data);
  await writeFile(ledger, original);
  const sessions = await createMobileDeviceAuth(options).browserSessions();
  for (const [reason, mutate] of [
    ['unknown route source', row => { row.retentionRoutes[0].sourceKind = 'unknown'; }],
    ['unknown revocation source', row => { row.revocations[0].statement.sourceKind = 'unknown'; }],
    ['corrupt active route', row => { row.retentionRoutes[0].route.routeId = '0'.repeat(64); }],
    ['corrupt revoked route', row => { row.revocations[0].routes[0].route.routeId = '0'.repeat(64); }],
    ['active session revoked in the same generation', row => {
      const { deviceId, authorizationGeneration } = row.retentionRoutes[0];
      row.revocations.push({ ...row.revocations[0], statement: { ...row.revocations[0].statement,
        revocationId: randomUUID(), deviceId, authorizationGeneration } });
    }],
  ]) {
    const corrupted = JSON.parse(original);
    mutate(corrupted);
    const bytes = JSON.stringify(corrupted);
    await writeFile(ledger, bytes);
    await assert.rejects(prepareMobileDeviceAuthForUpgrade({ directory }), /Invalid mobile authorization store/, reason);
    await assert.rejects(createMobileDeviceAuth(options).browserSessions({ upgradeLease: { verify() {} } }),
      /Invalid mobile authorization store/, reason);
    await assert.rejects(sessions.restore(cookie), /Invalid mobile authorization store/, reason);
    assert.equal(await readFile(ledger, 'utf8'), bytes);
  }
  assert.deepEqual(await readdir(directory), ['mobile-device-auth']);
});

test('installer and first launch leave invalid or unknown device authority alone', async t => {
  const { directory, auth } = await fixture(t, 2);
  await auth.pair('existing-device');
  const ledger = join(directory, 'mobile-device-auth', 'devices.json');
  const original = JSON.parse(await readFile(ledger, 'utf8'));
  for (const input of [
    { ...original, version: 2, devices: [{ ...original.devices[0], currentHash: 'invalid' }] },
    { ...original, version: 2, devices: [{ ...original.devices[0], unrecognized: true }] },
    { ...original, version: 2, devices: [original.devices[0], original.devices[0]] },
    { ...original, version: 2, webAccessGeneration: -1 },
    { ...original, version: 2, devices: [], revocations: [{}] },
    { ...original, version: 2, devices: [], additionalAuthority: true },
    { ...original, version: 3, devices: [] },
  ]) {
    const before = Buffer.from(JSON.stringify(input));
    await writeFile(ledger, before);
    await assert.rejects(prepareMobileDeviceAuthForUpgrade({ directory }), /Invalid mobile authorization store/);
    await assert.rejects(auth.browserSessions({ upgradeLease: { verify() {} } }), /Invalid mobile authorization store/);
    assert.deepEqual(await readFile(ledger), before);
  }
  assert.deepEqual(await readdir(directory), ['mobile-device-auth']);
});

test('duplicate keys never turn a v2 device ledger into an empty one', async t => {
  const { directory, auth } = await fixture(t, 4);
  await auth.pair('retained');
  const path = join(directory, 'mobile-device-auth', 'devices.json');
  const data = { ...JSON.parse(await readFile(path, 'utf8')), version: 2 };
  const bytes = JSON.stringify(data).slice(0, -1) + ',"dev\\u0069ces":[]}';
  await writeFile(path, bytes);
  await assert.rejects(prepareMobileDeviceAuthForUpgrade({directory}), /Invalid mobile authorization store/);
  await assert.rejects(auth.browserSessions({upgradeLease:{verify() {}}}), /Invalid mobile authorization store/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  assert.deepEqual(await readdir(directory), ['mobile-device-auth']);
});

test('an empty v2 ledger cannot cause regeneration of a missing installation key', async t => {
  const { directory, auth } = await fixture(t, 2);
  await auth.getPairingCredential();
  const root = join(directory, 'mobile-device-auth');
  const ledger = join(root, 'devices.json');
  const bytes = JSON.stringify({ ...JSON.parse(await readFile(ledger, 'utf8')), version: 2, browserSessions: [] });
  await writeFile(ledger, bytes);
  await rm(join(root, '.key'));
  await assert.rejects(prepareMobileDeviceAuthForUpgrade({directory}), /original device authorization key is missing/);
  await assert.rejects(auth.browserSessions({upgradeLease:{verify() {}}}), /key unavailable/);
  assert.deepEqual(await readdir(root), ['devices.json']);
  assert.equal(await readFile(ledger, 'utf8'), bytes);
});

for (const version of [1, 2]) test(`v${version} keeps the original paired device and pending revocation across setup and restart`, async t => {
  const { directory, auth, options } = await fixture(t, 4);
  const active = await auth.pair('active');
  const retired = await auth.pair('retired');
  const route = localRetentionRoute({ targetId: 'local', targetFingerprint: 'a'.repeat(64), workspacePath: '/tmp/owned' });
  await auth.registerRetentionRoute({ deviceId: retired.deviceId, authorizationGeneration: retired.authorizationGeneration, route });
  await auth.revoke(retired.deviceId);
  const ledger = join(directory, 'mobile-device-auth', 'devices.json');
  const key = join(directory, 'mobile-device-auth', '.key');
  const beforeKey = await readFile(key);
  const before = Buffer.from(JSON.stringify({ ...JSON.parse(await readFile(ledger, 'utf8')), version }));
  await writeFile(ledger, before);
  const originalStat = await stat(ledger, { bigint: true });
  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory }), { status: 'ready' });
  const opened = createMobileDeviceAuth(options);
  await opened.browserSessions({ upgradeLease: { verify() {} } });
  assert.deepEqual(await opened.list().then(rows => rows.map(row => row.id)), [active.deviceId]);
  assert.ok(await opened.inspectAccessAuthorization(active.accessToken));
  assert.equal(await opened.inspectAccessAuthorization(retired.accessToken), undefined);
  assert.deepEqual(await readFile(ledger), before);
  assert.equal((await stat(ledger, { bigint: true })).mtimeNs, originalStat.mtimeNs);
  await opened.rotatePairingCredential();
  const restarted = createMobileDeviceAuth(options);
  const [pending] = await restarted.pendingRetentionRevocations();
  assert.equal(pending.statement.deviceId, retired.deviceId);
  assert.equal(pending.route.routeId, route.routeId);
  const after = JSON.parse(await readFile(ledger, 'utf8'));
  assert.equal(after.version, version);
  if (version === 2) {
    const conflicting = after.devices.find(device => device.id === retired.deviceId);
    conflicting.revoked = false;
    await writeFile(ledger, JSON.stringify(after));
    await assert.rejects(prepareMobileDeviceAuthForUpgrade({directory}), /Invalid mobile authorization store/);
    await assert.rejects(restarted.list(), /Invalid mobile authorization store/);
  }
  assert.deepEqual(await readFile(key), beforeKey);
  assert.deepEqual(await readdir(directory), ['mobile-device-auth']);
});

test('first installed launch completes a skipped empty-ledger upgrade exactly once under the storage lease', async t => {
  const { directory, auth, options } = await fixture(t, 32);
  const old = await auth.browserSessions();
  const id = 'synthetic-previous-browser-session-1234567890';
  await old.save(id, { browserAdmin:true, expiresAt:Date.now()+60_000, allowedServerIds:new Set(['local']) });
  const path = join(directory, 'mobile-device-auth', 'devices.json');
  const prior = JSON.parse(await readFile(path, 'utf8'));
  const original = Buffer.from(JSON.stringify({ ...prior, version:2, webAccessGeneration:4, pairingGeneration:7 }, null, 2));
  await writeFile(path, original);
  const key = join(directory, 'mobile-device-auth', '.key');
  const keyBefore = await readFile(key);
  await assert.rejects(auth.browserSessions({upgradeLease:{verify() { throw new Error('lease retired'); }}}), /lease retired/);
  assert.deepEqual(await readFile(path), original);
  const upgradeLease = { verify() {} };
  const [a, b] = await Promise.all([auth, createMobileDeviceAuth(options)].map(store => store.browserSessions({ upgradeLease })));
  assert.equal(await a.restore(id), null);
  assert.equal(await b.restore(id), null);
  await createMobileDeviceAuth(options).browserSessions({ upgradeLease });
  const backups = (await readdir(directory)).filter(name => name.startsWith('.kcoder-device-ledger-before-upgrade.'));
  assert.equal(backups.length, 1);
  assert.deepEqual(await readFile(join(directory, backups[0])), original);
  assert.deepEqual(await readFile(key), keyBefore);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...prior, browserSessions:[], pairingGeneration:7, webAccessGeneration:4 });
});

test('installer does not initialize an unused ledger', async t => {
  const { directory } = await fixture(t, 2);
  const absent = join(directory, 'not-created');
  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory: absent }), { status: 'missing' });
  assert.deepEqual(await prepareMobileDeviceAuthForUpgrade({ directory }), { status: 'missing' });
  assert.deepEqual(await readdir(directory), []);
});

test('maximumDevices must be a positive safe integer', () => {
  for (const maximumDevices of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createMobileDeviceAuth({ directory: tmpdir(), identity: 'invalid-capacity', maximumDevices }), /device capacity/i);
  }
});

test('unchanged queries preserve the ledger inode while real rotation remains durable', async t => {
  const { directory, auth, options } = await fixture(t, 2);
  await auth.pair('reader');
  const path = join(directory, 'mobile-device-auth', 'devices.json');
  const before = await stat(path, { bigint: true });
  const bytes = await readFile(path);
  const pairing = await auth.getPairingCredential();
  await auth.list();
  await auth.matchesPairingCredential(pairing.token);
  const after = await stat(path, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual(await readFile(path), bytes);
  const rotated = await auth.rotatePairingCredential();
  assert.notEqual(rotated.token, pairing.token);
  assert.equal(await createMobileDeviceAuth(options).matchesPairingCredential(rotated.token), true);
});

test('pair remains strict while pairWithEviction removes the FIFO device and persists the replacement', async t => {
  let currentTime = 1_000_000;
  const { directory, options, auth } = await fixture(t, 2, { now: () => currentTime });
  const oldest = await auth.pair('oldest');
  currentTime += 10;
  const newer = await auth.pair('newer');

  await assert.rejects(auth.pair('strict'), error => error.status === 429 && error.message === 'Device limit reached');
  assert.ok(await auth.inspectAccessAuthorization(oldest.accessToken));

  currentTime += 10;
  const result = await auth.pairWithEviction('replacement');
  assert.deepEqual(result.evictedDeviceIds, [oldest.deviceId]);
  assert.equal(Object.hasOwn(result.grant, 'evictedDeviceIds'), false);
  assert.equal(await auth.inspectAccessAuthorization(oldest.accessToken), undefined);
  await assert.rejects(auth.refresh(oldest.refreshToken, 'fifo-eviction-refresh-0001'));
  assert.ok(await auth.inspectAccessAuthorization(newer.accessToken));
  assert.ok(await auth.inspectAccessAuthorization(result.grant.accessToken));

  const stored = JSON.parse(await readFile(join(directory, 'mobile-device-auth', 'devices.json'), 'utf8'));
  assert.deepEqual(stored.devices.map(device => device.id), [newer.deviceId, result.grant.deviceId]);
  const restarted = createMobileDeviceAuth(options);
  assert.deepEqual((await restarted.list()).map(device => device.id), [newer.deviceId, result.grant.deviceId]);
  assert.equal(await restarted.inspectAccessAuthorization(oldest.accessToken), undefined);
  assert.ok(await restarted.inspectAccessAuthorization(result.grant.accessToken));
});

test('equal creation times keep the original stored order for FIFO eviction', async t => {
  const { auth } = await fixture(t, 2, { now: () => 1_000_000 });
  const first = await auth.pair('first');
  const second = await auth.pair('second');
  const { grant, evictedDeviceIds } = await auth.pairWithEviction('third');
  assert.deepEqual(evictedDeviceIds, [first.deviceId]);
  assert.equal(await auth.inspectAccessAuthorization(first.accessToken), undefined);
  assert.ok(await auth.inspectAccessAuthorization(second.accessToken));
  assert.ok(await auth.inspectAccessAuthorization(grant.accessToken));
});

test('clock rollback between registrations does not change FIFO eviction order', async t => {
  let currentTime = 1_000_000;
  const { auth } = await fixture(t, 2, { now: () => currentTime });
  const first = await auth.pair('first');
  currentTime -= 100;
  const second = await auth.pair('second');
  const createdAt = new Map((await auth.list()).map(device => [device.id, device.createdAt]));
  assert.ok(createdAt.get(second.deviceId) < createdAt.get(first.deviceId), 'test setup moves the clock backwards');

  const { grant, evictedDeviceIds } = await auth.pairWithEviction('third');
  assert.deepEqual(evictedDeviceIds, [first.deviceId]);
  assert.equal(await auth.inspectAccessAuthorization(first.accessToken), undefined);
  assert.ok(await auth.inspectAccessAuthorization(second.accessToken));
  assert.ok(await auth.inspectAccessAuthorization(grant.accessToken));
});

test('eviction preserves pending retention revocation through restart and cleanup', async t => {
  const { directory, options, auth } = await fixture(t, 1);
  const original = await auth.pair('retained device');
  const route = localRetentionRoute({
    targetId: 'local-target',
    targetFingerprint: 'a'.repeat(64),
    workspacePath: '/tmp/retained-workspace',
  });
  await auth.registerRetentionRoute({ deviceId: original.deviceId,
    authorizationGeneration: original.authorizationGeneration, route });

  const replacement = await auth.pairWithEviction('replacement');
  assert.deepEqual(replacement.evictedDeviceIds, [original.deviceId]);
  const [pending] = await auth.pendingRetentionRevocations();
  assert.equal(pending.statement.deviceId, original.deviceId);
  assert.equal(await auth.revokeAndReadProof(original.deviceId).then(value => value.revocationId), pending.statement.revocationId);
  await assert.rejects(auth.refresh(original.refreshToken, 'retained-eviction-refresh-01'));
  assert.equal(await auth.inspectAccessAuthorization(original.accessToken), undefined);

  const restarted = createMobileDeviceAuth(options);
  const [afterRestart] = await restarted.pendingRetentionRevocations();
  assert.deepEqual(afterRestart, pending);
  assert.equal((await restarted.list()).length, 1);
  await restarted.confirmRetentionRevocation({ version: 1, revocationId: pending.statement.revocationId,
    routeId: pending.route.routeId, complete: true });
  assert.deepEqual(await restarted.pendingRetentionRevocations(), []);
  assert.ok(await restarted.inspectAccessAuthorization(replacement.grant.accessToken));
});

test('FIFO pairing revokes expired devices before pruning their pending retention routes', async t => {
  let currentTime = 1_000;
  const { options, auth } = await fixture(t, 1, { now: () => currentTime, accessTtlMs: 100, idleTtlMs: 200 });
  const expired = await auth.pair('expired retained device');
  const route = localRetentionRoute({ targetId: 'local-target', targetFingerprint: 'b'.repeat(64),
    workspacePath: '/tmp/expired-retained-workspace' });
  await auth.registerRetentionRoute({ deviceId: expired.deviceId,
    authorizationGeneration: expired.authorizationGeneration, route });
  currentTime += 300;

  const replacement = await auth.pairWithEviction('replacement');
  assert.deepEqual(replacement.evictedDeviceIds, [expired.deviceId]);
  const [pending] = await auth.pendingRetentionRevocations();
  assert.equal(pending.statement.deviceId, expired.deviceId);
  assert.equal(await auth.revokeAndReadProof(expired.deviceId).then(value => value.revocationId), pending.statement.revocationId);
  await assert.rejects(auth.refresh(expired.refreshToken, 'expired-eviction-refresh-0001'));

  const restarted = createMobileDeviceAuth(options);
  const [afterRestart] = await restarted.pendingRetentionRevocations();
  assert.deepEqual(afterRestart, pending);
  await restarted.confirmRetentionRevocation({ version: 1, revocationId: pending.statement.revocationId,
    routeId: pending.route.routeId, complete: true });
  assert.deepEqual(await restarted.pendingRetentionRevocations(), []);
  assert.ok(await restarted.inspectAccessAuthorization(replacement.grant.accessToken));
});

test('failed FIFO allocation at lifecycle capacity leaves the durable store unchanged', async t => {
  const { directory, auth } = await fixture(t, 1);
  const device = await auth.pair('retained device');
  const route = localRetentionRoute({ targetId: 'local-target', targetFingerprint: 'c'.repeat(64),
    workspacePath: '/tmp/capacity-retained-workspace' });
  await auth.registerRetentionRoute({ deviceId: device.deviceId,
    authorizationGeneration: device.authorizationGeneration, route });

  const storePath = join(directory, 'mobile-device-auth', 'devices.json');
  const data = JSON.parse(await readFile(storePath, 'utf8'));
  const verifier = await auth.privateRetentionVerifier();
  data.revocations = Array.from({ length: 511 }, () => ({ statement: {
    version: 1,
    gatewayNamespaceId: verifier.gatewayNamespaceId,
    deviceId: randomUUID(),
    authorizationGeneration: randomUUID(),
    revocationId: randomUUID(),
    revokedAt: 1,
  }, routes: [] }));
  const before = JSON.stringify(data);
  await writeFile(storePath, before);

  await assert.rejects(auth.pairWithEviction('cannot fit'), error => error.status === 429 && /capacity/i.test(error.message));
  assert.equal(await readFile(storePath, 'utf8'), before);
});

test('concurrent registrations across store instances never exceed the configured capacity', async t => {
  const { directory, options } = await fixture(t, 3);
  const clients = Array.from({ length: 10 }, () => createMobileDeviceAuth(options));
  const results = await Promise.all(clients.map((auth, index) => auth.pairWithEviction(`concurrent-${index}`)));
  const finalAuth = createMobileDeviceAuth(options);
  const devices = await finalAuth.list();
  const stored = JSON.parse(await readFile(join(directory, 'mobile-device-auth', 'devices.json'), 'utf8'));

  assert.equal(new Set(results.map(result => result.grant.deviceId)).size, results.length);
  assert.equal(devices.length, options.maximumDevices);
  assert.equal(stored.devices.length, options.maximumDevices);
  assert.equal(new Set(stored.devices.map(device => device.id)).size, stored.devices.length);
});


test('contended read locking is monotonic, reports store_busy and never changes authorization', { timeout: 10000 }, async t => {
  if (process.platform === 'win32') return t.skip('POSIX store identity; Windows handle identity has a separate host contract')
  const { directory, auth } = await fixture(t, 2)
  const { token } = await auth.webAccessLinks()
  const root = join(directory, 'mobile-device-auth')
  const info = await stat(root)
  const identity = `local-file:${info.dev}:${info.ino}`
  const port = 49152 + (parseInt(createHash('sha256').update(identity).digest('hex').slice(0, 8), 16) % 16384)
  const blocker = createServer(socket => socket.destroy())
  const close = () => new Promise((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()))
  await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen({ host: '127.0.0.1', port, exclusive: true }, resolve) })
  const ledger = join(root, 'devices.json'), before = await readFile(ledger)
  let wallTime = Date.now()
  const clock = t.mock.method(Date, 'now', () => wallTime)
  // Bound the old wall-clock implementation's failure too; this is not a product retry.
  const rescue = setTimeout(() => { wallTime += 600000 }, 6000)
  const started = performance.now()
  try {
    await assert.rejects(auth.matchesBrowserAccessLink(token), {
      code: 'MOBILE_DEVICE_STORAGE_UNAVAILABLE', reason: 'store_busy', status: 503,
    })
    assert.ok(performance.now() - started < 5500, 'read contention must respect its 4s monotonic budget when wall time stops')
    assert.deepEqual(await readFile(ledger), before)
  } finally {
    clearTimeout(rescue)
    clock.mock.restore()
    await close()
  }
  assert.equal(await auth.matchesBrowserAccessLink(token), true, 'a fresh check succeeds after the actual blocker releases')
  assert.deepEqual(await readFile(ledger), before)
})
