import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync,
  readSync, rmSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { existingSqliteFileUri } from '../sqlite-file-uri.mjs';

const DATABASE = 'channels.sqlite3';
const SIDECARS = ['-wal', '-shm', '-journal'];
const VERSION = 4;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const CORE_SCHEMA = 'bd82425cc4003fcdc338ff24b3c293bc1cad6b37aa177d48103f6c99b052ee17';
const COMPATIBLE_SCHEMA = '3bf1705fcff7a213095a4d0ff0be1c9a08ab9896f1bb541a937de02587dc6aa0';
const EMPTY_TABLES = [
  'bindings', 'chats', 'connections', 'contexts', 'credentials', 'inbox', 'outbox',
  'conversation_delivery_intents',
];

function requireFact(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function namedFacts(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function sameNamed(named, held) {
  return named.ino === held.ino &&
    (named.dev === held.dev || process.platform === 'win32' && named.dev === 0n);
}

const regular = info => info?.isFile() && !info.isSymbolicLink() && info.nlink === 1n;

function openOriginal(path, allowSync = false) {
  const named = namedFacts(path);
  if (!named) return null;
  requireFact(regular(named), 'CHANNEL_STORAGE_FILE_INVALID');
  const flags = (allowSync ? constants.O_RDWR : constants.O_RDONLY) |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    const info = fstatSync(fd, { bigint: true });
    requireFact(regular(info) && sameNamed(named, info), 'CHANNEL_STORAGE_FILE_CHANGED');
    return { path, fd, info };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function verifyOriginal(file) {
  const named = namedFacts(file.path);
  const current = fstatSync(file.fd, { bigint: true });
  const { info } = file;
  requireFact(regular(named) && regular(current) && sameNamed(named, current) &&
    info.ino === current.ino && info.dev === current.dev && info.size === current.size &&
    info.mtimeNs === current.mtimeNs && info.ctimeNs === current.ctimeNs, 'CHANNEL_STORAGE_FILE_CHANGED');
}

// Copy only bytes from the already verified handle. An exact-size read and
// metadata check bracket the copy, including when no destination is needed.
function copyAndHash(file, destination) {
  verifyOriginal(file);
  requireFact(file.info.size <= BigInt(MAX_SNAPSHOT_BYTES), 'CHANNEL_STORAGE_BACKUP_TOO_LARGE');
  const fd = destination ? openSync(destination, 'wx', 0o600) : undefined;
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    const size = Number(file.info.size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(file.fd, buffer, 0, Math.min(size - offset, buffer.length), offset);
      requireFact(count > 0, 'CHANNEL_STORAGE_FILE_CHANGED');
      const bytes = buffer.subarray(0, count);
      hash.update(bytes);
      if (fd !== undefined) writeFileSync(fd, bytes);
      offset += count;
    }
    verifyOriginal(file);
    return hash.digest('hex');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function schemaHash(db) {
  const rows = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

const userVersion = db => db.prepare('PRAGMA user_version').get().user_version;
const supported = version => Number.isInteger(version) && version >= 0 && version <= VERSION;

function validateCompatibleStore(db) {
  requireFact(userVersion(db) === 7 && db.prepare('PRAGMA application_id').get().application_id === 0 &&
    schemaHash(db) === COMPATIBLE_SCHEMA, 'CHANNEL_STORAGE_VERSION_UNSUPPORTED');
  requireFact(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'CHANNEL_STORAGE_INTEGRITY_FAILED');
  for (const table of EMPTY_TABLES) {
    requireFact(!db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get(), 'CHANNEL_STORAGE_UPGRADE_DATA_PRESENT');
  }
  const meta = db.prepare('SELECT key,value FROM metadata LIMIT 2').all();
  requireFact(meta.length === 1 && meta[0].key === 'installationId' &&
    typeof meta[0].value === 'string' && meta[0].value.length > 0 &&
    meta[0].value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(meta[0].value), 'CHANNEL_STORAGE_METADATA_INVALID');
  return meta[0].value;
}

function inspectOriginal(original, sidecars, directory, verify) {
  const shadow = mkdtempSync(join(directory, '.kcoder-channel-store-inspect-'));
  try {
    const file = join(shadow, DATABASE);
    const digest = copyAndHash(original, file);
    for (const [suffix, entry] of sidecars) {
      // A SQLite shadow rebuilds its own SHM from the copied WAL.
      if (suffix !== '-shm') copyAndHash(entry, file + suffix);
    }
    verify();
    const db = new DatabaseSync(existingSqliteFileUri(file, 'rw'));
    try {
      if (supported(userVersion(db))) return null;
      requireFact(!sidecars.size, 'CHANNEL_STORAGE_UPGRADE_SIDECAR_PRESENT');
      return { digest, installationId: validateCompatibleStore(db) };
    } finally { db.close(); }
  } finally { rmSync(shadow, { recursive: true, force: true }); }
}

function saveBackup(original, directory, digest) {
  const name = `.kcoder-channels-before-upgrade.${digest}.sqlite3`;
  const path = join(directory, name);
  if (!namedFacts(path)) {
    requireFact(copyAndHash(original, path) === digest, 'CHANNEL_STORAGE_FILE_CHANGED');
  }
  // Windows FlushFileBuffers needs a writable handle. A recovered backup
  // is verified and synchronized again before it can authorize this upgrade.
  const backup = openOriginal(path, true);
  requireFact(backup, 'CHANNEL_STORAGE_BACKUP_INVALID');
  try {
    requireFact(copyAndHash(backup) === digest, 'CHANNEL_STORAGE_BACKUP_INVALID');
    fsyncSync(backup.fd);
    if (process.platform !== 'win32') {
      const parent = openSync(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
    verifyOriginal(backup);
    return { name, file: backup };
  } catch (error) {
    closeSync(backup.fd);
    throw error;
  }
}

/** Offline installation only. The caller holds the selected Gateway lease. */
export function prepareChannelStoreForUpgrade({ directory }) {
  requireFact(typeof directory === 'string' && isAbsolute(directory), 'CHANNEL_STORAGE_DIRECTORY_INVALID');
  const gateway = resolve(directory);
  const root = join(gateway, 'channels');
  const gatewayInfo = namedFacts(gateway);
  const rootInfo = namedFacts(root);
  if (!rootInfo) return { status: 'absent' };
  const ordinaryDirectory = info => info?.isDirectory() && !info.isSymbolicLink();
  requireFact(ordinaryDirectory(gatewayInfo) && ordinaryDirectory(rootInfo), 'CHANNEL_STORAGE_DIRECTORY_INVALID');
  const path = join(root, DATABASE);
  const original = openOriginal(path);
  const sidecars = new Map();
  const verifyDirectories = () => {
    for (const [name, originalDirectory] of [[gateway, gatewayInfo], [root, rootInfo]]) {
      const current = namedFacts(name);
      requireFact(ordinaryDirectory(current) && sameNamed(current, originalDirectory), 'CHANNEL_STORAGE_DIRECTORY_CHANGED');
    }
  };
  const verifySnapshot = () => {
    verifyDirectories();
    verifyOriginal(original);
    for (const suffix of SIDECARS) {
      if (sidecars.has(suffix)) verifyOriginal(sidecars.get(suffix));
      else requireFact(!namedFacts(path + suffix), 'CHANNEL_STORAGE_FILE_CHANGED');
    }
  };
  try {
    for (const suffix of SIDECARS) {
      const entry = openOriginal(path + suffix);
      if (entry) sidecars.set(suffix, entry);
    }
    if (!original) {
      requireFact(!sidecars.size, 'CHANNEL_STORAGE_UPGRADE_SIDECAR_PRESENT');
      return { status: 'absent' };
    }
    if (original.info.size === 0n && !sidecars.size) return { status: 'unchanged' };
    const header = Buffer.alloc(100);
    requireFact(readSync(original.fd, header, 0, header.length, 0) === header.length &&
      header.toString('ascii', 0, 16) === 'SQLite format 3\0', 'CHANNEL_STORAGE_FILE_INVALID');
    verifySnapshot();
    // A closed main file directly identifies a supported version. An existing
    // WAL or rollback journal may change the effective version on the shadow.
    if (!sidecars.size && supported(header.readInt32BE(60))) return { status: 'unchanged' };
    const prepared = inspectOriginal(original, sidecars, gateway, verifySnapshot);
    if (!prepared) return { status: 'unchanged' };

    verifySnapshot();
    const db = new DatabaseSync(existingSqliteFileUri(path, 'rw'));
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
      let backup;
      try {
        verifyDirectories();
        const wal = namedFacts(path + '-wal');
        const shm = namedFacts(path + '-shm');
        // SQLite can create an empty WAL and its index when acquiring the
        // transaction. Any frame or rollback journal invalidates the raw backup.
        requireFact((!wal || regular(wal) && wal.size === 0n) &&
          (!shm || regular(shm)) && !namedFacts(path + '-journal'), 'CHANNEL_STORAGE_UPGRADE_SIDECAR_PRESENT');
        const originalId = validateCompatibleStore(db);
        requireFact(originalId === prepared.installationId && copyAndHash(original) === prepared.digest,
          'CHANNEL_STORAGE_FILE_CHANGED');
        backup = saveBackup(original, gateway, prepared.digest);
        verifyDirectories();
        verifyOriginal(original);
        db.exec('DROP INDEX conversation_delivery_reply; DROP INDEX inbox_route_feedback; ' +
          'DROP TABLE conversation_delivery_intents; PRAGMA user_version=4');
        requireFact(userVersion(db) === VERSION && schemaHash(db) === CORE_SCHEMA &&
          db.prepare("SELECT value FROM metadata WHERE key='installationId'").get()?.value === originalId,
        'CHANNEL_STORAGE_UPGRADE_VERIFICATION_FAILED');
        verifyDirectories();
        verifyOriginal(backup.file);
        db.exec('COMMIT');
        return { status: 'recovered', backupName: backup.name };
      } catch (error) {
        try { db.exec('ROLLBACK'); }
        catch (rollback) { throw new AggregateError([error, rollback], 'CHANNEL_STORAGE_UPGRADE_ROLLBACK_UNCONFIRMED'); }
        throw error;
      } finally { if (backup) closeSync(backup.file.fd); }
    } finally { db.close(); }
  } finally {
    try { for (const { fd } of sidecars.values()) closeSync(fd); }
    finally { if (original) closeSync(original.fd); }
  }
}
