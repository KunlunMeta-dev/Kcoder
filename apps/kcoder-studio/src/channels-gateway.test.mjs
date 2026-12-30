import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ChannelStore } from '../../kcoder-channel-host/src/channels/store.mjs';
import { prepareChannelStoreForUpgrade } from '../../kcoder-channel-host/src/channels/store-installation.mjs';
import { COMPATIBLE_OBJECTS } from '../../kcoder-channel-host/test/fixtures/compatible-channel-schema.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createChannelsGateway } from './channels-gateway.mjs';

for (const version of [0, 1, 2, 3, 4]) test(`setup and two desktop starts preserve v${version} channel storage`, async t => {
  const settingsDirectory = mkdtempSync(join(tmpdir(), 'kcoder-channel-start-'));
  t.after(() => rmSync(settingsDirectory, { recursive: true, force: true }));
  const directory = join(settingsDirectory, 'channels'), path = join(directory, 'channels.sqlite3');
  const credentials = { appSecret: 'owned-secret' };
  const target = { serverId: 'local', threadId: 'owned-thread' };
  let installationId, chatId;
  if (version === 0) {
    mkdirSync(directory);
    writeFileSync(path, '');
  } else {
    const store = new ChannelStore(directory);
    try {
      installationId = store.installationId;
      store.saveConnection({ id: 'bot', platform: 'feishu', label: 'saved', configuration: { appId: 'owned' } }, credentials);
      chatId = store.observeChat('bot', { platform: 'feishu', conversationId: 'fixture', text: 'owned' }).id;
      store.bind(chatId, target, 0);
      store.enqueueOutput('saved-output', chatId, { destination: {}, content: { text: 'kept' } });
      if (version < 4) store.db.exec('DROP INDEX inbox_active_binding; DROP INDEX bindings_target_lookup;');
      if (version < 3) store.db.exec(`ALTER TABLE connections DROP COLUMN created_at_ms;
        ALTER TABLE chats DROP COLUMN alias; ALTER TABLE chats DROP COLUMN alias_revision;
        ALTER TABLE bindings DROP COLUMN bound_at_ms; DROP INDEX inbox_chat;`);
      if (version < 2) store.db.exec('ALTER TABLE connections DROP COLUMN retired; DROP INDEX outbox_chat;');
      store.db.exec(`PRAGMA user_version=${version}`);
    } finally { store.close(); }
  }
  const before = readFileSync(path);
  assert.deepEqual(prepareChannelStoreForUpgrade({ directory: settingsDirectory }), { status: 'unchanged' });
  assert.deepEqual(readFileSync(path), before);
  for (let pass = 0; pass < 2; pass++) {
    const gateway = createChannelsGateway({ directory, settingsDirectory, serversById: new Map(),
      upgradeLease: { verify() {} }, workerFactory: () => assert.fail('no live platforms') });
    try {
      const store = gateway.channels.runtime.store;
      installationId ??= store.installationId;
      assert.ok(installationId);
      assert.equal(store.installationId, installationId);
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 4);
      if (version !== 0) {
        assert.deepEqual(store.credentials('bot'), credentials);
        assert.deepEqual(store.binding(chatId).target, target);
        assert.equal(store.output('saved-output').state, 'pending');
      }
    } finally { await gateway.channels.close(); }
  }
  assert.ok(!readdirSync(settingsDirectory).some(name => name.startsWith('.kcoder-channels-before-upgrade.')));
});

function upgradeFixture(t, sql = '') {
  const settingsDirectory = mkdtempSync(join(tmpdir(), 'kcoder-channel-upgrade-'));
  t.after(() => rmSync(settingsDirectory, { recursive: true, force: true }));
  const directory = join(settingsDirectory, 'channels');
  const store = new ChannelStore(directory);
  const installationId = store.installationId;
  store.close();
  const path = join(directory, 'channels.sqlite3');
  const db = new DatabaseSync(path);
  try { db.exec(COMPATIBLE_OBJECTS + 'PRAGMA user_version=7;' + sql); }
  finally { db.close(); }
  const before = readFileSync(path);
  const backups = () => readdirSync(settingsDirectory).filter(name => name.startsWith('.kcoder-channels-before-upgrade.'));
  const open = (upgradeLease, overrides) => createChannelsGateway({ directory, settingsDirectory, serversById: new Map(), upgradeLease,
    workerFactory: () => assert.fail('preparing storage cannot contact a platform'), ...overrides });
  return { installationId, path, settingsDirectory, before, backups, open };
}

test('first desktop Gateway start recovers only the exact empty v7 store under the selected lease', async t => {
  const f = upgradeFixture(t);
  assert.throws(() => f.open(), /CHANNEL_STORAGE_VERSION_UNSUPPORTED/);
  assert.deepEqual(readFileSync(f.path), f.before);
  let checks = 0;
  const lease = { verify: () => { checks++; } };
  const first = f.open(lease);
  try {
    assert.equal(first.channels.runtime.store.installationId, f.installationId);
    assert.equal(first.channels.runtime.store.db.prepare('PRAGMA user_version').get().user_version, 4);
    assert.ok(checks >= 2);
    assert.equal(f.backups().length, 1);
    assert.deepEqual(readFileSync(join(f.settingsDirectory, f.backups()[0])), f.before);
  } finally { await first.channels.close(); }
  const next = f.open(lease);
  try {
    assert.equal(next.channels.runtime.store.installationId, f.installationId);
    assert.equal(f.backups().length, 1);
  } finally { await next.channels.close(); }
});

for (const [name, sql, reason] of [
  ['future version', 'PRAGMA user_version=9', 'CHANNEL_STORAGE_VERSION_UNSUPPORTED'],
  ['unknown schema', 'CREATE TABLE unrelated(id)', 'CHANNEL_STORAGE_VERSION_UNSUPPORTED'],
]) test(`desktop Gateway retains original bytes and refuses ${name}`, t => {
  const f = upgradeFixture(t, sql);
  assert.throws(() => f.open({ verify() {} }), { code: reason });
  assert.deepEqual(readFileSync(f.path), f.before);
  assert.deepEqual(f.backups(), []);
});

for (const version of [7, 8]) test(`desktop first start and restart never publish v${version} messages or old delivery intents`, async t => {
  const f = upgradeFixture(t, `
    PRAGMA user_version=${version};
    INSERT INTO connections(id,platform,label,configuration,enabled,revision) VALUES('bot','feishu','fixture','{"appId":"owned-app"}',1,1);
    INSERT INTO credentials VALUES('bot','{"appSecret":"owned-fixture"}');
    INSERT INTO chats(id,connection_id,range_json,label) VALUES('chat','bot','{"platform":"feishu"}','owned');
    INSERT INTO bindings VALUES('chat','{"serverId":"target","threadId":"original"}',1,NULL);
    INSERT INTO inbox VALUES('old','chat','{}','pending',NULL,'{"serverId":"target","threadId":"original"}',1);
    INSERT INTO outbox VALUES('queued','chat','{}','pending',NULL),('waiting','chat','{}','awaiting_task',NULL),
      ('settled','chat','{}','accepted','{"status":"accepted"}');
    INSERT INTO conversation_delivery_intents VALUES('test','pending','{"status":"pending"}','[]'),
      ('test','completed','{"status":"completed"}','[]');
  `);
  let taskCalls = 0, sends = 0, connections = 0;
  for (let i = 0; i < 2; i++) {
    const gateway = f.open({ verify() {} }, {
      selectBroker: () => { taskCalls++; throw Error('no historical task requests'); },
      workerFactory: () => ({ start: async () => { connections++; }, stop: async () => {},
        connectionState: () => 'connected', send: async () => { sends++; throw Error('unexpected delivery'); } }),
    });
    try {
      await gateway.channels.start();
      const store = gateway.channels.runtime.store;
      assert.deepEqual(store.recoverableInputs(), []);
      assert.equal(store.recentInputs('chat')[0].state, 'unknown');
      assert.deepEqual(store.pendingOutputs('bot'), []);
      assert.deepEqual(store.waitingTaskOutputs(), []);
      assert.equal(store.output('settled').state, 'accepted');
      assert.deepEqual(store.output('settled').receipt, { status: 'accepted' });
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM conversation_delivery_intents').get().n, 2);
    } finally { await gateway.channels.close(); }
  }
  assert.equal(connections, 2);
  assert.equal(sends, 0);
  assert.equal(taskCalls, 0);
  assert.equal(f.backups().length, 1);
});

test('a revoked Gateway lease blocks v7 recovery before any original change', t => {
  const f = upgradeFixture(t);
  assert.throws(() => f.open({ verify() { throw new Error('selection changed'); } }), /selection changed/);
  assert.deepEqual(readFileSync(f.path), f.before);
  assert.deepEqual(f.backups(), []);
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'kcoder-channel-notifications-'));
  const gateway = createChannelsGateway({ directory, serversById: new Map(), frame: value => value });
  t.after(async () => { await gateway.channels.close(); rmSync(directory, { recursive: true, force: true }); });
  const socket = () => {
    const value = new EventEmitter(); value.writable = true; value.messages = [];
    value.write = raw => { value.messages.push(JSON.parse(raw)); return true; };
    return value;
  };
  return { ...gateway, socket, store: gateway.channels.runtime.store };
}

test('committed changes coalesce across clients; no payload, unauthorized or revoked delivery', async t => {
  const f = fixture(t), first = f.socket(), second = f.socket(), forbidden = f.socket();
  let authorized = true;
  f.attachChannelNotifications(first, () => authorized);
  f.attachChannelNotifications(second, () => true);
  f.attachChannelNotifications(forbidden, () => false);
  f.store.saveConnection({ id: 'bot', platform: 'feishu', label: 'private bot', configuration: { appId: 'fixture' } }, { appSecret: 'private secret' });
  const chat = f.store.observeChat('bot', { platform: 'feishu', conversationId: 'private chat', text: 'private text' });
  f.store.bind(chat.id, { serverId: 'target', threadId: 'private task' }, 0);
  await delay(90);
  assert.deepEqual(first.messages, [{ jsonrpc: '2.0', method: 'gateway/channels/changed', params: {} }]);
  assert.deepEqual(second.messages, first.messages);
  assert.deepEqual(forbidden.messages, []);
  authorized = false;
  f.store.unbind(chat.id, 1);
  await delay(90);
  assert.equal(first.messages.length, 1);
  assert.equal(second.messages.length, 2);
  second.emit('close');
  f.store.setSettings({ mirrorClientTurns: true });
  await delay(90);
  assert.equal(second.messages.length, 2);
});

test('a blocked socket coalesces changes until drain and rechecks current authorization', async t => {
  const f = fixture(t), socket = f.socket();
  socket.write = raw => { socket.messages.push(JSON.parse(raw)); return false; };
  let authorized = true, reads = 0;
  f.attachChannelNotifications(socket, () => { reads++; return authorized; });
  f.store.setSettings({ mirrorClientTurns: true }); await delay(90);
  f.store.setSettings({ mirrorClientTurns: false }); await delay(90);
  assert.equal(socket.messages.length, 1);
  assert.equal(reads, 1, 'a blocked delivery does not reread authorization');
  authorized = false; socket.emit('drain'); await delay(90);
  assert.equal(reads, 2, 'drain checks current authority before another delivery');
  assert.equal(socket.messages.length, 1);
  assert.equal(socket.listenerCount('drain'), 1);
  socket.emit('close');
  assert.equal(socket.listenerCount('drain'), 0);
});

test('a writable peer authenticates independently without rereading its blocked page socket', async t => {
  const f = fixture(t), blocked = f.socket(), writable = f.socket();
  const page = 'page-observer-00000001';
  let blockedReads = 0, writableReads = 0;
  blocked.write = raw => { blocked.messages.push(JSON.parse(raw)); return false; };
  f.attachChannelNotifications(blocked, () => { blockedReads++; return true; }, 'login', page);
  f.attachChannelNotifications(writable, () => { writableReads++; return true; }, 'login', page);
  await delay(90);
  f.store.setSettings({ mirrorClientTurns: true });
  await delay(90);
  assert.equal(blocked.messages.length, 1);
  assert.equal(writable.messages.length, 1);
  assert.equal(blockedReads, 1);
  assert.equal(writableReads, 1);
});

test('a socket closing during authentication cannot receive a notification', async t => {
  const f = fixture(t), socket = f.socket();
  let finish;
  f.attachChannelNotifications(socket, () => new Promise(resolve => { finish = resolve; }));
  await delay(90);
  assert.equal(typeof finish, 'function');
  socket.emit('close'); finish(true);
  await delay(0);
  assert.equal(socket.messages.length, 0);
  assert.equal(socket.listenerCount('drain'), 0);
});

test('one page receives one notification across sockets; other tabs and login sessions remain independent', async t => {
  const f = fixture(t), first = f.socket(), spare = f.socket(), otherTab = f.socket(), otherLogin = f.socket(), transient = f.socket();
  const page = 'page-observer-00000001';
  f.attachChannelNotifications(first, () => true, 'login-a', page);
  f.attachChannelNotifications(spare, () => true, 'login-a', page);
  f.attachChannelNotifications(otherTab, () => true, 'login-a', 'page-observer-00000002');
  f.attachChannelNotifications(otherLogin, () => true, 'login-b', page);
  f.attachChannelNotifications(transient, () => true, 'login-a', 'none');
  f.store.setSettings({ mirrorClientTurns: true });
  await delay(90);
  assert.equal(first.messages.length + spare.messages.length, 1);
  assert.equal(otherTab.messages.length, 1);
  assert.equal(otherLogin.messages.length, 1);
  assert.equal(transient.messages.length, 0);
  const joined = f.socket();
  f.attachChannelNotifications(joined, () => true, 'login-a', page);
  await delay(90);
  assert.equal(first.messages.length + spare.messages.length + joined.messages.length, 1);
  first.emit('close');
  await delay(90);
  assert.equal(spare.messages.length + joined.messages.length, 1, 'an existing socket takes over and resynchronizes');
  spare.emit('close'); joined.emit('close');
  const reconnect = f.socket();
  f.attachChannelNotifications(reconnect, () => true, 'login-a', page);
  await delay(90);
  assert.equal(reconnect.messages.length, 1, 'a reconnect resynchronizes without a data mutation');
  assert.equal(otherTab.messages.length, 1, 'another page does not refresh because a peer reconnects');
});
