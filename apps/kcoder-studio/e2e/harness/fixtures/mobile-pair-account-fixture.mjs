import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const mobilePairFixtureHost = 'mobile-pair-account.fixture.invalid';
const script = fileURLToPath(import.meta.url);

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const lines = createInterface({ input: process.stdin });
  let authenticated = false;
  const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  lines.on('line', line => {
    const input = JSON.parse(line);
    if (!authenticated) {
      authenticated = input.protocol === 'kcoder-account-v1' &&
        input.username === 'alice' && input.password === 'synthetic-only-password';
      send(authenticated
        ? { protocol: 'kcoder-account-v1', authenticated, username: input.username,
          principalId: '11111111-1111-4111-8111-111111111111', uid: 2001, role: 'user' }
        : { protocol: 'kcoder-account-v1', authenticated, errorCode: 'authentication_failed' });
      if (!authenticated) { lines.close(); process.stdin.destroy(); process.exitCode = 1; }
    } else if (input.id !== undefined) {
      send({ jsonrpc: '2.0', id: input.id, result: { protocolVersion: '2026-07-27',
        serverInfo: { name: 'synthetic-account-entry', version: '1' }, capabilities: { experimental: { residentThreads: true } } } });
    }
  });
} else if (process.env.KCODER_E2E_MOBILE_PAIR_ACCOUNT_FIXTURE === '1') {
  const spawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    // Replace only the synthetic account subprocess. The actual Gateway still
    // selects the target owner, constructs SSH arguments and validates its hello.
    if (!['ssh', 'ssh.exe'].includes(basename(String(command)).toLowerCase()) ||
        !Array.isArray(args) || !args.includes(mobilePairFixtureHost))
      return spawn.call(this, command, args, options);
    if (args.at(-2) !== mobilePairFixtureHost || args.at(-1) !== 'kcoder-account')
      throw new Error('Synthetic mobile account fixture received an unrelated SSH command');
    return spawn.call(this, process.execPath, [script], options);
  };
  syncBuiltinESMExports();
}
