// Linux-only private pilot. No desktop ABI or new dependency on the normal Gateway path.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

export function check(ok, code = 'PILOT_CONFLICT') {
  if (!ok) throw new Error(code);
}
export const hash = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function openStore(root, name) {
  check(
    process.platform === 'linux' &&
      root &&
      isAbsolute(root) &&
      realpathSync(root) === root &&
      /^(ledger|executor|assignments|assignment-guard)-[0-9a-f]{64}$/.test(name),
    'PILOT_DIRECTORY',
  );
  const privateDir = (dir) => {
    const st = lstatSync(dir);
    check(st.isDirectory() && st.uid === process.geteuid() && !(st.mode & 0o077), 'PILOT_DIRECTORY');
  };
  privateDir(root);
  const directory = join(root, 'team-worker-pilot-v1');
  mkdirSync(directory, { mode: 0o700, recursive: true });
  privateDir(directory);
  const path = join(directory, name + '.sqlite');
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  let db;
  try {
    const file = fstatSync(fd);
    check(
      file.isFile() && file.uid === process.geteuid() && file.nlink === 1 && !(file.mode & 0o077),
      'PILOT_DIRECTORY',
    );
    // Ordinary Gateway clients never load the optional Linux pilot database.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(path, { allowExtension: false, timeout: 1500 });
    const again = lstatSync(path);
    check(again.ino === file.ino && again.dev === file.dev && again.nlink === 1, 'PILOT_DIRECTORY');
    // A cold process may encounter another owner initializing the schema.
    // Set the wait policy before the first pragma that reads the journal.
    db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    return db;
  } catch (e) {
    db?.close();
    throw e;
  } finally {
    closeSync(fd);
  }
}

export function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
