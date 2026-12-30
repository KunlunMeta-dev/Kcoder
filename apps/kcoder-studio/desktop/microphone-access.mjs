import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isTrustedGatewayUrl, requestMicrophone } from './security-policy.mjs';

const record = '{"version":1,"allowLocalMicrophone":true}\n';

function privateFile(entry) {
  return entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1n &&
    (!process.getuid || (entry.uid === BigInt(process.getuid()) && !(entry.mode & 0o077n)));
}

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const statOptions = { bigint: true };

async function remembered(path) {
  try {
    const entry = await lstat(path, statOptions);
    if (!privateFile(entry) || entry.size !== BigInt(record.length)) return false;
    const handle = await open(path, readFlags);
    try {
      const current = await handle.stat(statOptions);
      if (!privateFile(current) || current.ino !== entry.ino || current.size !== entry.size) return false;
      if (current.dev !== entry.dev) {
        // A Windows path stat can omit the volume ID. Compare two open handles.
        if (process.platform !== 'win32' || entry.dev !== 0n) return false;
        const check = await open(path, readFlags);
        try {
          const other = await check.stat(statOptions);
          if (other.dev !== current.dev || other.ino !== current.ino) return false;
        } finally { await check.close(); }
      }
      return await handle.readFile('utf8') === record;
    } finally { await handle.close(); }
  } catch { return false; }
}

async function saveDecision(path, current) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(record); await file.sync(); } finally { await file.close(); }
    const entry = await lstat(path, statOptions).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry && !privateFile(entry)) throw new Error('Unsafe microphone preference');
    if (current()) await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

// Only the full desktop's owned Gateway uses this per-profile preference.
// A browser origin, remote target or renderer cannot write an approval.
export function registerMicrophoneAccess({ ipcMain, userDataDir, getWindow, getOrigin, confirm }) {
  const path = join(userDataDir, 'microphone-consent-v1.json');
  let generation = 0;
  let disposed = false;
  let prompting = false;
  let storage = Promise.resolve();
  const serialize = operation => {
    const task = storage.then(operation);
    storage = task.catch(() => {});
    return task;
  };
  function trusted(event) {
    const window = getWindow(event.sender);
    return !disposed && window && !window.isDestroyed() && !event.sender.isDestroyed() &&
      window.webContents === event.sender && event.senderFrame === event.sender.mainFrame &&
      isTrustedGatewayUrl(event.senderFrame?.url, getOrigin());
  }
  ipcMain.handle('kcoder:microphone:status', async event => {
    if (!trusted(event)) return false;
    const result = await serialize(() => remembered(path));
    return Boolean(trusted(event) && result);
  });
  ipcMain.handle('kcoder:microphone:forget', async event => {
    if (!trusted(event)) return false;
    generation++;
    return serialize(async () => {
      if (!trusted(event)) return false;
      try {
        if (!(await remembered(path))) {
          await lstat(path);
          return false;
        }
        await unlink(path);
        return true;
      } catch (error) { return error.code === 'ENOENT'; }
    });
  });
  return {
    async request(contents, details) {
      const observed = generation;
      const window = getWindow(contents);
      const valid = () => !disposed && observed === generation && getWindow(contents) === window;
      if (!valid() || !window) return false;
      const approved = await requestMicrophone({ window, contents, details, getOrigin, confirm: async (owner, current) => {
        const granted = await serialize(() => remembered(path));
        if (!valid() || !current() || !owner.isFocused()) return false;
        if (granted) return true;
        if (prompting) return false;
        prompting = true;
        try {
          const choice = await confirm(owner);
          if (!valid() || !current()) return false;
          if (choice === 'once') return true;
          if (choice !== 'remember') return false;
          await serialize(() => saveDecision(path, () => valid() && current())).catch(() => {
            // The explicit decision still covers this capture on read-only profiles.
            console.warn('MICROPHONE_PREFERENCE_NOT_SAVED');
          });
          return valid() && current();
        } finally { prompting = false; }
      } });
      return approved && valid();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      ipcMain.removeHandler('kcoder:microphone:status');
      ipcMain.removeHandler('kcoder:microphone:forget');
    },
  };
}
