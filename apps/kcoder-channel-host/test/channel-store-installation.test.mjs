import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ChannelStore } from '../src/channels/store.mjs';
import { prepareChannelStoreForUpgrade } from '../src/channels/store-installation.mjs';

const FINGERPRINT = '3bf1705fcff7a213095a4d0ff0be1c9a08ab9896f1bb541a937de02587dc6aa0';
const COMPATIBLE_OBJECTS = `CREATE TABLE conversation_delivery_intents(
    owner TEXT NOT NULL, id TEXT NOT NULL, intent TEXT NOT NULL, hops TEXT NOT NULL,
    PRIMARY KEY(owner,id)
  );
CREATE INDEX conversation_delivery_reply ON conversation_delivery_intents(owner,coalesce(json_extract(intent,'$.original.reply.deliveryId'),
  json_extract(intent,'$.original.spacePost.routedReply.deliveryId')),id)
    WHERE json_extract(intent,'$.original.kind')='modelPublication';
CREATE INDEX inbox_route_feedback ON inbox(id)
    WHERE state='completed' AND json_extract(result,'$.feedbackPending')=1;`;

const hash = input => createHash('sha256').update(input).digest('hex');
const backups = directory => readdirSync(directory).filter(name => name.startsWith('.kcoder-channels-before-upgrade.'));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'kcoder-channel-install-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function makeStore(directory) {
  const root = join(directory, 'channels');
  const store = new ChannelStore(root);
  const installationId = store.installationId;
  store.close();
  return { path: join(root, 'channels.sqlite3'), installationId };
}

function makeCompatible(db) {
  db.exec(COMPATIBLE_OBJECTS + 'PRAGMA user_version=7;');
  const rows = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
  assert.equal(hash(JSON.stringify(rows)), FINGERPRINT);
}

test('offline preflight never initializes an absent or supported store', t => {
  const directory = fixture(t);
  assert.deepEqual(prepareChannelStoreForUpgrade({ directory }), { status: 'absent' });
  assert.deepEqual(readdirSync(directory), []);
  mkdirSync(join(directory, 'channels'));
  assert.deepEqual(prepareChannelStoreForUpgrade({ directory }), { status: 'absent' });
  assert.deepEqual(readdirSync(join(directory, 'channels')), []);

  const { path } = makeStore(directory);
  const before = readFileSync(path);
  assert.deepEqual(prepareChannelStoreForUpgrade({ directory }), { status: 'unchanged' });
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(backups(directory), []);
});

test('offline preflight does not create a missing main database when a sidecar exists', t => {
  const directory = fixture(t);
  mkdirSync(join(directory, 'channels'));
  const wal = join(directory, 'channels', 'channels.sqlite3-wal');
  writeFileSync(wal, 'preserve the unclaimed sidecar');
  assert.throws(() => prepareChannelStoreForUpgrade({ directory }), { code: 'CHANNEL_STORAGE_UPGRADE_SIDECAR_PRESENT' });
  assert.deepEqual(readdirSync(join(directory, 'channels')), ['channels.sqlite3-wal']);
  assert.equal(readFileSync(wal, 'utf8'), 'preserve the unclaimed sidecar');
  assert.deepEqual(backups(directory), []);
});

test('offline preflight leaves a supported database and WAL unchanged', t => {
  const directory = fixture(t);
  const { path } = makeStore(directory);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO metadata VALUES('fixture','owned value')");
    const paths = [path, path + '-wal', path + '-shm'];
    const before = paths.map(file => readFileSync(file));
    assert.deepEqual(prepareChannelStoreForUpgrade({ directory }), { status: 'unchanged' });
    assert.deepEqual(paths.map(file => readFileSync(file)), before);
    assert.deepEqual(backups(directory), []);
  } finally { db.close(); }
});

test('offline preflight backs up the exact compatible v7 bytes and restores v4 with the same identity', t => {
  const directory = fixture(t);
  const { path, installationId } = makeStore(directory);
  const db = new DatabaseSync(path);
  makeCompatible(db);
  db.close();
  const before = readFileSync(path);
  const result = prepareChannelStoreForUpgrade({ directory });
  assert.equal(result.status, 'recovered');
  const backup = join(directory, result.backupName);
  assert.deepEqual(readFileSync(backup), before);
  const restored = new ChannelStore(join(directory, 'channels'));
  try {
    assert.equal(restored.db.prepare('PRAGMA user_version').get().user_version, 4);
    assert.equal(restored.installationId, installationId);
    assert.deepEqual(restored.db.prepare('SELECT name FROM sqlite_schema WHERE name IN (?, ?, ?)').all(
      'inbox_route_feedback', 'conversation_delivery_reply', 'conversation_delivery_intents',
    ), []);
  } finally { restored.close(); }
  const unchanged = readFileSync(path);
  assert.deepEqual(prepareChannelStoreForUpgrade({ directory }), { status: 'unchanged' });
  assert.deepEqual(readFileSync(path), unchanged);
  assert.deepEqual(backups(directory), [result.backupName]);
});

for (const [name, change, code] of [
  ['business data', "INSERT INTO connections(id,platform,label,configuration,enabled,revision) VALUES('test','feishu','fixture','{}',0,1)", 'CHANNEL_STORAGE_UPGRADE_DATA_PRESENT'],
  ['delivery data', "INSERT INTO conversation_delivery_intents VALUES('test','fixture','{}','[]')", 'CHANNEL_STORAGE_UPGRADE_DATA_PRESENT'],
  ['extra metadata', "INSERT INTO metadata VALUES('fixture','do not discard')", 'CHANNEL_STORAGE_METADATA_INVALID'],
  ['unknown schema', 'CREATE TABLE unrelated(value TEXT)', 'CHANNEL_STORAGE_VERSION_UNSUPPORTED'],
  ['unknown version', 'PRAGMA user_version=8', 'CHANNEL_STORAGE_VERSION_UNSUPPORTED'],
]) {
  test(`offline preflight leaves a store with ${name} untouched`, t => {
    const directory = fixture(t);
    const { path } = makeStore(directory);
    const db = new DatabaseSync(path);
    makeCompatible(db);
    db.exec(change);
    db.close();
    const before = readFileSync(path);
    assert.throws(() => prepareChannelStoreForUpgrade({ directory }), { code });
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(backups(directory), []);
    assert.deepEqual(readdirSync(join(directory, 'channels')), ['channels.sqlite3']);
  });
}

test('offline preflight reads the effective WAL version on a shadow and leaves the originals alone', t => {
  const directory = fixture(t);
  const { path } = makeStore(directory);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA wal_autocheckpoint=0');
    makeCompatible(db);
    const before = readFileSync(path);
    assert.equal(before.readInt32BE(60), 4);
    const walBefore = readFileSync(path + '-wal');
    assert.throws(() => prepareChannelStoreForUpgrade({ directory }), { code: 'CHANNEL_STORAGE_UPGRADE_SIDECAR_PRESENT' });
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readFileSync(path + '-wal'), walBefore);
    assert.deepEqual(backups(directory), []);
  } finally { db.close(); }
});

test('offline preflight refuses to overwrite an existing backup with inconsistent bytes', t => {
  const directory = fixture(t);
  const { path } = makeStore(directory);
  const db = new DatabaseSync(path);
  makeCompatible(db);
  db.close();
  const before = readFileSync(path);
  const backup = join(directory, `.kcoder-channels-before-upgrade.${hash(before)}.sqlite3`);
  writeFileSync(backup, 'preserve the conflicting file');
  assert.throws(() => prepareChannelStoreForUpgrade({ directory }), { code: 'CHANNEL_STORAGE_BACKUP_INVALID' });
  assert.deepEqual(readFileSync(path), before);
  assert.equal(readFileSync(backup, 'utf8'), 'preserve the conflicting file');
});
