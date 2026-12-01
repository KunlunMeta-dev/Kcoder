import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Only the owned Electron child-process pipe carries these operations.
export function registerDesktopWorkspaceTrust({ channel, getTarget, matchesImage, signature, binary, environment, refresh }) {
  channel.on('message', async message => {
    if (message?.type !== 'group-workspace-trust' || !/^[a-f0-9]{32}$/.test(message.id)) return;
    const reply = (ok, result) => {
      if (channel.connected) channel.send({ type: 'group-workspace-trust-result', id: message.id, ok, result }, () => {});
    };
    try {
      const { operation, params } = message;
      const target = getTarget(params.serverId);
      if (!target || target.transport !== 'local' || target.security || target.runtime !== 'kcoder' ||
          !matchesImage(target)) { reply(true, { status: 'unsupported' }); return; }
      if (!isAbsolute(params.path) || /[\u0000-\u001f\u007f]/u.test(params.path)) throw new Error('Invalid path');
      const path = await realpath(params.path);
      const entry = await stat(path, { bigint: true });
      if (!entry.isDirectory()) throw new Error('Directory required');
      const binding = createHash('sha256').update(JSON.stringify([signature(target), path,
        String(entry.dev), String(entry.ino)])).digest('hex');
      const cli = verb => run(binary, ['trust', verb, '--path', path], {
        env: environment, windowsHide: true, timeout: 6000, maxBuffer: 131072,
      });
      const { stdout } = await cli('status');
      const status = stdout.split('\t', 1)[0];
      if (!['never', 'unknown', 'trusted'].includes(status)) throw new Error('Invalid trust status');
      if (operation === 'inspect') { reply(true, { status, path, binding }); return; }
      if (!['refresh', 'grant'].includes(operation) || binding !== params.binding || status === 'never' ||
          (operation === 'refresh' && status !== 'trusted') || getTarget(params.serverId) !== target)
        throw new Error('Workspace trust target changed');
      if (status === 'unknown') await cli('add');
      if (!(await cli('status')).stdout.startsWith('trusted\t')) throw new Error('Trust not persisted');
      reply(true, await refresh(target, path));
    } catch { reply(false); }
  });
}
